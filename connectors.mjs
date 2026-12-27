// Sign-in for connectors: the http MCP servers in extensions.mjs's list that want OAuth (Notion, Linear, Canva…). Head only.
// connect() runs the MCP authorization flow (RFC 9728 discovery, dynamic client registration or the owner's own client id,
// PKCE) through the MCP SDK's client/auth.js; the browser comes back to CALLBACK_PATH, whose one-time `state` is the
// credential (the phone app opens sign-ins in another browser, without agent-orch's session).
// Tokens never leave this process: runs get RELAY_PATH/<id> with a per-connector key (extensions.mjs relayed()) and relay()
// adds the current token. So refresh tokens, which rotate, have one user, an hour-long task outlives an hour-long token,
// and workers (which reach the relay on the origin the owner signed in from) hold no account credentials.
// <DATA>/extensions/connectors.json (0600): {id: {client, tokens, expiresAt, discovery, redirect, own}}.
// accountConnectors(): the connectors of the owner's Claude account, which Claude Code loads by itself (`claude mcp list`).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { auth, extractWWWAuthenticateParams, refreshAuthorization } from '@modelcontextprotocol/sdk/client/auth.js';
import { InvalidGrantError, InvalidClientError, UnauthorizedClientError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { probeMcp } from './mcp-probe.mjs';

export const RELAY_PATH = '/connector';
export const CALLBACK_PATH = '/oauth/connector';
const PENDING_MS = 15 * 60_000, EARLY_MS = 60_000, ACCOUNT_MS = 10 * 60_000, MAX_BODY = 20 << 20;
const PASS_UP = ['content-type', 'accept', 'mcp-session-id', 'mcp-protocol-version', 'last-event-id'];
const PASS_DOWN = ['content-type', 'cache-control', 'mcp-session-id', 'mcp-protocol-version', 'retry-after'];
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const short = (e) => String(e?.message || e).replace(/\s+/g, ' ').trim().slice(0, 300);
// The server's own headers, minus an Authorization the sign-in replaces.
const withToken = (headers, token) => ({ ...Object.fromEntries(Object.entries(headers || {}).filter(([k]) => !token || k.toLowerCase() !== 'authorization')), ...(token && { Authorization: `Bearer ${token}` }) });
const sameKey = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

// `claude mcp list` lines: "claude.ai <name>: <url> - ✔ Connected". Only the account's; the name may hold ': '.
export function parseAccountList(out) {
  return String(out || '').split('\n').flatMap((line) => {
    const m = /^claude\.ai (.+): (https?:\/\/\S+)(?: \([A-Z]+\))? - (.*)$/.exec(line.trim());
    if (!m) return [];
    const state = /connected/i.test(m[3]) && !/fail|not/i.test(m[3]) ? 'ok' : /auth/i.test(m[3]) ? 'signin' : 'error';
    return [{ name: m[1], url: m[2], state }];
  });
}

export function createConnectors({ dataDir, ext, listAccount = async () => '', fetch: fetchImpl = globalThis.fetch, onChange = () => {}, log = () => {} }) {
  const file = path.join(dataDir, 'extensions', 'connectors.json');
  let store = {};
  try { store = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch {}
  const save = () => {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(store), { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
  };
  const pending = new Map(); // state -> {name, url, origin, entry, verifier, at}: a sign-in under way
  const status = new Map(); // server name -> {url, state: 'ok'|'signin'|'error'|'checking', tools?, error?}
  const refreshing = new Map(); // id -> Promise (one refresh at a time: refresh tokens rotate)
  const timed = (ms) => (u, init = {}) => fetchImpl(u, { ...init, signal: init.signal || AbortSignal.timeout(ms) });
  const setStatus = (s, st) => { status.set(s.name, { url: s.url, ...st }); onChange(); return st; };

  // What the list shows of a server (extensions.mjs publicMcp).
  function info(s) {
    const st = status.get(s.name), e = s.oauth && store[s.oauth.id];
    return { signedIn: !!e?.tokens, ownClient: !!e?.own, status: st?.url === s.url ? { state: st.state, tools: st.tools, error: st.error } : s.oauth && !e?.tokens ? { state: 'signin' } : null };
  }
  // A removed server, or one moved to another URL, takes its sign-in with it.
  function prune() {
    const servers = ext.servers(), ids = new Set(servers.map((s) => s.oauth?.id));
    const gone = Object.keys(store).filter((id) => !ids.has(id));
    for (const id of gone) delete store[id];
    if (gone.length) save();
    for (const name of status.keys()) if (!servers.some((s) => s.name === name)) status.delete(name);
  }

  // The SDK's provider for one sign-in. tokens() is always empty: a connect is a new sign-in, never a silent refresh.
  const provider = (p, onUrl) => ({
    redirectUrl: p.entry.redirect,
    clientMetadata: { client_name: 'agent-orch', redirect_uris: [p.entry.redirect], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' },
    state: () => p.state,
    clientInformation: () => p.entry.client,
    saveClientInformation: (c) => { p.entry.client = c; },
    tokens: () => undefined,
    saveTokens: (t) => keep(p.entry, t),
    codeVerifier: () => p.verifier,
    saveCodeVerifier: (v) => { p.verifier = v; },
    discoveryState: () => p.entry.discovery,
    saveDiscoveryState: (d) => { p.entry.discovery = d; },
    redirectToAuthorization: (u) => onUrl?.(u),
  });
  const keep = (entry, t) => { entry.tokens = t; entry.expiresAt = t.expires_in ? Date.now() + Number(t.expires_in) * 1000 : null; };

  // Does the server answer as it is (its headers, or the sign-in it has)? {state, tools, error, www} (www: its 401's hints).
  async function look(s) {
    const token = s.oauth ? await accessToken(s.oauth.id).catch(() => null) : null;
    if (s.oauth && !token) return { state: 'signin' };
    const headers = withToken(s.headers, token);
    let r;
    try {
      r = await timed(15_000)(s.url, { method: 'POST', headers: { ...headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'agent-orch', version: '1' } } }) });
    } catch (e) { return { state: 'error', error: `Couldn't reach ${new URL(s.url).host}: ${short(e.cause || e)}` }; }
    await r.body?.cancel().catch(() => {});
    if (r.status === 401) return { state: 'signin', www: extractWWWAuthenticateParams(r) };
    const p = await probeMcp({ ...s, headers });
    return p.ok ? { state: 'ok', tools: p.tools.length } : /^HTTP 401\b/.test(p.error) ? { state: 'signin' } : { state: 'error', error: p.error };
  }
  async function check(name) {
    const s = ext.server(name);
    if (!s || s.type !== 'http') return null;
    const { state, tools, error } = await look(s);
    return ext.server(name)?.url === s.url ? setStatus(s, { state, tools, error }) : null;
  }

  // {connected, tools} when it works already, else {authorize: url} to send the browser to.
  async function connect(name, { origin, signIn = false, clientId = '', clientSecret = '' } = {}) {
    const s = ext.server(name);
    if (!s) throw new Error('No such connector');
    if (s.type !== 'http') throw new Error('Only HTTP connectors have a sign-in');
    const found = await look(s);
    if (!signIn && !clientId) {
      const { state, tools, error } = found;
      if (state !== 'signin') setStatus(s, { state, tools, error });
      if (state === 'ok') return { connected: true, tools };
      if (state === 'error') throw new Error(error);
    }
    const redirect = `${origin}${CALLBACK_PATH}`, old = s.oauth && store[s.oauth.id];
    const own = clientId ? { client_id: String(clientId).trim(), ...(clientSecret && { client_secret: String(clientSecret).trim() }) } : old?.own ? old.client : null;
    const p = { name, url: s.url, origin, state: crypto.randomBytes(24).toString('base64url'), at: Date.now(),
      entry: { redirect, own: !!own, client: own || (old?.redirect === redirect ? old.client : undefined) } };
    let authorize = null;
    try {
      await auth(provider(p, (u) => { authorize = u; }), { serverUrl: s.url, scope: found.www?.scope, resourceMetadataUrl: found.www?.resourceMetadataUrl, fetchFn: timed(15_000) });
    } catch (e) {
      setStatus(s, { state: 'signin' });
      if (/dynamic client registration|register/i.test(e.message)) throw Object.assign(new Error(`${new URL(s.url).host} doesn't let apps register themselves. Add a client ID from its developer settings, with this redirect URL: ${redirect}`), { needsClient: true, redirect });
      throw new Error(`Couldn't start the sign-in: ${short(e)}`);
    }
    if (!authorize || !/^https?:$/.test(authorize.protocol)) throw new Error("Couldn't start the sign-in: no sign-in page was offered");
    setStatus(s, { state: 'signin' });
    for (const [k, x] of pending) if (Date.now() - x.at > PENDING_MS || x.name === name) pending.delete(k);
    pending.set(p.state, p);
    return { authorize: authorize.href };
  }

  // The browser is back from the provider: trades the code for tokens. Answers a small page of its own.
  async function callback(res, q) {
    const p = pending.get(q.get('state') || '');
    pending.delete(q.get('state') || '');
    let error = '';
    const s = p && ext.server(p.name);
    if (!p || Date.now() - p.at > PENDING_MS) error = 'This sign-in link has expired. Start again from agent-orch.';
    else if (!s || s.url !== p.url) error = 'This connector was changed or removed while you signed in. Start again from agent-orch.';
    else if (q.get('error') || !q.get('code')) error = q.get('error') === 'access_denied' ? 'Access was declined, so nothing was connected.' : q.get('error_description') || q.get('error') || 'No sign-in code came back.';
    else {
      try {
        await auth(provider(p), { serverUrl: s.url, authorizationCode: q.get('code'), fetchFn: timed(20_000) });
        const id = crypto.randomBytes(12).toString('hex');
        store[id] = p.entry;
        save();
        ext.setMcpAuth(p.name, { id, key: crypto.randomBytes(32).toString('base64url'), origin: p.origin }); // prunes the old one
        const st = await check(p.name);
        if (st?.state !== 'ok') error = `Signed in, but the connector doesn't answer yet${st?.error ? `: ${st.error}` : '.'}`;
      } catch (e) { error = `The sign-in didn't finish: ${short(e)}`; log(`${p.name}: ${short(e)}`); }
    }
    page(res, error ? 'Not connected' : `${p.name} is connected`, error || 'Your chats and tasks can use it from their next message.', !error);
  }
  function page(res, title, text, ok) {
    const nonce = crypto.randomBytes(12).toString('base64');
    res.writeHead(ok ? 200 : 400, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; frame-ancestors 'none'` });
    res.end(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><title>${esc(title)}</title>
<style nonce="${nonce}">:root{color-scheme:light dark}body{margin:0;min-height:100dvh;display:grid;place-content:center;padding:24px;font:16px/1.5 -apple-system,"SF Pro Text",system-ui,sans-serif;background:light-dark(#fff,#1c1c1e);color:light-dark(#1d1d1f,#f5f5f7)}main{max-width:360px}h1{margin:0 0 8px;font-size:22px;line-height:1.25}p{margin:0 0 24px;color:light-dark(#6e6e73,#a1a1a6);overflow-wrap:anywhere}a{display:inline-flex;align-items:center;min-height:44px;padding:0 20px;border-radius:10px;background:light-dark(#1d1d1f,#f5f5f7);color:light-dark(#fff,#1d1d1f);font-weight:600;text-decoration:none}</style>
<main><h1>${esc(title)}</h1><p>${esc(text)}</p><a href="/">Back to agent-orch</a></main>${ok ? `<script nonce="${nonce}">setTimeout(() => window.close(), 1200)</script>` : ''}</html>`);
  }

  // The current access token, refreshed when it is about to run out (or `force`: the server just refused it).
  async function accessToken(id, force = false) {
    const e = store[id];
    if (!e?.tokens) return null;
    if (!force && !(e.expiresAt && Date.now() > e.expiresAt - EARLY_MS)) return e.tokens.access_token;
    if (!e.tokens.refresh_token) return force ? null : e.tokens.access_token; // nothing to refresh with: the server decides
    if (!refreshing.has(id)) {
      const d = e.discovery || {};
      refreshing.set(id, refreshAuthorization(d.authorizationServerUrl, { metadata: d.authorizationServerMetadata, clientInformation: e.client,
        refreshToken: e.tokens.refresh_token, resource: d.resourceMetadata?.resource, fetchFn: timed(20_000) })
        .then((t) => { keep(e, t); if (store[id] === e) save(); return t.access_token; }, (err) => {
          if (![InvalidGrantError, InvalidClientError, UnauthorizedClientError].some((C) => err instanceof C)) throw err; // a blip: keep the sign-in
          log(`${id}: the sign-in has ended (${short(err)})`);
          delete e.tokens;
          if (store[id] === e) save();
          const s = ext.servers().find((x) => x.oauth?.id === id);
          if (s) setStatus(s, { state: 'signin' });
          return null;
        }).finally(() => refreshing.delete(id)));
    }
    return refreshing.get(id);
  }

  // A run's MCP traffic for a signed-in connector. Never answers 401: a CLI would start a sign-in of its own against us.
  async function relay(req, res, id) {
    const fail = (code, message) => { if (!res.headersSent) res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32000, message } })); };
    const s = ext.servers().find((x) => x.oauth?.id === id);
    if (!s || !sameKey(`Bearer ${s.oauth.key}`, req.headers.authorization || '')) return fail(403, 'Not allowed');
    if (s.enabled === false) return fail(403, `${s.name} is switched off in agent-orch`);
    if (!['GET', 'POST', 'DELETE'].includes(req.method)) return fail(405, 'Method not allowed');
    const chunks = [];
    let size = 0;
    for await (const c of req) { if ((size += c.length) > MAX_BODY) return fail(413, 'Request too large'); chunks.push(c); }
    const ac = new AbortController();
    res.on('close', () => ac.abort());
    const send = (token) => {
      const headers = withToken(s.headers, token);
      for (const h of PASS_UP) if (req.headers[h]) headers[h] = req.headers[h];
      return fetchImpl(s.url, { method: req.method, headers, body: req.method === 'POST' ? Buffer.concat(chunks) : undefined, signal: ac.signal });
    };
    const signInAgain = `${s.name} needs a new sign-in: the owner can do it in agent-orch under Skills & connectors`;
    try {
      let token = await accessToken(id);
      if (!token) return fail(502, signInAgain);
      let up = await send(token);
      if (up.status === 401) {
        await up.body?.cancel().catch(() => {});
        token = store[id]?.tokens?.access_token !== token ? await accessToken(id) : await accessToken(id, true); // another call may have refreshed it already
        up = token ? await send(token) : null;
        if (!up || up.status === 401) { await up?.body?.cancel().catch(() => {}); setStatus(s, { state: 'signin' }); return fail(502, signInAgain); }
      }
      const headers = { 'X-Accel-Buffering': 'no' };
      for (const h of PASS_DOWN) if (up.headers.get(h)) headers[h] = up.headers.get(h);
      res.writeHead(up.status, headers);
      if (!up.body) return res.end();
      res.flushHeaders();
      const body = Readable.fromWeb(up.body);
      body.on('error', () => res.destroy());
      body.pipe(res);
    } catch (e) { if (!ac.signal.aborted) fail(502, `Couldn't reach ${s.name}: ${short(e.cause || e)}`); }
  }

  // Before session auth: the relay's key and the callback's state are their own credentials. True when it took the request.
  function handle(req, res, url) {
    if (url.pathname === CALLBACK_PATH && req.method === 'GET') { callback(res, url.searchParams).catch((e) => { log(short(e)); if (!res.headersSent) page(res, 'Not connected', 'Something went wrong. Try again from agent-orch.', false); }); return true; }
    const m = /^\/connector\/([0-9a-f]{24})$/.exec(url.pathname);
    if (m) { relay(req, res, m[1]).catch((e) => { log(short(e)); res.destroy(); }); return true; }
    return false;
  }

  function signOut(name) {
    if (!ext.server(name)) throw new Error('No such connector');
    status.delete(name);
    ext.setMcpAuth(name, null);
  }

  // The Claude account's connectors: read when the sheet asks, at most every 10 minutes (each read starts the CLI).
  let account = { at: 0, list: [], error: '' }, reading = null;
  async function accountConnectors(force = false) {
    if (!force && Date.now() - account.at < ACCOUNT_MS) return account;
    reading ||= Promise.resolve().then(listAccount).then((out) => { account = { at: Date.now(), list: parseAccountList(out), error: '' }; },
      (e) => { account = { ...account, at: 0, error: short(e) }; }).finally(() => { reading = null; });
    await reading;
    return account;
  }

  return { connect, check, signOut, handle, info, prune, accountConnectors };
}
