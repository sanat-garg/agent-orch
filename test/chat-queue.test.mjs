// Messages sent while a reply is running (server.mjs chatQueue, public/app.js renderQueued): they wait above the composer
// with Send now, Edit and Remove and enter the chat when the agent reads them. Claude reads them after the running step;
// Codex gets them as its next turn. Send now interrupts for one message, Stop gives them all back, nothing is lost.
// Boots server.mjs with a temp HOME whose claude and codex are stubs.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { macChromiumEnv } from './helpers/mac-chromium.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..'), FIX = path.join(ROOT, 'test', 'fixtures');
const PASSWORD = 'chat-queue-password';
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-queue-')), dataDir = path.join(home, 'data'), gate = path.join(home, 'gate');
let child, base, cookie, browser, skip = false;
try { browser = await chromium.launch({ env: { ...process.env, ...macChromiumEnv() } }); } catch (e) { skip = `cached Chromium unavailable: ${e.message.split('\n')[0]}`; }

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  s.on('error', reject);
});
const until = async (what, f, ms = 20000) => {
  for (const end = Date.now() + ms; ;) {
    const v = await f();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
};
const CHATS = { claude: {}, stop: {}, codex: { agent: 'codex' }, ui: {}, model: {}, dead: {}, plan: { mode: 'orchestrator' } };

before(async () => {
  for (const d of ['.local/bin', 'bin', 'data']) fs.mkdirSync(path.join(home, d), { recursive: true });
  fs.symlinkSync(path.join(FIX, 'claude-queue-stub.mjs'), path.join(home, '.local/bin/claude'));
  // A codex turn hangs when its prompt says slow.
  fs.writeFileSync(path.join(home, 'bin/codex'), `#!/bin/sh\nfor a; do last=$a; done\ncase "$last" in *slow*) export CODEX_STUB=hang;; esac\nexec "${process.execPath}" "${path.join(FIX, 'codex-stub.mjs')}" "$@"\n`, { mode: 0o755 });
  const salt = crypto.randomBytes(16).toString('hex');
  fs.writeFileSync(path.join(dataDir, 'auth.json'), JSON.stringify({ salt, hash: crypto.scryptSync(PASSWORD, salt, 64).toString('hex') }));
  fs.writeFileSync(path.join(dataDir, 'convos.json'), JSON.stringify(Object.entries(CHATS).map(([id, x], i) => {
    const cwd = path.join(home, 'p', id);
    fs.mkdirSync(cwd, { recursive: true });
    return { id, title: id, renamed: true, cwd, mode: 'bypassPermissions', model: '', createdAt: i + 1, updatedAt: i + 1, fullAccess: true, ...x };
  })));
  // Left by a restart.
  fs.writeFileSync(path.join(dataDir, 'chat-queue.json'), JSON.stringify({ model: [{ id: 'held-1', text: 'from before the restart', files: [] }] }));
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, ['server.mjs'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, HOME: home, PATH: `${path.join(home, 'bin')}:${process.env.PATH}`, PORT: String(port), CW_DATA_DIR: dataDir, CW_NO_ORCHESTRATOR: '1', STUB_GATE: gate } });
  let out = '';
  for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { out += d; });
  await until('server boot', () => { if (child.exitCode != null) throw new Error(`server exited:\n${out}`); return out.includes(`127.0.0.1:${port}`); }, 90000);
  const r = await fetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: PASSWORD }) });
  cookie = r.headers.get('set-cookie').split(';')[0];
  await r.arrayBuffer();
});
after(async () => {
  await browser?.close();
  child?.kill('SIGKILL');
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
});

// A client on one chat: its events, the queue as last sent, and whether it's busy.
async function client(cid) {
  const { WebSocket } = await import('ws');
  const ws = new WebSocket(base.replace('http', 'ws') + '/ws', { headers: { cookie, origin: base } });
  const c = { ev: [], queued: [], busy: false, back: [], close: () => ws.close(), send: (m) => ws.send(JSON.stringify({ cid, ...m })) };
  let opened = false;
  ws.on('message', (d) => {
    const m = JSON.parse(d);
    if (m.cid !== cid) return;
    if (m.t === 'history') { opened = true; c.queued = m.queued; c.busy = m.busy; }
    else if (m.t === 'queued') c.queued = m.items;
    else if (m.t === 'busy') c.busy = m.busy;
    else if (m.t === 'unqueued') c.back.push(m);
    else c.ev.push(m);
  });
  await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
  c.send({ t: 'open' });
  await until('history', () => opened);
  c.said = (t) => c.ev.filter((e) => e.t === t).map((e) => e.text);
  c.waiting = () => c.queued.map((x) => x.text);
  c.working = () => until('a running step', () => c.ev.some((e) => e.t === 'tool_use') && c.busy);
  c.idle = () => until(`idle (${JSON.stringify(c.ev.slice(-4))})`, () => !c.busy && !c.queued.length);
  return c;
}

test('Claude: a message sent mid-reply waits, can be edited or removed, and is read after the running step', async () => {
  const c = await client('claude');
  c.send({ t: 'send', text: 'slow job' });
  await c.working();
  for (const text of ['also do b', 'typo', 'never mind']) c.send({ t: 'send', text });
  await until('three waiting', () => c.queued.length === 3);
  assert.deepEqual(c.said('user'), ['slow job'], 'not in the chat until Claude reads it');
  c.send({ t: 'queue_edit', id: c.queued[1].id });
  await until('edit', () => c.back.length === 1);
  assert.deepEqual([c.back[0].edit, c.back[0].items.map((x) => x.text)], [true, ['typo']]);
  c.send({ t: 'queue_remove', id: c.queued.find((x) => x.text === 'never mind').id });
  await until('remove', () => c.queued.length === 1);
  fs.writeFileSync(gate, '');
  await c.idle();
  assert.deepEqual(c.said('user'), ['slow job', 'also do b']);
  assert.deepEqual(c.said('text'), ['read: slow job', 'read: also do b']);
  assert.equal(c.ev.filter((e) => e.t === 'result').length, 1, 'the same turn went on');
  // A command the CLI never confirms doesn't leave the chat busy for good.
  c.send({ t: 'send', text: 'slow end' });
  await until('working', () => c.said('text').includes('read: slow end'));
  c.send({ t: 'send', text: '/silent' });
  await until('waiting', () => c.queued.length === 1);
  fs.writeFileSync(gate, '');
  await c.idle();
  assert.equal(c.said('user').at(-1), '/silent');
  c.close();
});

test('Claude: Send now interrupts and goes first, the rest follow; Cmd+Enter does it in one go', async () => {
  const c = await client('claude');
  c.send({ t: 'send', text: 'slow two' });
  await c.working();
  c.send({ t: 'send', text: 'later' });
  c.send({ t: 'send', text: 'urgent' });
  await until('both waiting', () => c.queued.length === 2);
  c.send({ t: 'queue_now', id: c.queued[1].id });
  await c.idle();
  assert.deepEqual(c.said('user'), ['slow two', 'urgent', 'later']);
  assert.deepEqual(c.said('text'), ['read: slow two', 'read: urgent', 'read: later']);
  assert.deepEqual([...c.said('error'), ...c.said('notice')], [], 'no error or notice for the owner\'s own interrupt');
  assert.equal(c.ev.find((e) => e.t === 'result').text, '');
  c.ev = [];
  c.send({ t: 'send', text: 'slow three' });
  await c.working();
  c.send({ t: 'send', text: 'right away', now: true });
  await until('read', () => c.said('text').includes('read: right away'));
  await c.idle();
  c.close();
});

test('Claude: Stop gives the waiting messages back in order and sends none of them', async () => {
  const c = await client('stop');
  c.send({ t: 'send', text: 'slow job' });
  await c.working();
  c.send({ t: 'send', text: 'one' });
  c.send({ t: 'send', text: 'two' });
  await until('both waiting', () => c.queued.length === 2);
  c.send({ t: 'interrupt' });
  await c.idle();
  assert.deepEqual([c.said('error'), c.said('notice')], [[], ['Interrupted']]);
  await until('given back', () => c.back.length);
  assert.deepEqual(c.back[0].items.map((x) => x.text), ['one', 'two']);
  assert.deepEqual(c.said('user'), ['slow job']);
  c.send({ t: 'send', text: 'fresh start' });
  await until('works after a stop', () => c.said('text').includes('read: fresh start'));
  await c.idle();
  c.close();
});

test('Codex: waiting messages are the next turn; Send now cuts the reply short; Stop gives them back', async () => {
  const c = await client('codex');
  c.send({ t: 'send', text: 'slow job' });
  await c.working();
  c.send({ t: 'send', text: 'later' });
  c.send({ t: 'send', text: 'urgent' });
  await until('both waiting', () => c.queued.length === 2);
  assert.deepEqual(c.said('user'), ['slow job']);
  c.send({ t: 'queue_now', id: c.queued[1].id });
  await c.idle();
  assert.deepEqual(c.said('user'), ['slow job', 'urgent', 'later']);
  assert.deepEqual([...c.said('error'), ...c.said('notice')], []);
  c.ev = [];
  c.send({ t: 'send', text: 'slow again' });
  await c.working();
  c.send({ t: 'send', text: 'kept' });
  await until('waiting', () => c.queued.length === 1);
  c.send({ t: 'interrupt' });
  await c.idle();
  assert.deepEqual(c.back.at(-1).items.map((x) => x.text), ['kept']);
  assert.deepEqual(c.said('user'), ['slow again']);
  c.close();
});

test('Orchestrator: waiting messages are the planner\'s next turn, the one sent now first', async () => {
  const c = await client('plan');
  c.send({ t: 'send', text: 'slow job' });
  await until('planning', () => c.busy && c.said('user').length === 1);
  c.send({ t: 'send', text: 'later' });
  c.send({ t: 'send', text: 'urgent' });
  await until('both waiting', () => c.queued.length === 2);
  await new Promise((r) => setTimeout(r, 1500)); // the planner's CLI is up
  c.send({ t: 'queue_now', id: c.queued[1].id });
  await c.idle();
  assert.deepEqual(c.said('user'), ['slow job', 'urgent', 'later']);
  c.close();
});

test('a session that dies mid-reply keeps what was waiting, and it goes with the next message', async () => {
  const c = await client('dead');
  c.send({ t: 'send', text: 'slow die' });
  await c.working();
  c.send({ t: 'send', text: 'survivor' });
  await until('the session ended', () => c.said('error').length && !c.busy);
  assert.deepEqual(c.waiting(), ['survivor']);
  c.send({ t: 'queue_now', id: c.queued[0].id });
  await until('answered', () => c.said('text').includes('read: survivor'));
  await c.idle();
  c.close();
});

test('left by a restart: shown as waiting, sent before the next message; switching agent mid-reply keeps the queue', async () => {
  const c = await client('model');
  assert.deepEqual(c.waiting(), ['from before the restart']);
  c.send({ t: 'send', text: 'slow job' });
  await c.working();
  await until('order', () => c.said('user').length === 2 || c.waiting().includes('slow job') || c.said('text').length > 1);
  assert.equal(c.said('user')[0], 'from before the restart');
  c.send({ t: 'send', text: 'for codex' });
  await until('waiting', () => c.waiting().includes('for codex'));
  c.send({ t: 'set_model', agent: 'codex', model: '' });
  await until('sent on', () => c.said('user').includes('for codex'));
  await until('codex answered', () => c.said('text').some((x) => /added the tests/.test(x)));
  await c.idle();
  c.close();
});

test('the page: waiting messages sit above the composer; Edit refills it, Send now sends', { skip }, async () => {
  const [name, value] = cookie.split('=');
  for (const [viewport, touch] of [[{ width: 390, height: 844 }, true], [{ width: 1280, height: 800 }, false]]) {
    const ctx = await browser.newContext({ viewport, isMobile: touch, hasTouch: touch });
    await ctx.addCookies([{ name, value, url: base }]);
    const pg = await ctx.newPage(), errors = [];
    pg.on('pageerror', (e) => { if (!/renderMetrics/.test(e.stack)) errors.push(e.message); });
    await pg.goto(`${base}/#ui`);
    await pg.locator('#app:not([inert]) #input').waitFor();
    await pg.waitForFunction(() => state.ws?.readyState === 1);
    const say = async (t) => { await pg.fill('#input', t); await pg.click('#send'); };
    assert.equal(await pg.locator('#queuedMsgs').isVisible(), false);
    await say('slow page job');
    await pg.locator('details.tool.running, .tool-stack.running').last().waitFor();
    await say('Also add a dark mode toggle to the settings page, and make it remember the choice between visits');
    await say('second');
    await pg.locator('.q-item').nth(1).waitFor();
    assert.match(await pg.locator('.q-note').textContent(), /current step/);
    assert.equal(await pg.locator('.msg.user', { hasText: 'second' }).count(), 0);
    const g = await pg.evaluate(() => {
      const r = (s) => document.querySelector(s).getBoundingClientRect();
      return { above: r('#queuedMsgs').bottom <= r('#composer').top + 1, wide: document.documentElement.scrollWidth <= innerWidth,
        h: [...document.querySelectorAll('.q-item button')].map((b) => Math.min(b.offsetHeight, b.offsetWidth)) };
    });
    assert.ok(g.above && g.wide, JSON.stringify(g));
    if (touch) assert.ok(g.h.every((h) => h >= 44), `44pt targets: ${g.h}`);
    if (process.env.QUEUE_SHOTS) await pg.screenshot({ path: path.join(process.env.QUEUE_SHOTS, `queued-${viewport.width}.png`) });
    await pg.reload(); // a reload still shows them
    await pg.locator('.q-item').nth(1).waitFor();
    if (touch) await pg.locator('.q-item').nth(1).getByRole('button', { name: 'Edit queued message' }).click();
    else { await pg.focus('#input'); await pg.keyboard.press('ArrowUp'); }
    await pg.waitForFunction(() => document.querySelector('#input').value === 'second');
    assert.equal(await pg.locator('.q-item').count(), 1);
    await pg.fill('#input', '');
    await pg.getByRole('button', { name: 'Send now' }).click();
    await pg.locator('.msg.text', { hasText: 'read: Also add a dark mode' }).last().waitFor();
    await pg.locator('#queuedMsgs').waitFor({ state: 'hidden' });
    await pg.waitForFunction(() => !state.busy);
    assert.deepEqual(errors, []);
    await ctx.close();
  }
});
