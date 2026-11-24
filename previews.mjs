// Live previews: each project can be served at https://<slug>.<domain> (or the bare domain: slug APEX '@'), on any of the owner's domains (each with wildcard
// DNS to this head; the list lives in previews.json, first = default). The head runs the project's main tree and Caddy
// proxies the subdomain to it:
//   - Caddy: agent-orch owns ONE file, /etc/caddy/agent-orch-previews.caddy, regenerated from previews.json, and adds
//     `import <that file>` to the owner's Caddyfile once (backed up first). The owner's own site blocks are never edited.
//     Every change is `caddy validate`d first; a failure restores the previous files and reports the error. When
//     `systemctl reload caddy` fails (a reload once hung, once hit a missing private /tmp) the adapted JSON is loaded
//     through Caddy's admin API instead. A new host has no certificate until Caddy's ACME order completes (browsers show
//     an SSL error meanwhile), so every added host is TLS-probed until Caddy serves a matching certificate: `set` waits up
//     to certWaitMs before answering and view() reports `cert` ('pending' | 'ok' | 'failed') for the UI's pill.
//     A removed domain joins previews.json `oldDomains`: <slug>.<old> keeps a cert and 308s to the preview's current address.
//   - Moving an address (`set` on a project that has one; owner, 2026-10-25: "shift everything so it is a ready website"):
//     the old host joins the entry's `aliases` (last 5): page visits (GET/HEAD) 308 to the new address and everything else
//     is still proxied, so API clients elsewhere (other projects, installed extensions, a CORS preflight that can't follow
//     a redirect) keep working. `rewriteHost` swaps the old host for the new one in the project's own text files (.env*,
//     config, README, .agent-orch notes; not task history), `onMove` commits them (server.mjs), then the app redeploys
//     with the new PREVIEW_URL, and `set` answers once the certificate and the restart are done (or after certWaitMs).
//   - More addresses for one site (owner, 2026-11-24: "host one website onto multiple domains"): an entry's `extra`
//     [{slug, domain}] are served exactly like its main address (proxied, own certificate, no redirect). The main address
//     stays the one the app is told about (PREVIEW_URL) and the one a move rewrites. Every address, main or extra, is
//     held by one project only (`check`).
//   - Running (detectKind): package.json with a start script → `npm start` with PORT and PREVIEW_URL (built first if it has a build
//     script); a build script only → static files from dist/, build/ or out/; index.html (or public/index.html) → static,
//     served in-process; index.php → `php -S`. Ports come from PORTS and stay with the project. Processes are detached,
//     tagged AGENT_ORCH_PREVIEW=<host>, restarted on a crash with backoff, and killed/restarted when the server boots.
//     A saved start command (`start`: any shell command that listens on $PORT, set through the deploy API, deploy.mjs) wins over
//     detection: kind 'command', with npm install/build when there's a package.json and a .venv + pip install when there's a
//     requirements.txt. Every kind's build and app get the project's .env (PORT, PREVIEW_URL and AGENT_ORCH_PREVIEW stay ours).
//   - Redeploy: `redeploy(dir)` after every commit/merge to the project's main tree (server.mjs syncGit), debounced, and
//     skipped when HEAD hasn't moved since the last healthy deploy. `restart(dir)` always redeploys.
// API: createPreviews({dataDir, domain (the first default), caddyfile, includeFile, exec, forbid, onChange, onMove, …}) →
//   {domains(), addDomain(d), removeDomain(d), check(slug, dir, domain), set(dir, slug, domain), addExtra(dir, slug, domain),
//    removeExtra(dir, slug, domain), remove(dir), view(dir), list(),
//    setStart(dir, cmd), redeploy(dir), restart(dir), deployNow(dir), settled(dir), logs(dir), startAll(), stopAll()}.
// Tests inject `exec` (no real sudo/caddy) and `caddyfile`/`includeFile` paths in a temp dir.

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import tls from 'node:tls';
import dns from 'node:dns/promises';
import { spawn, execFile } from 'node:child_process';

export const PORTS = [4400, 4999];
export const RESERVED = ['www', 'files', 'shell', 'api', 'admin', 'mail', 'smtp', 'imap', 'ftp', 'ns1', 'ns2', 'mx', 'cdn', 'static', 'app', 'agent-orch'];
export const APEX = '@'; // the slug for the bare domain itself (https://<domain>, no subdomain)
const LOG_LINES = 200;
const HEALTH_MS = 30000;
const INSTALL_MS = 10 * 60000;
const RETRY_MS = 60000, RETRIES = 6; // a failed start is retried after 1, 2, 4, 8, 16, 30 min

// Lowercase a-z0-9 and single hyphens, 3-40 chars, no leading/trailing hyphen ('' when nothing usable is left).
export function normalizeSlug(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');
}

export const hostName = (slug, domain) => (slug === APEX ? domain : `${slug}.${domain}`);
// Every address an entry serves: its main one first, then its extra ones.
const addrsOf = (e) => [{ slug: e.slug, domain: e.domain }, ...(e.extra || [])];
const sameAddr = (a, b) => a.slug === b.slug && a.domain === b.domain;

// Hostnames under `domain` that the Caddyfile already serves (the owner's own sites): their first label is taken.
export function caddySubdomains(text, domain) {
  const out = new Set();
  let depth = 0;
  for (const raw of String(text || '').split('\n')) {
    const line = raw.replace(/#.*$/, '').trim();
    if (!line) continue;
    if (depth === 0 && line.endsWith('{')) {
      for (const addr of line.slice(0, -1).split(/[\s,]+/)) {
        const host = addr.replace(/^https?:\/\//, '').replace(/[:/].*$/, '').toLowerCase();
        if (host === domain) out.add('');
        else if (host.endsWith(`.${domain}`)) out.add(host.slice(0, -domain.length - 1).split('.').pop());
      }
    }
    depth += (line.match(/\{/g) || []).length - (line.match(/\}/g) || []).length;
  }
  return out;
}

// The include file Caddy imports: one site block per preview address ({slug, domain, port, extra}), plus a redirect from
// <slug>.<old domain> to the preview's current address for every domain previews used to live on, so old links and
// bookmarks get a real certificate instead of a TLS error. `taken(slug, old)` skips hosts the owner's Caddyfile serves.
export function renderCaddy(entries, { oldDomains = [], taken = () => false } = {}) {
  const head = '# Managed by agent-orch (previews.mjs): live previews. Regenerated on every change; edits here are overwritten.\n';
  const live = new Set(), blocks = [];
  for (const e of entries) for (const a of addrsOf(e)) {
    const host = hostName(a.slug, a.domain);
    if (live.has(host)) continue;
    live.add(host);
    blocks.push([host, `\tencode gzip\n\treverse_proxy 127.0.0.1:${e.port}`]);
  }
  for (const e of entries) for (const a of e.aliases || []) { // a moved preview's earlier addresses
    const host = hostName(a.slug, a.domain);
    if (live.has(host) || taken(a.slug === APEX ? '' : a.slug, a.domain)) continue;
    live.add(host);
    blocks.push([host, `\tencode gzip\n\t@page method GET HEAD\n\tredir @page https://${hostName(e.slug, e.domain)}{uri} 308\n\treverse_proxy 127.0.0.1:${e.port}`]);
  }
  for (const old of oldDomains) for (const e of entries) {
    const host = hostName(e.slug, old);
    if (e.slug === APEX || live.has(host) || taken(e.slug, old)) continue;
    live.add(host);
    blocks.push([host, `\tredir https://${hostName(e.slug, e.domain)}{uri} 308`]);
  }
  return head + blocks.sort((a, b) => a[0].localeCompare(b[0])).map(([host, body]) => `\n${host} {\n${body}\n}\n`).join('');
}
// A bare hostname such as example.com (lowercase, at least two labels).
export function normalizeDomain(d) {
  const v = String(d || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^\*\./, '').replace(/[/:].*$/, '').replace(/\.$/, '');
  return /^(?=.{3,200}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(v) ? v : '';
}

// What the project folder serves, or null when there's nothing yet.
export function detectKind(dir, start = '') {
  let pkg = null;
  try { pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')); } catch {}
  const scripts = pkg?.scripts || {};
  if (start) return { kind: 'command', install: !!pkg, build: !!scripts.build, python: fs.existsSync(path.join(dir, 'requirements.txt')) };
  if (scripts.start) return { kind: 'node', install: true, build: !!scripts.build };
  if (scripts.build) return { kind: 'static', install: true, build: true, roots: ['dist', 'build', 'out'] };
  for (const r of ['.', 'public']) if (fs.existsSync(path.join(dir, r, 'index.html'))) return { kind: 'static', install: false, build: false, roots: [r] };
  if (fs.existsSync(path.join(dir, 'index.php'))) return { kind: 'php', install: false, build: false };
  return null;
}
export const NOTHING_TO_SERVE = 'Nothing to serve yet: add an index.html, or a package.json "start" script that listens on $PORT.';

// A project's .env as an object: KEY=value lines, optional `export `, "double" (with \\n, \\", \\\\) or 'single' quotes, # comments.
export function parseEnv(text) {
  const out = {};
  for (const raw of String(text || '').split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(raw);
    if (!m) continue;
    const v = m[2].trim();
    if (v.startsWith('"')) out[m[1]] = (/^"((?:[^"\\]|\\.)*)"/.exec(v)?.[1] ?? v.slice(1)).replace(/\\(.)/g, (_, c) => (c === 'n' ? '\n' : c));
    else if (v.startsWith("'")) out[m[1]] = /^'([^']*)'/.exec(v)?.[1] ?? v.slice(1);
    else out[m[1]] = v.replace(/\s+#.*$/, '');
  }
  return out;
}
const envOf = (dir) => { try { return parseEnv(fs.readFileSync(path.join(dir, '.env'), 'utf8')); } catch { return {}; } };

// sudo commands for the real head; tests pass their own.
function defaultExec(cmd, args) {
  return new Promise((resolve) => execFile(cmd, args, { timeout: 60000 }, (err, stdout, stderr) =>
    resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout || ''), stderr: String(stderr || err?.message || '') })));
}

const TYPES = { html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8', js: 'text/javascript', mjs: 'text/javascript', css: 'text/css',
  json: 'application/json', svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  ico: 'image/x-icon', txt: 'text/plain; charset=utf-8', woff: 'font/woff', woff2: 'font/woff2', wasm: 'application/wasm', map: 'application/json',
  webmanifest: 'application/manifest+json', mp4: 'video/mp4', mp3: 'audio/mpeg', pdf: 'application/pdf', xml: 'application/xml' };
// A small static file server (SPA-friendly: an extensionless miss serves index.html).
function staticServer(root) {
  return http.createServer((req, res) => {
    let rel;
    try { rel = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch { res.writeHead(400); return res.end(); }
    let file = path.resolve(root, '.' + rel);
    if (file !== root && !file.startsWith(root + path.sep)) { res.writeHead(403); return res.end(); }
    try { if (fs.statSync(file).isDirectory()) file = path.join(file, 'index.html'); } catch {}
    if (!fs.existsSync(file) && !path.extname(rel)) file = path.join(root, 'index.html');
    fs.readFile(file, (err, buf) => {
      if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(file).slice(1).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
      res.end(req.method === 'HEAD' ? undefined : buf);
    });
  });
}

const portFree = (port) => new Promise((resolve) => {
  const s = net.createServer().once('error', () => resolve(false)).once('listening', () => s.close(() => resolve(true)));
  s.listen(port, '127.0.0.1');
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Any HTTP answer below 500 means the app is up.
const probe = (port) => new Promise((resolve) => {
  const req = http.get({ host: '127.0.0.1', port, path: '/', timeout: 3000 }, (res) => { res.resume(); resolve(res.statusCode < 500); });
  req.on('error', () => resolve(false)).on('timeout', () => { req.destroy(); resolve(false); });
});
const gitHead = (dir) => new Promise((resolve) => execFile('git', ['rev-parse', 'HEAD'], { cwd: dir, timeout: 10000 }, (err, out) => resolve(err ? null : String(out).trim())));
// A moved preview: `from` → `to` in the project's tracked text files and its top-level .env* files (not node_modules, task
// history or the journal, which record what was true then). Whole host names only: not a longer subdomain, a longer name
// or an e-mail address. Resolves to the changed paths (relative to dir).
export async function rewriteHost(dir, from, to) {
  const tracked = await new Promise((resolve) => execFile('git', ['ls-files', '-z'], { cwd: dir, timeout: 30000, maxBuffer: 64e6 },
    (err, out) => resolve(err ? [] : String(out).split('\0').filter(Boolean))));
  let envs = [];
  try { envs = fs.readdirSync(dir).filter((f) => /^\.env/.test(f)); } catch {}
  const re = new RegExp(`(?<![\\w.@-])${from.replace(/\./g, '\\.')}(?![\\w-]|\\.\\w)`, 'g');
  const changed = [];
  for (const f of new Set([...tracked, ...envs])) {
    if (/(^|\/)node_modules\//.test(f) || /^\.agent-orch\/(tasks\/|JOURNAL\.md$)/.test(f)) continue;
    const file = path.join(dir, f);
    try {
      const st = fs.lstatSync(file);
      if (!st.isFile() || st.size > 2e6) continue;
      const buf = fs.readFileSync(file);
      if (buf.subarray(0, 8000).includes(0) || !buf.includes(from)) continue;
      const text = buf.toString('utf8'), next = text.replace(re, to);
      if (next !== text) { fs.writeFileSync(file, next); changed.push(f); }
    } catch {}
  }
  return changed;
}
// Does Caddy (127.0.0.1:443) already serve a certificate naming `host`? Until its ACME order completes a handshake with
// that server name fails (or, with on-demand issuance off, gets no certificate), which browsers show as an SSL error.
function defaultTlsProbe(host, port = 443) {
  return new Promise((resolve) => {
    const s = tls.connect({ host: '127.0.0.1', port, servername: host, rejectUnauthorized: false, timeout: 4000 }, () => {
      const names = String(s.getPeerCertificate()?.subjectaltname || '').split(/,\s*/).map((n) => n.replace(/^DNS:/i, '').toLowerCase());
      s.destroy();
      resolve(names.includes(host) || names.includes(`*.${host.split('.').slice(1).join('.')}`));
    });
    s.on('error', () => resolve(false)).on('timeout', () => { s.destroy(); resolve(false); });
  });
}
// The site addresses in a rendered include (one `host {` per block).
const hostsIn = (text) => [...String(text || '').matchAll(/^([^\s#{}]+)\s*\{/gm)].map((m) => m[1].toLowerCase());
// POST adapted JSON to Caddy's admin API; resolves to true when it loaded.
async function postConfig(admin, json) {
  try {
    const r = await fetch(new URL('/load', admin), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: json, signal: AbortSignal.timeout(30000) });
    return r.ok;
  } catch { return false; }
}

export function createPreviews({
  dataDir, domain = 'greygoose.baby', caddyfile = '/etc/caddy/Caddyfile', includeFile = '/etc/caddy/agent-orch-previews.caddy',
  exec = defaultExec, forbid = [], onChange = () => {}, onMove = async () => {}, log = () => {}, ports = PORTS, debounceMs = 2000, healthMs = HEALTH_MS, retryMs = RETRY_MS,
  spawnFn = spawn, tlsProbe = defaultTlsProbe, admin = 'http://127.0.0.1:2019', certWaitMs = 25000, certTotalMs = 180000,
} = {}) {
  const file = path.join(dataDir, 'previews.json');
  const logDir = path.join(dataDir, 'previews');
  fs.mkdirSync(logDir, { recursive: true });
  let store = {}, domainList = [domain], oldDomains = []; // oldDomains: removed preview domains whose links still redirect
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    store = saved.entries || {};
    if (saved.domains?.length) domainList = saved.domains;
    oldDomains = saved.oldDomains || [];
  } catch {}
  for (const e of Object.values(store)) e.domain ||= domainList[0];
  const save = () => { fs.writeFileSync(file + '.tmp', JSON.stringify({ domains: domainList, oldDomains, entries: store }, null, 2)); fs.renameSync(file + '.tmp', file); };
  const live = new Map(); // dir -> { status, kind, error, updatedAt, child, server, gen, timer, crashes, head, busy }
  const st = (dir) => { if (!live.has(dir)) live.set(dir, { status: 'stopped', gen: 0, crashes: 0 }); return live.get(dir); };
  const url = (slug, d) => `https://${hostName(slug, d)}`;
  const hostOf = (e) => hostName(e.slug, e.domain);
  const logFile = (e) => path.join(logDir, `${hostOf(e)}.log`);

  function setStatus(dir, status, extra = {}) {
    Object.assign(st(dir), { status, error: null, ...extra, updatedAt: Date.now() });
    onChange(dir);
  }
  function appendLog(e, text) {
    try { fs.appendFileSync(logFile(e), `[agent-orch ${new Date().toISOString()}] ${text}\n`); } catch {}
  }

  function check(raw, dir = null, dom = null) {
    const apex = String(raw || '').trim() === APEX, slug = apex ? APEX : normalizeSlug(raw), d = dom || store[dir]?.domain || domainList[0];
    const bad = (error) => ({ ok: false, slug, domain: d, url: slug ? url(slug, d) : null, error });
    if (!domainList.includes(d)) return bad(`${d} isn't one of your preview domains.`);
    if (!apex && slug.length < 3) return bad('Use at least 3 letters or digits.');
    if (dir && forbid.some((f) => path.resolve(dir) === f || path.resolve(dir).startsWith(f + path.sep))) return bad("agent-orch can't preview its own folder.");
    if (RESERVED.includes(slug)) return bad('That name is reserved.');
    let caddy = '';
    try { caddy = fs.readFileSync(caddyfile, 'utf8'); } catch {}
    if (caddySubdomains(caddy, d).has(apex ? '' : slug)) return bad('Already used by another site on this server.');
    const owner = Object.entries(store).find(([k, e]) => k !== dir && addrsOf(e).some((a) => sameAddr(a, { slug, domain: d })));
    if (owner) return bad(`Taken by ${path.basename(owner[0])}.`);
    return { ok: true, slug, domain: d, url: url(slug, d) };
  }

  // ---- Caddy: write the include, make sure the Caddyfile imports it, validate, reload; roll back on failure.
  let caddyChain = Promise.resolve();
  const readOr = (f, d = null) => { try { return fs.readFileSync(f, 'utf8'); } catch { return d; } };
  async function writeRoot(dest, content) {
    const tmp = path.join(dataDir, `.caddy-${process.pid}-${path.basename(dest)}`);
    fs.writeFileSync(tmp, content);
    const r = await exec('sudo', ['install', '-m', '644', tmp, dest]);
    fs.rmSync(tmp, { force: true });
    if (r.code) throw new Error(`Couldn't write ${dest}: ${r.stderr.trim()}`);
  }
  // Certificate state per host added by this process's reloads: 'pending' until Caddy serves one, then 'ok' ('failed'
  // after certTotalMs; Caddy keeps retrying on its own, the probe doesn't).
  const certs = new Map(), certWaits = new Map();
  const notifyHost = (host) => { for (const [dir, e] of Object.entries(store)) if (addrsOf(e).some((a) => hostName(a.slug, a.domain) === host)) onChange(dir); };
  function trackCerts(hosts) {
    for (const host of hosts) {
      if (certs.get(host) === 'pending') continue;
      certs.set(host, 'pending');
      certWaits.set(host, (async () => {
        const until = Date.now() + certTotalMs;
        for (;;) {
          if (await tlsProbe(host)) { certs.set(host, 'ok'); break; }
          if (Date.now() > until) { certs.set(host, 'failed'); log(`caddy: no certificate for ${host} after ${Math.round(certTotalMs / 1000)} s`); break; }
          await sleep(1000);
        }
        certWaits.delete(host);
        notifyHost(host);
      })());
    }
  }
  const certReady = (host) => certWaits.has(host) ? Promise.race([certWaits.get(host), sleep(certWaitMs)]) : Promise.resolve();
  const forgetCert = (host) => { certs.delete(host); };
  // `systemctl reload caddy` failed: load the adapted JSON through the admin API ourselves (no systemd control process,
  // our own 30 s timeout; the config is the same, so loading it twice is harmless).
  async function loadViaAdmin() {
    if (!admin) return false;
    const a = await exec('sudo', ['caddy', 'adapt', '--config', caddyfile, '--adapter', 'caddyfile']);
    return !a.code && !!a.stdout.trim() && postConfig(admin, a.stdout);
  }
  function applyCaddy() {
    const next = caddyChain.then(async () => {
      const prevInclude = readOr(includeFile), prevMain = readOr(caddyfile, '');
      const content = renderCaddy(Object.values(store), { oldDomains, taken: (slug, d) => caddySubdomains(prevMain, d).has(slug) });
      const before = new Set(hostsIn(prevInclude)), added = hostsIn(content).filter((h) => !before.has(h));
      const importLine = `import ${includeFile}`;
      const needsImport = !prevMain.split('\n').some((l) => l.trim() === importLine);
      if (prevInclude === content && !needsImport) return { ok: true, changed: false };
      if (needsImport) {
        const bak = `${caddyfile}.bak-agent-orch`;
        if (!fs.existsSync(bak)) {
          const r = await exec('sudo', ['cp', '-p', caddyfile, bak]);
          if (r.code) throw new Error(`Couldn't back up ${caddyfile}: ${r.stderr.trim()}`);
        }
      }
      await writeRoot(includeFile, content);
      if (needsImport) await writeRoot(caddyfile, `${prevMain.replace(/\n*$/, '\n')}\n# Live previews managed by agent-orch\n${importLine}\n`);
      const v = await exec('sudo', ['caddy', 'validate', '--config', caddyfile, '--adapter', 'caddyfile']);
      if (v.code) {
        if (prevInclude == null) await exec('sudo', ['rm', '-f', includeFile]); else await writeRoot(includeFile, prevInclude);
        if (needsImport) await writeRoot(caddyfile, prevMain);
        const msg = (v.stderr + v.stdout).split('\n').filter((l) => /error/i.test(l)).pop() || v.stderr.trim().split('\n').pop() || 'caddy validate failed';
        throw new Error(`Caddy rejected the config (rolled back): ${msg.slice(0, 400)}`);
      }
      const r = await exec('sudo', ['systemctl', 'reload', 'caddy']);
      if (r.code) {
        const why = r.stderr.trim().slice(0, 400);
        log(`caddy: systemctl reload failed (${why}); loading through the admin API`);
        if (!(await loadViaAdmin())) throw new Error(`Caddy reload failed: ${why}`);
      }
      log(`caddy: ${Object.keys(store).length} preview(s) applied`);
      trackCerts(added);
      return { ok: true, changed: true };
    });
    caddyChain = next.catch(() => {});
    return next;
  }

  // ---- Ports
  async function pickPort(dir) {
    const used = new Set(Object.entries(store).filter(([d]) => d !== dir).map(([, e]) => e.port));
    for (let p = ports[0]; p <= ports[1]; p++) if (!used.has(p) && (await portFree(p))) return p;
    throw new Error('No free preview port left.');
  }

  // ---- Processes
  function killGroup(pid, sig = 'SIGTERM') { try { process.kill(-pid, sig); } catch { try { process.kill(pid, sig); } catch {} } }
  // A pid saved by an earlier server run, if it is still our preview (its environment carries the tag).
  function staleOurs(pid, e) {
    if (!pid) return false;
    try { return fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').includes(`AGENT_ORCH_PREVIEW=${hostOf(e)}`); } catch { return false; }
  }
  async function stop(dir) {
    const s = st(dir), e = store[dir];
    s.gen++;
    clearTimeout(s.restartTimer);
    if (s.server) { const srv = s.server; s.server = null; await new Promise((r) => srv.close(() => r())); }
    if (s.child) {
      const child = s.child; s.child = null;
      if (child.exitCode == null) {
        killGroup(child.pid);
        await Promise.race([new Promise((r) => child.once('exit', r)), sleep(4000)]);
        if (child.exitCode == null) killGroup(child.pid, 'SIGKILL');
      }
    }
    if (e?.pid) { if (staleOurs(e.pid, e)) { killGroup(e.pid); await sleep(500); killGroup(e.pid, 'SIGKILL'); } e.pid = null; save(); }
  }
  // Run a setup step (install/build) into the log, resolving to its exit code.
  function step(dir, e, cmd, args, env) {
    appendLog(e, `$ ${cmd} ${args.join(' ')}`);
    return new Promise((resolve) => {
      const fd = fs.openSync(logFile(e), 'a');
      const child = spawnFn(cmd, args, { cwd: dir, env: { ...process.env, ...env }, stdio: ['ignore', fd, fd] });
      fs.closeSync(fd);
      const t = setTimeout(() => child.kill('SIGKILL'), INSTALL_MS);
      child.once('error', (err) => { clearTimeout(t); appendLog(e, err.message); resolve(1); });
      child.once('exit', (code) => { clearTimeout(t); resolve(code ?? 1); });
    });
  }
  const mtime = (f) => { try { return fs.statSync(f).mtimeMs; } catch { return 0; } };
  function needsInstall(dir) {
    const pkg = path.join(dir, 'package.json'), nm = path.join(dir, 'node_modules');
    try { const p = JSON.parse(fs.readFileSync(pkg, 'utf8')); if (!Object.keys({ ...p.dependencies, ...p.devDependencies }).length) return false; } catch { return false; }
    return !fs.existsSync(nm) || Math.max(mtime(pkg), mtime(path.join(dir, 'package-lock.json'))) > mtime(nm);
  }

  async function deploy(dir) {
    const e = store[dir];
    if (!e) return;
    await stop(dir);
    const s = st(dir), gen = s.gen, port = e.port;
    if (!s.retrying) s.fails = 0; // a commit or a Restart starts the retry count afresh
    s.retrying = false;
    const stale = () => s.gen !== gen || store[dir] !== e;
    s.head = await gitHead(dir);
    const kind = fs.existsSync(dir) ? detectKind(dir, e.start) : null;
    if (!kind) return setStatus(dir, 'waiting', { kind: null, error: NOTHING_TO_SERVE });
    setStatus(dir, 'building', { kind: kind.kind });
    try {
      fs.writeFileSync(logFile(e), ''); // inside the try: on a full disk this throws, and that must end in a retry, not a silent stop
      if (kind.install && needsInstall(dir)) {
        const lock = fs.existsSync(path.join(dir, 'package-lock.json'));
        if (await step(dir, e, 'npm', [lock ? 'ci' : 'install', '--no-audit', '--no-fund'], {})) throw new Error('npm install failed');
        if (stale()) return;
      }
      if (kind.python) {
        const venv = path.join(dir, '.venv'), mark = path.join(venv, '.installed');
        if (!fs.existsSync(path.join(venv, 'bin')) && await step(dir, e, 'python3', ['-m', 'venv', '.venv'], {})) throw new Error('Making the Python venv failed');
        if (stale()) return;
        if (mtime(path.join(dir, 'requirements.txt')) > mtime(mark)) {
          if (await step(dir, e, path.join(venv, 'bin', 'pip'), ['install', '-q', '-r', 'requirements.txt'], {})) throw new Error('pip install failed');
          fs.writeFileSync(mark, '');
          if (stale()) return;
        }
      }
      if (kind.build) {
        if (await step(dir, e, 'npm', ['run', 'build'], envOf(dir))) throw new Error('npm run build failed');
        if (stale()) return;
      }
      if (kind.kind === 'static') {
        const root = kind.roots.map((r) => path.join(dir, r)).find((r) => fs.existsSync(path.join(r, 'index.html')));
        if (!root) throw new Error(`The build made no index.html in ${kind.roots.join('/, ')}/.`);
        const srv = staticServer(path.resolve(root));
        await new Promise((resolve, reject) => srv.once('error', reject).listen(port, '127.0.0.1', resolve));
        if (stale()) { srv.close(); return; }
        s.server = srv;
        appendLog(e, `serving ${path.relative(dir, root) || '.'}/ on port ${port}`);
      } else {
        const [cmd, args] = kind.kind === 'php' ? ['php', ['-S', `127.0.0.1:${port}`, '-t', dir]] : kind.kind === 'command' ? ['bash', ['-c', e.start]] : ['npm', ['start']];
        launch(dir, e, cmd, args, gen);
      }
      const until = Date.now() + healthMs;
      while (!(await probe(port))) {
        if (stale()) return;
        if (s.child === null && kind.kind !== 'static') throw new Error('The app exited during start-up.');
        if (Date.now() > until) throw new Error(`Nothing answered on port ${port} within ${Math.round(healthMs / 1000)} s (web apps must listen on process.env.PORT).`);
        await sleep(500);
      }
      if (stale()) return;
      s.crashes = 0; s.okAt = Date.now();
      setStatus(dir, 'running', { kind: kind.kind, healthyHead: s.head });
    } catch (err) {
      if (stale()) return;
      appendLog(e, err.message);
      setStatus(dir, 'error', { kind: kind.kind, error: err.message });
      retryLater(dir, gen);
    }
  }
  // A start-up that failed (a full disk, a registry outage, a dependency that was down) is tried again with backoff, so
  // a preview never stays down after the cause has gone. A new commit or Restart retries at once.
  function retryLater(dir, gen) {
    const s = st(dir), e = store[dir];
    if (s.okAt && Date.now() - s.okAt > 60 * retryMs) { s.fails = 0; s.okAt = 0; } // up for an hour: a fresh incident
    if (++s.fails > RETRIES) return;
    const ms = Math.min(30 * retryMs, retryMs * 2 ** (s.fails - 1));
    appendLog(e, `retrying in ${Math.round(ms / 1000)} s (attempt ${s.fails} of ${RETRIES})`);
    clearTimeout(s.restartTimer);
    s.restartTimer = setTimeout(() => { if (s.gen === gen && store[dir] === e) { s.retrying = true; queueDeploy(dir); } }, ms);
    s.restartTimer.unref?.();
  }
  function launch(dir, e, cmd, args, gen) {
    const s = st(dir);
    const fd = fs.openSync(logFile(e), 'a');
    const venv = path.join(dir, '.venv', 'bin'), py = e.start && fs.existsSync(venv) ? { PATH: `${venv}:${process.env.PATH}`, VIRTUAL_ENV: path.dirname(venv) } : {};
    const child = spawnFn(cmd, args, { cwd: dir, detached: true, stdio: ['ignore', fd, fd],
      env: { ...process.env, ...envOf(dir), ...py, PORT: String(e.port), PREVIEW_URL: url(e.slug, e.domain), AGENT_ORCH_PREVIEW: hostOf(e) } });
    fs.closeSync(fd);
    s.child = child;
    e.pid = child.pid; save();
    child.once('error', (err) => appendLog(e, err.message));
    child.once('exit', (code, sig) => {
      if (s.gen !== gen || s.child !== child) return; // stopped on purpose
      s.child = null;
      appendLog(e, `exited (${sig || code})`);
      if (s.status !== 'running') return; // deploy() reports the start-up failure
      s.crashes++;
      if (s.crashes > 5) { setStatus(dir, 'error', { error: `Crashed ${s.crashes} times in a row; press Restart after fixing it.` }); return retryLater(dir, gen); }
      setStatus(dir, 'building', { error: `Crashed (${sig || `exit ${code}`}); restarting…` });
      s.restartTimer = setTimeout(() => { if (s.gen === gen) { s.retrying = true; deploy(dir); } }, Math.min(60000, 1000 * 2 ** s.crashes));
    });
  }

  // One deploy at a time per project; requests during one queue a single re-run.
  function queueDeploy(dir) {
    const s = st(dir);
    if (s.busy) { s.again = true; return s.busy; }
    s.busy = (async () => {
      try { do { s.again = false; await deploy(dir); } while (s.again && store[dir]); }
      catch (err) { log(`deploy ${dir} failed: ${err.message}`); }
      finally { s.busy = null; }
    })();
    return s.busy;
  }

  function view(dir) {
    const e = store[dir];
    if (!e) return null;
    const s = st(dir);
    return { slug: e.slug, domain: e.domain, url: url(e.slug, e.domain), port: e.port, start: e.start || null, status: s.status, kind: s.kind ?? null, error: s.error ?? null, updatedAt: s.updatedAt ?? null,
      cert: certs.get(hostOf(e)) || null,
      extra: (e.extra || []).map((a) => ({ slug: a.slug, domain: a.domain, url: url(a.slug, a.domain), cert: certs.get(hostName(a.slug, a.domain)) || null })) };
  }
  const onDomain = (d) => Object.values(store).filter((e) => addrsOf(e).some((a) => a.domain === d)).length;

  return {
    domains: () => domainList.map((d) => ({ domain: d, previews: onDomain(d) })),
    // A new domain for previews. Its wildcard DNS is looked up so the UI can say whether *.<domain> reaches a server.
    async addDomain(raw) {
      const d = normalizeDomain(raw);
      if (!d) return { error: 'Enter a domain such as example.com.' };
      if (!domainList.includes(d)) { domainList.push(d); oldDomains = oldDomains.filter((x) => x !== d); save(); }
      let ips = [];
      try { ips = await dns.resolve4(`agent-orch-check.${d}`); } catch {}
      onChange(null);
      return { ok: true, domain: d, wildcard: ips };
    },
    removeDomain(raw) {
      const d = normalizeDomain(raw);
      if (!domainList.includes(d)) return { error: 'No such domain.' };
      const n = onDomain(d);
      if (n) return { error: `${n} preview${n > 1 ? 's use' : ' uses'} ${d}: move or remove ${n > 1 ? 'them' : 'it'} first.` };
      if (domainList.length === 1) return { error: 'Keep at least one domain.' };
      domainList = domainList.filter((x) => x !== d);
      if (!oldDomains.includes(d)) oldDomains.push(d);
      save();
      applyCaddy().catch((err) => log(err.message));
      onChange(null);
      return { ok: true };
    },
    setDefaultDomain(raw) {
      const d = normalizeDomain(raw);
      if (!domainList.includes(d)) return { error: 'No such domain.' };
      domainList = [d, ...domainList.filter((x) => x !== d)];
      save();
      onChange(null);
      return { ok: true };
    },
    check,
    view,
    list: () => Object.keys(store).map((dir) => ({ dir, ...view(dir) })),
    // Give `dir` the address `slug`.`domain` (a new one, or a move). Resolves to {ok, ...view} or {error}.
    async set(dir, raw, dom = null, { start } = {}) {
      const c = check(raw, dir, dom);
      if (!c.ok) return { error: c.error };
      const prev = store[dir];
      if (prev?.slug === c.slug && prev.domain === c.domain) return { ok: true, ...view(dir) };
      const port = prev?.port || (await pickPort(dir));
      if (prev) await stop(dir); // while store[dir] still names the old host (its process tag)
      const extra = (prev?.extra || []).filter((a) => !sameAddr(a, c)); // an extra address made the main one leaves the extras
      const aliases = prev ? [...(prev.aliases || []), { slug: prev.slug, domain: prev.domain }]
        .filter((a, i, all) => !sameAddr(a, c) && !extra.some((x) => sameAddr(x, a)) && all.findIndex((b) => sameAddr(a, b)) === i).slice(-5) : [];
      const cmd = start ?? prev?.start;
      store[dir] = { slug: c.slug, domain: c.domain, port, pid: null, ...(cmd && { start: cmd }), ...(extra.length && { extra }), ...(aliases.length && { aliases }) };
      save(); // before the reload, so the entry survives if this process dies during it
      try { await applyCaddy(); } catch (err) {
        if (prev) { store[dir] = prev; queueDeploy(dir); } else delete store[dir];
        save();
        return { error: err.message };
      }
      let moved = null;
      if (prev) {
        fs.rmSync(logFile(prev), { force: true });
        // The project's own files follow the address, committed before the redeploy so it serves the new one everywhere.
        const from = hostOf(prev), to = hostOf(store[dir]), s = st(dir);
        s.moving = true;
        try {
          const files = await rewriteHost(dir, from, to);
          if (files.length) await Promise.race([onMove(dir, { from, to, files }), sleep(15000)]).catch((err) => log(`move ${dir}: ${err.message}`));
          moved = { from: url(prev.slug, prev.domain), files };
        } finally { s.moving = false; }
      }
      const deployed = queueDeploy(dir);
      onChange(dir);
      // So the link works when tapped: the certificate (a new host) and, after a move, the restarted app (up to certWaitMs).
      await Promise.race([Promise.all([certReady(hostOf(store[dir])), prev ? deployed : null]), sleep(certWaitMs)]);
      return { ok: true, ...view(dir), ...(moved && { moved }) };
    },
    // One more address serving the same site. Resolves to {ok, ...view} once its certificate is in (or after certWaitMs).
    async addExtra(dir, raw, dom = null) {
      const e = store[dir];
      if (!e) return { error: 'Give the project an address first.' };
      const c = check(raw, dir, dom);
      if (!c.ok) return { error: c.error };
      if (addrsOf(e).some((a) => sameAddr(a, c))) return { error: 'Already one of its addresses.' };
      if ((e.extra || []).length >= 10) return { error: 'Up to 10 extra addresses.' };
      const prev = { extra: e.extra, aliases: e.aliases };
      e.extra = [...(e.extra || []), { slug: c.slug, domain: c.domain }];
      e.aliases = (e.aliases || []).filter((a) => !sameAddr(a, c)); // an old address that redirected now serves again
      if (!e.aliases.length) delete e.aliases;
      save();
      try { await applyCaddy(); } catch (err) {
        Object.assign(e, prev);
        for (const k of ['extra', 'aliases']) if (!e[k]) delete e[k];
        save();
        return { error: err.message };
      }
      onChange(dir);
      await certReady(hostName(c.slug, c.domain));
      return { ok: true, ...view(dir) };
    },
    async removeExtra(dir, raw, dom) {
      const e = store[dir], slug = String(raw || '').trim() === APEX ? APEX : normalizeSlug(raw), d = normalizeDomain(dom);
      if (!e?.extra?.some((a) => sameAddr(a, { slug, domain: d }))) return { error: 'No such extra address.' };
      e.extra = e.extra.filter((a) => !sameAddr(a, { slug, domain: d }));
      if (!e.extra.length) delete e.extra;
      save();
      forgetCert(hostName(slug, d));
      try { await applyCaddy(); } catch (err) { log(err.message); }
      onChange(dir);
      return { ok: true, ...view(dir) };
    },
    async remove(dir) {
      const e = store[dir];
      if (!e) return { ok: true };
      await stop(dir);
      delete store[dir];
      save();
      live.delete(dir);
      fs.rmSync(logFile(e), { force: true });
      for (const a of addrsOf(e)) forgetCert(hostName(a.slug, a.domain));
      try { await applyCaddy(); } catch (err) { log(err.message); }
      onChange(dir);
      return { ok: true };
    },
    // After a commit/merge: debounced; a no-op when HEAD is where the running deploy already is.
    redeploy(dir) {
      if (!store[dir]) return;
      const s = st(dir);
      clearTimeout(s.timer);
      s.timer = setTimeout(async () => {
        if (s.moving) return; // set() deploys once the move's commit is in
        if (s.status === 'running' && s.healthyHead && s.healthyHead === (await gitHead(dir))) return;
        queueDeploy(dir);
      }, debounceMs);
    },
    restart: (dir) => (store[dir] ? (st(dir).crashes = 0, queueDeploy(dir)) : Promise.resolve()),
    // The saved start command ('' clears it), used from the next deploy on.
    setStart(dir, cmd) { const e = store[dir]; if (!e) return; if (cmd) e.start = cmd; else delete e.start; save(); },
    // Deploy what's committed now, without waiting for redeploy's debounce and without a second run when one's already on this
    // commit. Resolves when it's up or has failed.
    async deployNow(dir) {
      if (!store[dir]) return;
      const s = st(dir);
      clearTimeout(s.timer);
      s.crashes = 0;
      if (s.busy && s.head === await gitHead(dir)) return s.busy;
      return queueDeploy(dir);
    },
    settled: (dir) => st(dir).busy || Promise.resolve(), // the deploy in progress, if any
    logs(dir) {
      const e = store[dir];
      if (!e) return null;
      return (readOr(logFile(e), '') || '').split('\n').slice(-LOG_LINES - 1).join('\n');
    },
    // Boot: make sure Caddy has every preview, kill what an earlier run left behind, then start them all.
    async startAll() {
      // Also when the store is empty but the include isn't, so hosts orphaned by a crash are dropped.
      if (Object.keys(store).length || readOr(includeFile)) await applyCaddy().catch((err) => log(err.message));
      await Promise.all(Object.keys(store).map((dir) => queueDeploy(dir)));
    },
    async stopAll() { await Promise.all(Object.keys(store).map((dir) => stop(dir))); },
    applyCaddy,
  };
}
