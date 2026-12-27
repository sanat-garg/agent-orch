// connectors.mjs through a real server.mjs (temporary HOME, data dir and port; no orchestrator) against a stub provider: an
// MCP server that wants OAuth with dynamic registration, PKCE, 1-second tokens and rotating refresh tokens. Signing in,
// the relay runs use, token renewal, the config handed to runs and workers, sign-out, and a provider without registration.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseAccountList } from '../connectors.mjs';
import { createExtensions } from '../extensions.mjs';
import { probeMcp } from '../mcp-probe.mjs';
import { chromium } from 'playwright-core';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PASSWORD = 'connectors-password';
let child, base, root, home, dataDir, cookie, stub, stubUrl;
const S = { access: null, refresh: null, codes: new Map(), refreshes: 0, reused: 0, registered: [], authHeaders: [], dcr: true, ttl: 1 };

function startStub() {
  const rand = () => crypto.randomBytes(9).toString('hex');
  return http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const u = new URL(req.url, stubUrl), send = (code, j, h = {}) => { res.writeHead(code, { 'content-type': 'application/json', ...h }); res.end(j == null ? '' : JSON.stringify(j)); };
    if (u.pathname === '/.well-known/oauth-protected-resource/mcp') return send(200, { resource: `${stubUrl}/mcp`, authorization_servers: [stubUrl] });
    if (u.pathname === '/.well-known/oauth-authorization-server') return send(200, { issuer: stubUrl, authorization_endpoint: `${stubUrl}/authorize`, token_endpoint: `${stubUrl}/token`,
      response_types_supported: ['code'], code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none', 'client_secret_post'], ...(S.dcr && { registration_endpoint: `${stubUrl}/register` }) });
    if (u.pathname === '/authorize') { // the provider's page: approves at once
      const code = rand();
      S.codes.set(code, { challenge: u.searchParams.get('code_challenge') });
      return send(302, null, { location: `${u.searchParams.get('redirect_uri')}?code=${code}&state=${u.searchParams.get('state')}` });
    }
    if (u.pathname === '/register') { const m = JSON.parse(body); S.registered.push(m); return send(201, { ...m, client_id: 'dyn-client' }); }
    if (u.pathname === '/token') {
      const q = new URLSearchParams(body);
      if (q.get('grant_type') === 'authorization_code') {
        const c = S.codes.get(q.get('code'));
        S.codes.delete(q.get('code'));
        if (!c || crypto.createHash('sha256').update(q.get('code_verifier')).digest('base64url') !== c.challenge) return send(400, { error: 'invalid_grant' });
      } else {
        await new Promise((r) => setTimeout(r, 50));
        if (q.get('refresh_token') !== S.refresh) { S.reused++; return send(400, { error: 'invalid_grant' }); }
        S.refreshes++;
      }
      Object.assign(S, { access: rand(), refresh: rand(), client: { id: q.get('client_id'), secret: q.get('client_secret') } });
      return send(200, { access_token: S.access, refresh_token: S.refresh, token_type: 'Bearer', expires_in: S.ttl });
    }
    if (u.pathname === '/mcp') {
      S.authHeaders.push(req.headers.authorization || '');
      if (req.headers.authorization !== `Bearer ${S.access}`) return send(401, { error: 'invalid_token' }, { 'www-authenticate': `Bearer resource_metadata="${stubUrl}/.well-known/oauth-protected-resource/mcp", scope="read write"` });
      if (req.method !== 'POST') return send(200, {});
      const m = JSON.parse(body), result = m.method === 'initialize' ? { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'stub', version: '1' } }
        : { tools: [{ name: 'search', description: 'x' }, { name: 'create_page', description: 'y' }] };
      if (m.id == null) return send(202, null);
      res.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': 'sess-1' }); // streamed, as most real ones do
      return res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: m.id, result })}\n\n`);
    }
    send(404, {});
  });
}
const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${s.address().port}`)));

before(async () => {
  stub = startStub();
  stubUrl = await listen(stub);
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-connectors-'));
  home = path.join(root, 'home');
  dataDir = path.join(root, 'data');
  for (const d of [home, dataDir]) fs.mkdirSync(d);
  const salt = crypto.randomBytes(16).toString('hex');
  fs.writeFileSync(path.join(dataDir, 'auth.json'), JSON.stringify({ salt, hash: crypto.scryptSync(PASSWORD, salt, 64).toString('hex') }));
  const port = await new Promise((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, ['server.mjs'], { cwd: ROOT, env: { ...process.env, HOME: home, PORT: String(port), CW_DATA_DIR: dataDir, CW_NO_ORCHESTRATOR: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`server did not start:\n${out}`)), 90000);
    const onData = (d) => { out += d; if (out.includes(`127.0.0.1:${port}`)) { clearTimeout(timer); resolve(); } };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('exit', (code) => { clearTimeout(timer); reject(new Error(`server exited (${code}):\n${out}`)); });
  });
  const r = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: PASSWORD }) });
  cookie = r.headers.get('set-cookie').split(';')[0];
});
after(() => { child?.kill('SIGKILL'); stub?.closeAllConnections(); stub?.close(); if (root) fs.rmSync(root, { recursive: true, force: true }); });

const call = async (method, p, body) => {
  const r = await fetch(base + p, { method, headers: { cookie, ...(body && { 'content-type': 'application/json' }) }, body: body && JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};
const row = async (name = 'notes') => (await call('GET', '/api/ext/mcp')).body.mcp.find((s) => s.name === name);
const runConfig = () => createExtensions({ dataDir, home, relayBase: base }).mcpFor('claude').notes;
// The owner approves at the provider, which sends the browser back with a code.
async function approve(authorize) {
  const a = new URL(authorize), code = crypto.randomBytes(6).toString('hex');
  S.codes.set(code, { challenge: a.searchParams.get('code_challenge') });
  return fetch(`${a.searchParams.get('redirect_uri')}?code=${code}&state=${a.searchParams.get('state')}`); // no session cookie: another browser
}

test('sign in: discovery, registration, PKCE; the callback needs no session, works once, and no token leaves the server', async () => {
  await call('POST', '/api/ext/mcp', { name: 'notes', type: 'http', url: `${stubUrl}/mcp`, agents: ['claude', 'codex'] });
  const r = await call('POST', '/api/ext/connect/notes', {});
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const a = new URL(r.body.authorize);
  assert.equal(a.origin + a.pathname, `${stubUrl}/authorize`);
  assert.equal(a.searchParams.get('client_id'), 'dyn-client');
  assert.equal(a.searchParams.get('scope'), 'read write');
  assert.equal(a.searchParams.get('redirect_uri'), `${base}/oauth/connector`);
  assert.equal((await row()).status.state, 'signin');

  const bad = await fetch(`${base}/oauth/connector?code=x&state=${encodeURIComponent('<script>')}`);
  assert.equal(bad.status, 400);
  assert.match(await bad.text(), /expired/);
  const ok = await approve(r.body.authorize);
  const html = await ok.text();
  assert.equal(ok.status, 200, html);
  assert.match(html, /notes is connected/);
  assert.equal((await approve(r.body.authorize)).status, 400, 'the state works once');

  const s = await row();
  assert.deepEqual([s.signedIn, s.status.state, s.status.tools, s.oauth], [true, 'ok', 2, undefined]);
  assert.ok(!JSON.stringify((await call('GET', '/api/ext')).body).includes(S.access));
  assert.equal(fs.statSync(path.join(dataDir, 'extensions/connectors.json')).mode & 0o777, 0o600);
});

test('runs go through the relay: tokens are renewed once for parallel calls, and a refused token is retried', async () => {
  const cfg = runConfig();
  assert.match(cfg.url, new RegExp(`^${base}/connector/[0-9a-f]{24}$`));
  assert.ok(!JSON.stringify(cfg).includes(S.access));
  const before = S.refreshes;
  await new Promise((r) => setTimeout(r, 1100)); // the token has run out
  S.ttl = 3600;
  const many = await Promise.all(Array.from({ length: 6 }, () => probeMcp({ name: 'notes', type: 'http', ...cfg })));
  assert.deepEqual(many.map((p) => p.ok && p.tools.length), Array(6).fill(2), JSON.stringify(many[0]));
  assert.equal(S.refreshes, before + 1, 'one renewal for all of them');
  assert.equal(S.reused, 0, 'a rotated refresh token is never sent twice');
  S.access = 'revoked-early'; // the provider dropped the token before its time
  assert.equal((await probeMcp({ name: 'notes', type: 'http', ...cfg })).ok, true);

  const wrong = await fetch(cfg.url, { method: 'POST', headers: { authorization: 'Bearer nope' }, body: '{}' });
  assert.equal(wrong.status, 403);
  assert.equal((await fetch(cfg.url.replace(/.$/, (c) => (c === '0' ? '1' : '0')), { method: 'POST', headers: cfg.headers, body: '{}' })).status, 403);
  // Workers get the relay on the origin the owner signed in from; Codex gets the same as TOML.
  const ext = createExtensions({ dataDir, home, relayBase: 'http://127.0.0.1:1' });
  const w = ext.syncInfo().mcp.find((x) => x.name === 'notes');
  assert.deepEqual([w.url, w.oauth], [cfg.url, undefined]);
  assert.match(ext.mcpFor('codex'), /url = "http:\/\/127\.0\.0\.1:1\/connector\//);
});

test('a dead sign-in says so (never a 401, which would start one in the CLI); signing in again and out', async () => {
  const cfg = runConfig();
  S.refresh = S.access = 'gone';
  const r = await fetch(cfg.url, { method: 'POST', headers: { ...cfg.headers, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(r.status, 502);
  assert.match((await r.json()).error.message, /notes needs a new sign-in/);
  assert.deepEqual([(await row()).signedIn, (await row()).status.state], [false, 'signin']);

  const again = await call('POST', '/api/ext/connect/notes', {});
  assert.equal((await approve(again.body.authorize)).status, 200);
  assert.equal((await row()).status.state, 'ok');
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(path.join(dataDir, 'extensions/connectors.json')))).length, 1, 'the old sign-in is gone');
  // Editing keeps the sign-in; another URL drops it.
  await call('POST', '/api/ext/mcp', { prev: 'notes', name: 'notes', type: 'http', url: `${stubUrl}/mcp`, agents: ['claude'] });
  assert.equal((await row()).signedIn, true);
  assert.equal((await call('DELETE', '/api/ext/connect/notes')).status, 200);
  assert.equal((await row()).signedIn, false);
  assert.equal(fs.readFileSync(path.join(dataDir, 'extensions/connectors.json'), 'utf8'), '{}');
  assert.equal(runConfig().url, `${stubUrl}/mcp`);
});

test("a provider that doesn't register apps asks for a client id, then uses it", async () => {
  S.dcr = false;
  await call('POST', '/api/ext/mcp', { name: 'mail', type: 'http', url: `${stubUrl}/mcp` });
  const r = await call('POST', '/api/ext/connect/mail', {});
  assert.deepEqual([r.status, r.body.needsClient, r.body.redirect], [400, true, `${base}/oauth/connector`]);
  const c = await call('POST', '/api/ext/connect/mail', { clientId: 'my-app', clientSecret: 'shh' });
  assert.equal(new URL(c.body.authorize).searchParams.get('client_id'), 'my-app');
  assert.equal((await approve(c.body.authorize)).status, 200);
  assert.deepEqual(S.client, { id: 'my-app', secret: 'shh' });
  assert.ok(!JSON.stringify((await call('GET', '/api/ext')).body).includes('shh'));
});

test('needs the admin: connecting without a session is refused', async () => {
  const r = await fetch(`${base}/api/ext/connect/mail`, { method: 'POST' });
  assert.equal(r.status, 401);
});

test('parseAccountList: only the Claude account\'s connectors, names with colons and commas kept', () => {
  assert.deepEqual(parseAccountList(`Checking MCP server health…\n\nclaude.ai Claude Docs: https://api.example.com/v1/pages/mcp - ✔ Connected
claude.ai Ads: Google, Meta & more: https://mcp.example.com/mcp - ! Needs authentication\nclaude.ai Old: https://x.example.com/mcp - ✘ Failed to connect\nplaywright: npx -y x - ✔ Connected`),
  [{ name: 'Claude Docs', url: 'https://api.example.com/v1/pages/mcp', state: 'ok' }, { name: 'Ads: Google, Meta & more', url: 'https://mcp.example.com/mcp', state: 'signin' }, { name: 'Old', url: 'https://x.example.com/mcp', state: 'error' }]);
});

// ---- in a real browser (skipped when Playwright's Chromium can't launch)
let browser = null, noBrowser = false;
try { browser = await chromium.launch(); } catch (e) { noBrowser = `cached Chromium unavailable: ${e.message.split('\n')[0]}`; }
after(async () => { await browser?.close(); });
const shot = (p, name) => process.env.CONN_SHOTS && p.screenshot({ path: path.join(process.env.CONN_SHOTS, `connectors-${name}.png`) });

for (const [label, viewport, phone] of [['desktop', { width: 1280, height: 860 }, false], ['phone', { width: 390, height: 844 }, true]]) {
  test(`${label}: open the sheet from the composer, add Notion with one sign-in, see it and the Claude account's, use a skill`, { skip: noBrowser, timeout: 60000 }, async () => {
    Object.assign(S, { dcr: true, ttl: 3600 });
    for (const c of (await call('GET', '/api/ext/mcp')).body.mcp) await call('DELETE', `/api/ext/mcp/${c.name}`);
    await call('POST', '/api/ext/skills', { name: `report-${label}`, description: 'Use when writing a report.', body: '# Report', agents: ['claude'] });
    const ctx = await browser.newContext({ viewport, isMobile: phone, hasTouch: phone, deviceScaleFactor: phone ? 2 : 1 });
    const [name, value] = cookie.split('=');
    await ctx.addCookies([{ name, value, url: base }]);
    const p = await ctx.newPage(), errors = [];
    p.on('pageerror', (e) => errors.push(e.message));
    await p.route('**/api/ext/account*', (r) => r.fulfill({ json: { error: '', list: [{ name: 'Gmail', url: 'https://gmail.example.com/mcp', state: 'ok' }, { name: 'Ads: Google, Meta, Merchant Center and a very long name indeed', url: 'https://ads.example.com/mcp', state: 'signin' }] } }));
    try {
      await p.goto(`${base}/`);
      await p.waitForFunction(() => !document.getElementById('app').inert, null, { timeout: 15000 }).catch(() => p.click('#splashSkip'));
      await p.evaluate((u) => { EX_CONNECTORS.find((c) => c[0] === 'Notion')[2] = u; }, `${stubUrl}/mcp`); // Notion is the stub here
      await p.fill('#input', 'the March numbers');
      if (phone) { await p.click('#plusBtn'); await shot(p, `plus-${label}`); await p.click('#plusSheet [data-plus="tools"]'); }
      else { await shot(p, `composer-${label}`); await p.click('#toolsBtn'); }
      await p.locator('#extModal:not([hidden])').waitFor();
      await p.click('#extTab-mcp');
      await p.locator('.ext-account .ext-item').first().waitFor();
      assert.equal(await p.locator('.ext-account .ext-item').count(), 2);
      await p.click('#extBody .ext-acts .btn.primary');
      await p.locator('.ext-choice').first().waitFor();
      await shot(p, `add-${label}`);
      const [popup] = await Promise.all([ctx.waitForEvent('page'), p.locator('.ext-choice', { hasText: 'Notion' }).click()]);
      const closed = popup.waitForEvent('close');
      await popup.getByRole('heading', { name: 'Notion is connected' }).waitFor();
      await shot(popup, `callback-${label}`);
      await closed; // the sign-in tab closes by itself
      await p.locator('.ext-item', { hasText: 'Connected · 2 tools' }).waitFor();
      await shot(p, `list-${label}`);
      for (const b of await p.locator('#extTabs button').all()) assert.ok(await b.evaluate((x) => x.scrollWidth <= x.clientWidth), `${await b.textContent()} fits its tab`);
      assert.equal(await p.evaluate(() => { const b = document.getElementById('extBody'); return b.scrollWidth - b.clientWidth; }), 0, 'no sideways scroll');
      await p.click('#extBody .ext-open[data-key="Notion"]');
      await p.locator('.ext-signin').waitFor();
      assert.match(await p.textContent('.ext-signin'), /Connected, with 2 tools/);
      await shot(p, `edit-${label}`);
      // The provider ends the sign-in: the row offers it again.
      await p.getByRole('button', { name: 'Sign out' }).click();
      await p.evaluate(() => api('/api/ext/connect/Notion', 'POST', {}));
      await p.getByRole('button', { name: 'Sign in to Notion' }).waitFor();
      if (phone) for (const b of await p.locator('#extBody button:visible').all()) { const x = await b.boundingBox(); assert.ok(x.height >= 36, await b.textContent()); }
      await shot(p, `signin-${label}`);

      await p.click('#extTab-skills');
      await p.getByRole('button', { name: `Use report-${label} in this chat` }).click();
      assert.equal(await p.locator('#extModal').isHidden(), true);
      assert.equal(await p.inputValue('#input'), `Use the report-${label} skill: the March numbers`);
      assert.deepEqual(errors, []);
    } finally { await ctx.close(); }
  });
}
