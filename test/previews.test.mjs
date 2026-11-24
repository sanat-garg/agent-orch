import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { createPreviews, normalizeSlug, normalizeDomain, caddySubdomains, renderCaddy, detectKind, NOTHING_TO_SERVE } from '../previews.mjs';

const OWNER_CADDY = `greygoose.baby {
	reverse_proxy 127.0.0.1:3000
}

fretbook.greygoose.baby {
	reverse_proxy 127.0.0.1:4310
}
# old.greygoose.baby { }
other.example.com {
	reverse_proxy 127.0.0.1:1
}
`;

// A fake `sudo …` that edits files in the temp dir; caddy validate fails while `bad.fail` is set.
// Certificates are "there" at once unless a test passes its own tlsProbe; `bad.reloadFail` makes systemctl fail.
function setup({ ports = [45100 + Math.floor(Math.random() * 400), 45599], tlsProbe = async () => true, admin = null, certWaitMs = 2000, certTotalMs = 5000, onMove, retryMs } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'previews-'));
  const caddyfile = path.join(tmp, 'Caddyfile'), includeFile = path.join(tmp, 'agent-orch-previews.caddy');
  fs.writeFileSync(caddyfile, OWNER_CADDY);
  const calls = [], bad = { fail: false, reloadFail: false };
  const exec = async (cmd, args) => {
    assert.equal(cmd, 'sudo');
    calls.push(args.join(' '));
    const [c, ...a] = args;
    if (c === 'install') fs.copyFileSync(a[2], a[3]);
    else if (c === 'cp') fs.copyFileSync(a[1], a[2]);
    else if (c === 'rm') fs.rmSync(a[1], { force: true });
    else if (c === 'systemctl') {
      bad.savedAtReload = fs.readFileSync(path.join(tmp, 'data', 'previews.json'), 'utf8');
      if (bad.reloadFail) return { code: 1, stdout: '', stderr: 'Job for caddy.service failed.' };
    } else if (c === 'caddy' && a[0] === 'adapt') return { code: 0, stdout: JSON.stringify({ apps: { http: { servers: { srv0: { listen: [':443'] } } } } }), stderr: '' };
    else if (c === 'caddy' && bad.fail) return { code: 1, stdout: '', stderr: 'INFO using config\nError: adapting config: bad thing' };
    return { code: 0, stdout: '', stderr: '' };
  };
  const changes = [];
  const pv = createPreviews({ dataDir: path.join(tmp, 'data'), caddyfile, includeFile, exec, ports, debounceMs: 20, healthMs: 15000,
    forbid: [path.join(tmp, 'agent-orch')], onChange: (d) => changes.push(d), tlsProbe, admin, certWaitMs, certTotalMs, onMove, retryMs });
  return { tmp, caddyfile, includeFile, calls, bad, pv, changes, cleanup: async () => { await pv.stopAll(); fs.rmSync(tmp, { recursive: true, force: true }); } };
}
const get = (url) => new Promise((resolve, reject) => http.get(url, (r) => { let b = ''; r.on('data', (d) => (b += d)); r.on('end', () => resolve({ status: r.statusCode, body: b })); }).on('error', reject));
const until = async (fn, ms = 20000) => { const t = Date.now() + ms; while (!(await fn())) { if (Date.now() > t) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 100)); } };

test('slug and domain normalisation', () => {
  assert.equal(normalizeSlug('My Cool_App!!'), 'my-cool-app');
  assert.equal(normalizeSlug('--a--b--'), 'a-b');
  assert.equal(normalizeSlug('x'.repeat(60)).length, 40);
  assert.equal(normalizeDomain('https://Example.COM/path'), 'example.com');
  assert.equal(normalizeDomain('*.foo.dev'), 'foo.dev');
  assert.equal(normalizeDomain('localhost'), '');
  assert.deepEqual([...caddySubdomains(OWNER_CADDY, 'greygoose.baby')].sort(), ['', 'fretbook']);
});

test('check: too short, reserved, owner sites, duplicates, own folder, unknown domain, bare domain', async () => {
  const { pv, tmp, cleanup } = setup();
  try {
    assert.match(pv.check('ab').error, /at least 3/);
    assert.match(pv.check('www').error, /reserved/);
    assert.match(pv.check('Fretbook').error, /another site/);
    assert.match(pv.check('shop', path.join(tmp, 'agent-orch')).error, /own folder/);
    assert.match(pv.check('shop', null, 'nope.dev').error, /isn't one of your/);
    const ok = pv.check('My Shop');
    assert.deepEqual(ok, { ok: true, slug: 'my-shop', domain: 'greygoose.baby', url: 'https://my-shop.greygoose.baby' });
    const a = path.join(tmp, 'a'), b = path.join(tmp, 'b');
    fs.mkdirSync(a); fs.mkdirSync(b);
    assert.equal((await pv.set(a, 'my-shop')).ok, true);
    assert.match(pv.check('my-shop', b).error, /Taken by a/);
    assert.equal(pv.check('my-shop', a).ok, true); // its own slug is fine
    // The same name on another domain is free.
    await pv.addDomain('example.dev');
    assert.equal(pv.check('my-shop', b, 'example.dev').ok, true);
    // '@' = the bare domain: fine unless an owner site (or another project) already serves it.
    assert.match(pv.check('@', b).error, /another site/);
    assert.deepEqual(pv.check(' @ ', b, 'example.dev'), { ok: true, slug: '@', domain: 'example.dev', url: 'https://example.dev' });
    assert.equal((await pv.set(b, '@', 'example.dev')).url, 'https://example.dev');
    assert.match(pv.check('@', a, 'example.dev').error, /Taken by b/);
    assert.match(renderCaddy([{ slug: '@', domain: 'example.dev', port: 7 }]), /\nexample\.dev \{\n\tencode gzip\n\treverse_proxy 127\.0\.0\.1:7\n/);
  } finally { await cleanup(); }
});

test('caddy: include generated, import added once with a backup, validate failure rolls back', async () => {
  const { pv, tmp, caddyfile, includeFile, calls, bad, cleanup } = setup();
  try {
    const a = path.join(tmp, 'a'), b = path.join(tmp, 'b');
    fs.mkdirSync(a); fs.mkdirSync(b);
    const r = await pv.set(a, 'alpha');
    assert.equal(r.ok, true);
    assert.equal(r.status === 'stopped' || r.status === 'waiting' || r.status === 'building', true);
    const inc = fs.readFileSync(includeFile, 'utf8');
    assert.match(inc, new RegExp(`alpha\\.greygoose\\.baby \\{\\n\\tencode gzip\\n\\treverse_proxy 127\\.0\\.0\\.1:${r.port}\\n\\}`));
    const main = fs.readFileSync(caddyfile, 'utf8');
    assert.ok(main.startsWith(OWNER_CADDY), 'owner blocks untouched');
    assert.equal(main.split(`import ${includeFile}`).length, 2);
    assert.equal(fs.readFileSync(`${caddyfile}.bak-agent-orch`, 'utf8'), OWNER_CADDY);
    assert.ok(calls.includes('systemctl reload caddy'));
    // Saved before the reload: a Caddy reload once crashed the server mid-request and lost the entry.
    assert.match(bad.savedAtReload, /"slug": "alpha"/);

    await pv.addDomain('example.dev');
    assert.equal((await pv.set(b, 'beta', 'example.dev')).ok, true);
    assert.equal(fs.readFileSync(caddyfile, 'utf8').split(`import ${includeFile}`).length, 2, 'import added once');
    assert.match(fs.readFileSync(includeFile, 'utf8'), /beta\.example\.dev \{/);
    assert.equal(pv.removeDomain('example.dev').error, '1 preview uses example.dev: move or remove it first.');

    // A config Caddy rejects: both files go back, the preview isn't saved, the error is reported.
    const before = fs.readFileSync(includeFile, 'utf8'), reloads = calls.filter((c) => c.startsWith('systemctl')).length;
    bad.fail = true;
    const c = path.join(tmp, 'c'); fs.mkdirSync(c);
    const f = await pv.set(c, 'gamma');
    assert.match(f.error, /rolled back.*bad thing/);
    assert.equal(fs.readFileSync(includeFile, 'utf8'), before);
    assert.equal(pv.view(c), null);
    assert.doesNotMatch(fs.readFileSync(path.join(tmp, 'data', 'previews.json'), 'utf8'), /gamma/);
    assert.equal(calls.filter((x) => x.startsWith('systemctl')).length, reloads);
    bad.fail = false;

    await pv.remove(b);
    assert.doesNotMatch(fs.readFileSync(includeFile, 'utf8'), /beta/);
    assert.equal(pv.removeDomain('example.dev').ok, true);
    assert.deepEqual(pv.domains().map((d) => d.domain), ['greygoose.baby']);
    // Links on the removed domain now redirect to the preview's current address (a real cert, not a TLS error).
    await pv.applyCaddy();
    assert.match(fs.readFileSync(includeFile, 'utf8'), /\nalpha\.example\.dev \{\n\tredir https:\/\/alpha\.greygoose\.baby\{uri\} 308\n\}/);
    assert.match(fs.readFileSync(path.join(tmp, 'data', 'previews.json'), 'utf8'), /"oldDomains": \[\s*"example\.dev"/);
  } finally { await cleanup(); }
});

test('renderCaddy redirects old-domain links, skipping apex, live hosts and the owner\'s sites', () => {
  const out = renderCaddy([{ slug: 'shop', domain: 'new.dev', port: 1 }, { slug: 'blog', domain: 'new.dev', port: 2 },
    { slug: '@', domain: 'new.dev', port: 3 }, { slug: 'live', domain: 'old.dev', port: 4 }],
  { oldDomains: ['old.dev'], taken: (slug, d) => d === 'old.dev' && slug === 'blog' });
  assert.match(out, /\nshop\.old\.dev \{\n\tredir https:\/\/shop\.new\.dev\{uri\} 308\n\}/);
  assert.doesNotMatch(out, /blog\.old\.dev/);
  assert.equal(out.split('\nold.dev {').length, 1);
  assert.equal(out.split('\nlive.old.dev {').length, 2); // its own block, not a redirect too
});

test('renderCaddy sorts hosts and detectKind reads node/static/php/nothing', () => {
  assert.equal(renderCaddy([{ slug: 'b', domain: 'x.dev', port: 2 }, { slug: 'a', domain: 'x.dev', port: 1 }]).indexOf('a.x.dev') <
    renderCaddy([{ slug: 'b', domain: 'x.dev', port: 2 }, { slug: 'a', domain: 'x.dev', port: 1 }]).indexOf('b.x.dev'), true);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kind-'));
  try {
    const mk = (name, files) => { const d = path.join(tmp, name); fs.mkdirSync(d, { recursive: true }); for (const [f, t] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true }); fs.writeFileSync(path.join(d, f), t); } return d; };
    assert.equal(detectKind(mk('n', { 'package.json': '{"scripts":{"start":"node s.js","build":"x"}}' })).kind, 'node');
    assert.equal(detectKind(mk('n', { 'package.json': '{"scripts":{"start":"node s.js","build":"x"}}' })).build, true);
    assert.deepEqual(detectKind(mk('v', { 'package.json': '{"scripts":{"build":"vite build"}}' })).roots, ['dist', 'build', 'out']);
    assert.equal(detectKind(mk('s', { 'index.html': '<h1>hi</h1>' })).kind, 'static');
    assert.deepEqual(detectKind(mk('p', { 'public/index.html': 'x' })).roots, ['public']);
    assert.equal(detectKind(mk('php', { 'index.php': '<?php echo 1;' })).kind, 'php');
    assert.equal(detectKind(mk('e', { 'README.md': 'x' })), null);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('static site is served; empty folder waits; a node app redeploys after a commit', async () => {
  const { pv, tmp, cleanup } = setup();
  try {
    const empty = path.join(tmp, 'empty'); fs.mkdirSync(empty);
    await pv.set(empty, 'empty-one');
    await until(() => pv.view(empty).status === 'waiting');
    assert.equal(pv.view(empty).error, NOTHING_TO_SERVE);

    const site = path.join(tmp, 'site'); fs.mkdirSync(site);
    fs.writeFileSync(path.join(site, 'index.html'), '<h1>static hi</h1>');
    const s = await pv.set(site, 'site-one');
    await until(() => pv.view(site).status === 'running');
    assert.equal(pv.view(site).kind, 'static');
    assert.equal((await get(`http://127.0.0.1:${s.port}/`)).body, '<h1>static hi</h1>');
    assert.equal((await get(`http://127.0.0.1:${s.port}/some/route`)).body, '<h1>static hi</h1>'); // SPA fallback
    assert.equal((await get(`http://127.0.0.1:${s.port}/..%2f..%2fetc/passwd`)).status, 403);

    const app = path.join(tmp, 'app'); fs.mkdirSync(app);
    const write = (msg) => fs.writeFileSync(path.join(app, 'server.js'),
      `require('http').createServer((q, r) => r.end(${JSON.stringify(msg)})).listen(process.env.PORT, '127.0.0.1');`);
    fs.writeFileSync(path.join(app, 'package.json'), '{"name":"app","scripts":{"start":"node server.js"}}');
    write('v1');
    const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: app });
    git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'v1');
    const n = await pv.set(app, 'node-app');
    await until(() => pv.view(app).status === 'running');
    assert.equal(pv.view(app).kind, 'node');
    assert.equal((await get(`http://127.0.0.1:${n.port}/`)).body, 'v1');
    assert.match(pv.logs(app), /\$ |npm start|node server\.js/);

    // Redeploy with HEAD unchanged is a no-op; after a commit it serves the new code.
    write('v2'); git('commit', '-qam', 'v2');
    pv.redeploy(app);
    await until(async () => (await get(`http://127.0.0.1:${n.port}/`).catch(() => ({}))).body === 'v2');
    await until(() => pv.view(app).status === 'running');
  } finally { await cleanup(); }
});

test('a failed start-up is retried with backoff until it comes up (the disk-full outage of 2026-11-09)', async () => {
  const { pv, tmp, cleanup } = setup({ retryMs: 300 });
  try {
    const app = path.join(tmp, 'flaky'); fs.mkdirSync(app);
    fs.writeFileSync(path.join(app, 'server.js'), `if (!require('fs').existsSync('ok')) process.exit(1);
require('http').createServer((q, r) => r.end('up')).listen(process.env.PORT, '127.0.0.1');`);
    fs.writeFileSync(path.join(app, 'package.json'), '{"name":"flaky","scripts":{"start":"node server.js"}}');
    const n = await pv.set(app, 'flaky-app');
    await until(() => pv.view(app).status === 'error');
    await until(() => /retrying in .*attempt 2 of/.test(pv.logs(app)));
    fs.writeFileSync(path.join(app, 'ok'), ''); // the cause goes away; nobody presses Restart
    await until(() => pv.view(app).status === 'running');
    assert.equal((await get(`http://127.0.0.1:${n.port}/`)).body, 'up');
  } finally { await cleanup(); }
});

test('moving an address: old host forwards pages and proxies the rest, files follow, the app restarts on the new URL', async () => {
  const moves = [];
  const { pv, tmp, includeFile, cleanup } = setup({ certWaitMs: 15000, onMove: async (dir, m) => { moves.push(m); } });
  try {
    await pv.addDomain('example.dev');
    const app = path.join(tmp, 'app'); fs.mkdirSync(path.join(app, '.agent-orch', 'tasks'), { recursive: true });
    fs.writeFileSync(path.join(app, 'server.js'),
      `require('http').createServer((q, r) => r.end(process.env.PREVIEW_URL + ' ' + require('fs').readFileSync('.env', 'utf8'))).listen(process.env.PORT, '127.0.0.1');`);
    fs.writeFileSync(path.join(app, 'package.json'), '{"name":"app","scripts":{"start":"node server.js"}}');
    fs.writeFileSync(path.join(app, '.env'), 'PUBLIC_URL=https://alpha.greygoose.baby\n'); // untracked, still rewritten
    fs.writeFileSync(path.join(app, 'README.md'), 'Live at https://alpha.greygoose.baby/app. Not beta-alpha.greygoose.baby, me@alpha.greygoose.baby or alpha.greygoose.baby.example.\n');
    fs.writeFileSync(path.join(app, '.agent-orch', 'tasks', '1-x.md'), 'Checked https://alpha.greygoose.baby\n'); // history stays true
    const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: app });
    git('init', '-q'); git('add', 'server.js', 'package.json', 'README.md', '.agent-orch'); git('commit', '-qm', 'v1');
    const a = await pv.set(app, 'alpha');
    await until(() => pv.view(app).status === 'running');
    assert.equal((await get(`http://127.0.0.1:${a.port}/`)).body, 'https://alpha.greygoose.baby PUBLIC_URL=https://alpha.greygoose.baby\n');

    const r = await pv.set(app, 'shop', 'example.dev');
    assert.equal(r.status, 'running', 'set answers once the app is back up');
    assert.deepEqual(r.moved, { from: 'https://alpha.greygoose.baby', files: ['README.md', '.env'] });
    assert.deepEqual(moves, [{ from: 'alpha.greygoose.baby', to: 'shop.example.dev', files: ['README.md', '.env'] }]);
    assert.equal((await get(`http://127.0.0.1:${r.port}/`)).body, 'https://shop.example.dev PUBLIC_URL=https://shop.example.dev\n');
    assert.equal(fs.readFileSync(path.join(app, 'README.md'), 'utf8'),
      'Live at https://shop.example.dev/app. Not beta-alpha.greygoose.baby, me@alpha.greygoose.baby or alpha.greygoose.baby.example.\n');
    assert.match(fs.readFileSync(path.join(app, '.agent-orch', 'tasks', '1-x.md'), 'utf8'), /alpha\.greygoose\.baby/);
    const inc = fs.readFileSync(includeFile, 'utf8');
    assert.match(inc, new RegExp(`\nalpha\\.greygoose\\.baby \\{\n\tencode gzip\n\t@page method GET HEAD\n\tredir @page https://shop\\.example\\.dev\\{uri\\} 308\n\treverse_proxy 127\\.0\\.0\\.1:${r.port}\n\\}`));
    assert.match(inc, /\nshop\.example\.dev \{/);

    // The old name is free for another project, which then owns that host (no forwarding block any more).
    const b = path.join(tmp, 'b'); fs.mkdirSync(b);
    assert.equal(pv.check('alpha', b).ok, true);
    await pv.set(b, 'alpha');
    assert.doesNotMatch(fs.readFileSync(includeFile, 'utf8'), /redir @page/);
    // Moving back to an earlier address drops it from the forwards.
    await pv.set(app, 'shop-two', 'example.dev');
    assert.deepEqual(pv.list().find((x) => x.dir === app).slug, 'shop-two');
    assert.match(fs.readFileSync(includeFile, 'utf8'), /\nshop\.example\.dev \{\n\tencode gzip\n\t@page/);
    assert.equal(moves.length, 2);
    await pv.set(app, 'shop', 'example.dev');
    assert.doesNotMatch(fs.readFileSync(includeFile, 'utf8'), /\nshop\.example\.dev \{\n\tencode gzip\n\t@page/);
    assert.match(fs.readFileSync(includeFile, 'utf8'), /\nshop-two\.example\.dev \{\n\tencode gzip\n\t@page/);
  } finally { await cleanup(); }
});

test('caddy: a new address waits for its certificate; a failed systemctl reload falls back to the admin API', async () => {
  // A certificate "arrives" on the third probe; the admin API is a local server that records the loaded JSON.
  const probes = [], loads = [];
  const adminSrv = http.createServer((req, res) => { let b = ''; req.on('data', (d) => (b += d)); req.on('end', () => { loads.push([req.method, req.url, JSON.parse(b)]); res.writeHead(200); res.end(); }); });
  await new Promise((r) => adminSrv.listen(0, '127.0.0.1', r));
  const admin = `http://127.0.0.1:${adminSrv.address().port}`;
  const tlsProbe = async (host) => { probes.push(host); return probes.filter((h) => h === host).length >= 3; };
  const { pv, tmp, calls, bad, changes, cleanup } = setup({ tlsProbe, admin, certWaitMs: 5000, certTotalMs: 2500 });
  try {
    const a = path.join(tmp, 'a'), b = path.join(tmp, 'b');
    fs.mkdirSync(a); fs.mkdirSync(b);
    const t = Date.now(), r = await pv.set(a, 'alpha');
    assert.equal(r.ok, true);
    assert.equal(r.cert, 'ok', 'set answers once Caddy serves the certificate');
    assert.ok(Date.now() - t >= 1500, 'waited for the probes (1 s apart)');
    assert.deepEqual(probes, ['alpha.greygoose.baby', 'alpha.greygoose.baby', 'alpha.greygoose.baby'], 'only the new host is probed, not the redirect-only ones');
    assert.ok(changes.includes(a), 'the UI is told when the certificate arrives');
    assert.equal(pv.view(a).cert, 'ok');
    assert.equal(loads.length, 0, 'systemctl worked: no admin API call');

    // systemctl reload fails (a hung reload, a missing private /tmp): the adapted config goes in through the admin API.
    bad.reloadFail = true;
    const r2 = await pv.set(b, 'beta');
    assert.equal(r2.ok, true);
    assert.ok(calls.some((c) => c.startsWith('caddy adapt ')), 'adapted the Caddyfile');
    assert.deepEqual(loads.map(([m, u]) => [m, u]), [['POST', '/load']]);
    assert.equal(loads[0][2].apps.http.servers.srv0.listen[0], ':443');
    assert.equal(r2.cert, 'ok');
    // A host that never gets a certificate within certTotalMs ends 'failed' (Caddy keeps retrying by itself).
    probes.length = 0;
    const never = async (host) => (host === 'gamma.greygoose.baby' ? false : true);
    const g = path.join(tmp, 'g'); fs.mkdirSync(g);
    const { pv: pv2, cleanup: cleanup2 } = setup({ tlsProbe: never, certWaitMs: 100, certTotalMs: 1500 });
    try {
      const r3 = await pv2.set(g, 'gamma');
      assert.equal(r3.cert, 'pending', 'set answers after certWaitMs with the certificate still pending');
      await until(() => pv2.view(g).cert === 'failed', 5000);
    } finally { await cleanup2(); }
    // Removing the address forgets its certificate state.
    await pv.remove(a);
    assert.equal(pv.view(a), null);
  } finally { await cleanup(); adminSrv.close(); }
});

test('extra addresses: served like the main one, held by one project, follow moves, block domain removal, roll back', async () => {
  const { pv, tmp, includeFile, bad, cleanup } = setup();
  try {
    const a = path.join(tmp, 'a'), b = path.join(tmp, 'b');
    fs.mkdirSync(a); fs.mkdirSync(b);
    await pv.addDomain('example.dev');
    assert.match((await pv.addExtra(a, 'shop')).error, /address first/);
    assert.equal((await pv.set(a, 'shop')).ok, true);
    const r = await pv.addExtra(a, '@', 'example.dev');
    assert.equal(r.ok, true);
    assert.deepEqual(r.extra.map((x) => x.url), ['https://example.dev']);
    const inc = fs.readFileSync(includeFile, 'utf8'), port = pv.view(a).port;
    assert.match(inc, new RegExp(`\\nexample\\.dev \\{\\n\\tencode gzip\\n\\treverse_proxy 127\\.0\\.0\\.1:${port}\\n\\}`)); // proxied, no redirect
    assert.match(inc, /\nshop\.greygoose\.baby \{/);
    assert.match((await pv.addExtra(a, 'shop')).error, /Already one of its/);
    assert.match(pv.check('@', b, 'example.dev').error, /Taken by a/);
    assert.match((await pv.set(b, '@', 'example.dev')).error, /Taken by a/);
    assert.match(pv.removeDomain('example.dev').error, /1 preview uses/);
    // Moving the main address keeps the extras; making an extra the main one drops it from the extras.
    await pv.set(a, 'store');
    assert.deepEqual(pv.view(a).extra.map((x) => x.url), ['https://example.dev']);
    await pv.set(a, '@', 'example.dev');
    assert.deepEqual(pv.view(a).extra, []);
    // Re-adding an old (redirecting) address makes it serve again instead of redirecting.
    assert.equal((await pv.addExtra(a, 'store', 'greygoose.baby')).ok, true);
    assert.doesNotMatch(fs.readFileSync(includeFile, 'utf8'), /store\.greygoose\.baby \{[^}]*redir/);
    // A Caddy rejection rolls the extra back.
    bad.fail = true;
    assert.match((await pv.addExtra(a, 'other', 'greygoose.baby')).error, /rolled back/);
    bad.fail = false;
    assert.deepEqual(pv.view(a).extra.map((x) => x.slug), ['store']);
    assert.match((await pv.removeExtra(a, 'nope', 'greygoose.baby')).error, /No such/);
    assert.equal((await pv.removeExtra(a, 'store', 'greygoose.baby')).ok, true);
    assert.doesNotMatch(fs.readFileSync(includeFile, 'utf8'), /\nstore\.greygoose\.baby \{\n\tencode gzip\n\treverse_proxy/);
  } finally { await cleanup(); }
});
