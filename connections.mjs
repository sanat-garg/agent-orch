// Sign-in from the web UI: runs an agent CLI's interactive login inside a detached tmux session on a dedicated
// socket (never the owner's terminals), scrapes the pane for the sign-in URL and one-time code, types back a code the
// owner pastes, and cleans up when the CLI exits, is cancelled, or LOGIN_TIMEOUT passes.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';

export const SOCKET = 'agent-orch-login';
export const LOGIN_TIMEOUT = 10 * 60_000; // opening the link, approving and pasting a code back takes a while
export const LOGIN_PROMPT_TIMEOUT = 10_000;
const EXIT_RE = /__AO_EXIT:(\d+)/;

// Per-agent login specs. start: argv run in the pane. url/code: regexes (group 1) or functions over the captured pane
// text; url falls back to `defaultUrl`. needsPastedCode: the CLI waits for a code from the browser (POST …/code).
// answers: prompts auto-answered once each with the given keys. successRe: printed on success (exit 0 counts as
// success too).
// logout: argv; logoutWarning: logout then needs {confirm: true}. Status checks stay with
// their owners (agents.mjs `loggedIn()`; github.mjs `gh.status()`), passed in as each entry's signedIn().
const BIN = path.join(os.homedir(), '.local/bin');
// Claude Code 2.1.330 also prints a compact query (z- followed by 43 URL-safe characters).
// Keep waiting for state on long URLs, which can arrive in pieces across pane captures.
const CLAUDE_COMPLETE = /[?&]state=[^&\s]+|\/oauth\/authorize\?z-[\w-]{43}$/;
export const SPECS = {
  // `claude auth login --claudeai` = the Claude subscription (never --console, which bills API usage). It prints an
  // OAuth URL and waits at "Paste code here if prompted >" for the code the callback page shows.
  claude: {
    start: [path.join(BIN, 'claude'), 'auth', 'login', '--claudeai'],
    url: /(https:\/\/claude\.(?:com|ai)\/\S*oauth\/authorize\S+)/,
    complete: CLAUDE_COMPLETE,
    needsPastedCode: true,
    successRe: /Login successful/i,
    logout: [path.join(BIN, 'claude'), 'auth', 'logout'],
    logoutWarning: 'Every chat and orchestrator agent in agent-orch runs on this Claude login. Signing out stops them all until you sign in again.',
  },
  // `claude setup-token`: a long-lived (about a year) OAuth token on the subscription, for machines that don't sign
  // in themselves (agent-share.mjs shares it with the workers). The same OAuth page and pasted code as a sign-in; the
  // token it prints is captured, then the session and its scrollback are killed.
  claudeShare: {
    start: [path.join(BIN, 'claude'), 'setup-token'],
    url: /(https:\/\/claude\.(?:com|ai)\/\S*oauth\/authorize\S+)/,
    complete: CLAUDE_COMPLETE,
    needsPastedCode: true,
    successRe: /sk-ant-oat01-/,
    capture: /(sk-ant-oat01-[A-Za-z0-9_-]{20,})/,
    captureError: "claude setup-token finished without printing a token",
  },
  codex: {
    start: ['codex', 'login', '--device-auth', '-c', 'forced_login_method="chatgpt"'],
    url: /(https:\/\/auth\.openai\.com\/\S+)/,
    code: /one-time code[^\n]*\n\s*([A-Z0-9]{4,}-[A-Z0-9]{4,})/,
    needsPastedCode: false,
    successRe: /successfully logged in/i,
    logout: ['codex', 'logout'],
  },
  github: {
    start: ['gh', 'auth', 'login', '--hostname', 'github.com', '--git-protocol', 'https', '--web'],
    url: /(https:\/\/github\.com\/login\/device)/,
    defaultUrl: 'https://github.com/login/device',
    code: /one-time code:\s*([A-Z0-9]{4}-[A-Z0-9]{4})/,
    needsPastedCode: false,
    answers: [[/Authenticate Git with your GitHub credentials\?/i, ['Y', 'Enter']], [/Press Enter to open/i, ['Enter']]],
    successRe: /Logged in as (\S+)|Authentication complete/i,
    logout: ['gh', 'auth', 'logout', '--hostname', 'github.com'],
  },
};
const grab = (re, text) => text.match(re)?.[1] || null;
// A sign-in URL. Claude's setup-token screen (Ink) hard-wraps a long line at the pane width with real newlines, which
// capture-pane -J can't join, so a long URL line continues on the lines after it while they are URL characters only
// (a blank line, or text with spaces, ends it); a short line never wrapped. The pane is 1000 wide so this is rare.
function grabUrl(re, text) {
  const m = text.match(re);
  if (!m) return null;
  let url = m[1];
  const start = text.lastIndexOf('\n', m.index) + 1, end = m.index + m[0].length;
  if (end - start < 200 || text[end] !== '\n') return url;
  for (const line of text.slice(end + 1).split('\n')) {
    if (!/^[A-Za-z0-9%&=_.~:/?#+-]+$/.test(line)) break;
    url += line;
  }
  return url;
}
function genericPrompt(text) {
  const lines = String(text || '').split('\n').map((l) => l.trimEnd()).filter(Boolean);
  const prompt = lines.findIndex((l) => /^\s*\?/.test(l) || /^\s*[❯›>]\s*\S/.test(l) || /\(y\/N\)\s*$/.test(l));
  return prompt < 0 ? null : lines.slice(Math.max(0, lines.length - 12)).join('\n');
}

// What the pane shows so far: {url, code, prompts (indices of `answers` visible), exited, exitCode, ok, error}.
export function parsePane(spec, text) {
  text = String(text || '').replace(/\r/g, '');
  // Only publish a complete link. The next poll may have the rest.
  let url = grabUrl(spec.url, text);
  if (url && spec.complete && !spec.complete.test(url)) url = null;
  url ||= spec.defaultUrl || null;
  const code = spec.code ? grab(spec.code, text) : null;
  const prompts = (spec.answers || []).flatMap(([re], i) => (re.test(text) ? [i] : []));
  const promptText = genericPrompt(text);
  const ex = text.match(EXIT_RE);
  if (!ex) return { url, code, prompts, ...(promptText ? { prompt: promptText } : {}), exited: false, exitCode: null, ok: false, error: null };
  const exitCode = Number(ex[1]);
  const ok = exitCode === 0 || !!spec.successRe?.test(text);
  const before = text.slice(0, ex.index).split('\n').map((l) => l.trim()).filter(Boolean);
  // A failure's last line is shown in the UI: never with a token in it.
  const error = ok ? null : (before.filter((l) => /error|fail|expired|denied|cancel/i.test(l)).pop() || before.pop() || `exited with code ${exitCode}`)
    .replace(/sk-ant-[A-Za-z0-9_-]+/g, '[token]').slice(0, 300);
  return { url, code, prompts, ...(promptText ? { prompt: promptText } : {}), exited: true, exitCode, ok, error };
}

export const onPath = (bin, env = process.env) => String(env.PATH || '').split(':').some((d) => {
  try { fs.accessSync(path.join(d || '.', bin), fs.constants.X_OK); return true; } catch { return false; }
});
const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
export const tmuxRunnerFor = (socket) => (args) => new Promise((resolve) => {
  execFile('tmux', ['-L', socket, ...args], { timeout: 5000 }, (err, out, stderr) => resolve({ ok: !err, out: String(out || ''), err: String(stderr || err?.message || '').trim() }));
});
export const tmuxRunner = tmuxRunnerFor(SOCKET);
// The sign-in socket for a server instance. Each instance clears its own socket at boot (orphans of a previous run:
// createConnections), and a tmux socket is per user, not per instance: a test server (its own data dir) booting on the
// live server's socket ended the owner's sign-in in progress ("the sign-in session ended unexpectedly"). So every data
// dir has its own socket, stable across its restarts. The live server's isn't plain SOCKET either: older checkouts on
// the same machine (task worktrees, other sessions' worktrees) still clear SOCKET when their test servers boot.
export function loginSocketFor(dataDir, liveDataDir) {
  if (path.resolve(dataDir) === path.resolve(liveDataDir)) return `${SOCKET}-live`;
  return `${SOCKET}-${crypto.createHash('sha256').update(path.resolve(dataDir)).digest('hex').slice(0, 10)}`;
}

// The tmux subset createConnections uses (new-session, capture-pane, send-keys, kill-session, kill-server), backed by
// `script` (a pty from util-linux or BSD) for machines without tmux (a Mac without Homebrew's tmux). Each session is
// its own process group; the pane is the last 64 KB of output with ANSI escapes stripped.
const KEYS = { Enter: '\r', Escape: '\x1b', Space: ' ', Tab: '\t', BSpace: '\x7f' };
const ANSI_RE = /\x1b(?:\[[0-?]*[ -\/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[()][0-9A-B]|[=>78])/g;
export function ptyRunner({ platform = process.platform, script = 'script' } = {}) {
  const sessions = new Map(); // name -> {child, out}
  const target = (args) => String(args[args.indexOf('-t') + 1] || '').replace(/^=/, '').replace(/:.*$/, '');
  const kill = (s) => { try { process.kill(-s.child.pid, 'SIGKILL'); } catch {} };
  return async (args) => {
    const [cmd, ...rest] = args;
    if (cmd === 'kill-server') { for (const s of sessions.values()) kill(s); sessions.clear(); return { ok: true, out: '' }; }
    if (cmd === 'new-session') {
      const name = rest[rest.indexOf('-s') + 1], cwd = rest.includes('-c') ? rest[rest.indexOf('-c') + 1] : os.homedir();
      const x = rest.includes('-x') ? rest[rest.indexOf('-x') + 1] : '250', y = rest.includes('-y') ? rest[rest.indexOf('-y') + 1] : '50';
      const line = `stty cols ${x} rows ${y} 2>/dev/null; ${rest[rest.length - 1]}`;
      const argv = platform === 'darwin' ? ['-q', '/dev/null', 'sh', '-c', line] : ['-qfc', `sh -c ${shq(line)}`, '/dev/null'];
      let child;
      try { child = spawn(script, argv, { cwd, detached: true, stdio: ['pipe', 'pipe', 'pipe'] }); } catch { return { ok: false, out: '' }; }
      const s = { child, out: '', exited: false };
      const add = (d) => { s.out = (s.out + d).slice(-65536); };
      child.stdout.on('data', add); child.stderr.on('data', add);
      child.on('error', () => { s.exited = true; });
      child.on('exit', () => { s.exited = true; });
      child.stdin.on('error', () => {});
      await new Promise((r) => setTimeout(r, 50));
      if (s.exited && !s.out) return { ok: false, out: '' };
      sessions.set(name, s);
      return { ok: true, out: '' };
    }
    const name = target(rest), s = sessions.get(name);
    if (cmd === 'kill-session') { if (s) { kill(s); sessions.delete(name); } return { ok: !!s, out: '' }; }
    if (!s) return { ok: false, out: '' };
    if (cmd === 'capture-pane') return { ok: true, out: s.out.replace(ANSI_RE, '') };
    if (cmd === 'send-keys') {
      const i = rest.indexOf('-t'), keys = rest.filter((_, j) => j !== i && j !== i + 1);
      const literal = keys[0] === '-l';
      const words = literal ? keys.slice(keys[1] === '--' ? 2 : 1) : keys;
      const text = literal ? words.join(' ') : words.map((k) => KEYS[k] ?? k).join('');
      if (s.exited || !s.child.stdin.writable) return { ok: false, out: '' };
      s.child.stdin.write(text);
      return { ok: true, out: '' };
    }
    return { ok: false, out: '' };
  };
}

// entries: [{id, label, installed(), signedIn(), account?(), detail?(), health?(), spec?, envFilter?, afterChange?()}]. detail: extra
// row fields while signed in. health({installed, signedIn, account}):
// the row's `health` (health.mjs healthRow). onChange(list) fires on every state change (the server broadcasts it).
// tmux/pollMs/timeoutMs are injectable for tests.
export function createConnections({ entries, env = process.env, onChange = () => {}, tmux = tmuxRunner, pollMs = 1000, timeoutMs = LOGIN_TIMEOUT, promptTimeoutMs = LOGIN_PROMPT_TIMEOUT, log = () => {} }) {
  const byId = new Map(entries.map((e) => [e.id, e]));
  const logins = new Map(); // id -> {state, url, code, needsPastedCode, error, startedAt, timer, answered}
  const session = (id) => `login-${id}`;
  // Logins live in memory, so sessions left on the socket by a previous server process are orphans (AUDIT #23).
  const booted = Promise.resolve().then(() => tmux(['kill-server'])).catch(() => {});

  const view = (l) => l && { state: l.state, url: l.url, code: l.code, needsPastedCode: l.needsPastedCode, error: l.error, ...(l.prompt ? { prompt: l.prompt } : {}), startedAt: l.startedAt };
  function list() {
    return entries.map((e) => {
      let installed = false, signedIn = false, account = null, detail = {};
      try {
        installed = !!e.installed(); signedIn = installed && !!e.signedIn(); account = signedIn ? e.account?.() || null : null;
        if (signedIn) detail = e.detail?.() || {};
        if (e.health) detail.health = e.health({ installed, signedIn, account });
      } catch {}
      // ui: an entry's own wording ({on, off, connect, disconnect}) for rows that aren't a plain sign-in.
      return { id: e.id, label: e.label, installed, signedIn, account, canLogin: !!e.spec, canLogout: !!(e.spec?.logout || e.logout),
        ...(e.spec?.logoutWarning ? { logoutWarning: e.spec.logoutWarning } : {}), ...(e.ui ? { ui: e.ui } : {}), ...detail, login: view(logins.get(e.id)) || null };
    });
  }
  const changed = () => { try { onChange(list()); } catch {} };

  // Acts only on login `l` while it is still the current one, so an orphaned timer can't end a newer login.
  async function finish(id, state, error = null, l = logins.get(id)) {
    if (!l || logins.get(id) !== l || l.state !== 'waiting') return;
    log(`${id}: sign-in ${state}${error ? `: ${error}` : ''} after ${Math.round((Date.now() - l.startedAt) / 1000)} s`);
    clearInterval(l.timer);
    clearTimeout(l.deadline);
    Object.assign(l, { state, error });
    await tmux(['kill-session', '-t', `=${session(id)}`]);
    try { await byId.get(id).afterChange?.(); } catch {}
    changed();
  }

  async function poll(id, l) {
    const e = byId.get(id);
    if (logins.get(id) !== l || l.state !== 'waiting' || l.polling) return;
    l.polling = true;
    try {
      const r = await tmux(['capture-pane', '-p', '-J', '-S', '-200', '-t', `=${session(id)}:`]);
      if (logins.get(id) !== l || l.state !== 'waiting') return;
      if (!r.ok) {
        const has = await tmux(['has-session', '-t', `=${session(id)}`]);
        log(`${id}: capture-pane failed (${r.err || 'no detail'}); the session ${has.ok ? 'still exists' : `is gone (${has.err || 'no detail'})`}`);
        if (has.ok) return; // a passing hiccup: the next poll tries again
        return finish(id, 'failed', 'the sign-in session ended unexpectedly', l);
      }
      const p = parsePane(l.spec, r.out);
      for (const i of p.prompts) {
        if (l.answered.has(i)) continue;
        l.answered.add(i);
        await tmux(['send-keys', '-t', `=${session(id)}:`, ...l.spec.answers[i][1]]);
      }
      // spec.capture: a value the command prints on success (a token) goes to the entry's onCapture before the
      // session (and so its scrollback) is killed; it is never kept in the login's view or a log.
      if (p.exited && p.ok && l.spec.capture) {
        const v = grab(l.spec.capture, r.out.replace(/\r/g, ''));
        if (!v) return finish(id, 'failed', l.spec.captureError || 'the command finished without printing what was expected', l);
        try { await e.onCapture(v); } catch (err) { return finish(id, 'failed', err.message, l); }
      }
      if (p.exited) return finish(id, p.ok ? 'done' : 'failed', p.error, l);
      if (p.url !== l.url || p.code !== l.code) { l.url = p.url; l.code = p.code; changed(); }
      if (!l.url && !l.code && p.prompt && Date.now() - l.startedAt >= promptTimeoutMs && l.prompt !== p.prompt) {
        l.prompt = p.prompt;
        changed();
      }
    } finally { l.polling = false; }
  }

  async function start(id) {
    const e = byId.get(id);
    if (!e) return { status: 404, error: 'No such connection' };
    if (!e.spec) return { status: 400, error: `${e.label} can't be signed in from here yet` };
    const spec = e.spec;
    if (!e.installed()) return { status: 409, error: `${e.label} is not installed` };
    if (logins.get(id)?.state === 'waiting') return { status: 200, login: view(logins.get(id)) };
    // Strip the API-billing env vars (a login must end on the subscription), and keep the exit status visible.
    const argv = spec.start;
    const unset = e.envFilter ? Object.keys(env).filter((k) => e.envFilter.test(k)) : [];
    const cmd = `${unset.length ? `unset ${unset.join(' ')}; ` : ''}${argv.map(shq).join(' ')}; printf '\\n__AO_EXIT:%s\\n' $?; sleep 3600`;
    // The entry goes in before the first await, so a second start returns it and a cancel can reach it (AUDIT #22).
    const l = { state: 'waiting', url: null, code: null, prompt: null, needsPastedCode: !!spec.needsPastedCode, error: null, startedAt: Date.now(),
      answered: new Set(), spec };
    logins.set(id, l);
    await booted;
    await tmux(['kill-session', '-t', `=${session(id)}`]);
    // 1000 columns: a sign-in URL (Claude's run to ~470 characters) fits on one line, even in a UI that hard-wraps.
    const r = await tmux(['new-session', '-d', '-s', session(id), '-x', '1000', '-y', '50', '-c', os.homedir(), cmd]);
    if (l.state !== 'waiting') { // cancelled while starting: don't leave the new session behind
      if (r.ok) await tmux(['kill-session', '-t', `=${session(id)}`]);
      return { status: 200, login: view(l) };
    }
    if (!r.ok) { logins.delete(id); return { status: 500, error: 'could not start tmux' }; }
    l.timer = setInterval(() => poll(id, l).catch(() => {}), pollMs);
    l.deadline = setTimeout(() => finish(id, 'failed', `timed out after ${Math.round(timeoutMs / 60_000)} minutes`, l), timeoutMs);
    log(`${id}: sign-in started (${session(id)})`);
    changed();
    poll(id, l).catch(() => {});
    return { status: 200, login: view(l) };
  }

  async function submitCode(id, code) {
    const l = logins.get(id), e = byId.get(id);
    if (!l || l.state !== 'waiting') return { status: 409, error: 'No sign-in in progress' };
    if (!l.spec.needsPastedCode) return { status: 400, error: `${e.label} doesn't take a pasted code` };
    code = String(code || '').trim();
    if (!code || code.length > 4096 || /[\r\n]/.test(code)) return { status: 400, error: 'Invalid code' };
    // `--` so a code starting with '-' isn't read as tmux flags; no Enter when the code didn't get typed.
    const r = await tmux(['send-keys', '-t', `=${session(id)}:`, '-l', '--', code]);
    if (!r.ok) return { status: 500, error: 'could not send the code to the sign-in session' };
    await tmux(['send-keys', '-t', `=${session(id)}:`, 'Enter']);
    return { status: 200, login: view(l) };
  }

  async function cancel(id) {
    if (!byId.has(id)) return { status: 404, error: 'No such connection' };
    await finish(id, 'cancelled');
    return { status: 200, ok: true, login: view(logins.get(id)) || null };
  }

  async function logout(id, { confirm = false } = {}) {
    const e = byId.get(id);
    if (!e) return { status: 404, error: 'No such connection' };
    if (!e.spec?.logout && !e.logout) return { status: 400, error: `${e.label} can't be signed out from here` };
    if (e.spec?.logoutWarning && confirm !== true) return { status: 409, error: e.spec.logoutWarning, needsConfirm: true };
    if (e.logout) { // the entry's own "disconnect" (e.g. stop sharing), not a CLI sign-out
      const r = await e.logout();
      changed();
      return r?.error ? { status: r.status || 500, error: r.error } : { status: 200, ok: true };
    }
    const argv = e.spec.logout;
    const unset = new Set(e.envFilter ? Object.keys(env).filter((k) => e.envFilter.test(k)) : []);
    const r = await new Promise((resolve) => execFile(argv[0], argv.slice(1), {
      timeout: 15000, env: Object.fromEntries(Object.entries(env).filter(([k]) => !unset.has(k))),
    }, (err, out, stderr) => resolve({ ok: !err, err: String(stderr || err?.message || '').trim() })));
    try { await e.afterChange?.(); } catch {}
    changed();
    return r.ok ? { status: 200, ok: true } : { status: 500, error: r.err.split('\n').pop() || 'sign-out failed' };
  }

  // A login is in progress (its tmux session on SOCKET must not be reaped).
  const active = () => [...logins.values()].some((l) => l.state === 'waiting');
  return { list, start, submitCode, cancel, logout, active };
}

// The `email` claim of a JSON credential file's id_token (payload decoded locally, never verified or sent anywhere).
function idTokenEmail(file, pick) {
  try {
    const jwt = pick(JSON.parse(fs.readFileSync(file, 'utf8')));
    const claims = JSON.parse(Buffer.from(String(jwt).split('.')[1], 'base64url').toString());
    return typeof claims.email === 'string' && claims.email || null;
  } catch { return null; }
}
// The ChatGPT account email from ~/.codex/auth.json's id_token, when there is one.
export const codexAccount = (home = os.homedir()) => idTokenEmail(path.join(home, '.codex/auth.json'), (a) => a.tokens?.id_token);
