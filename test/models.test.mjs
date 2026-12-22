// Model discovery: each CLI's real list (stub binaries / a fake SDK query), the <DATA>/models.json cache and refresh.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENTS, claudeModels, clearLoginCache, codexModels, discoverModels, modelCatalog, setModelCatalog } from '../agents.mjs';
import { createModelStore, MODELS_TTL, binStamp } from '../models.mjs';

const fixture = (f) => fileURLToPath(new URL(`./fixtures/${f}`, import.meta.url));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ao-models-'));

// supportedModels() rows as the SDK returns them (recorded 2026-09-25, trimmed).
const SDK_ROWS = [
  { value: 'default', resolvedModel: 'claude-opus-5-5', displayName: 'Default (recommended)', description: 'Opus 5.5 · Best for everyday, complex tasks' },
  { value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Opus 5.5', description: 'Most capable for ambitious work' },
  { value: 'sonnet', resolvedModel: 'claude-sonnet-5', displayName: 'Sonnet 5', description: 'Most efficient for everyday tasks' },
  { value: 'claude-fable-5-1', resolvedModel: 'claude-fable-5-1', displayName: 'Fable 5.1', description: 'For your toughest challenges' },
];

test('claude: supportedModels() rows become models; the default row marks its alias', async () => {
  let seen = null, aborted = false;
  const query = (args) => {
    seen = args;
    args.options.abortController.signal.addEventListener('abort', () => { aborted = true; });
    return { supportedModels: async () => SDK_ROWS };
  };
  const models = await AGENTS.claude.listModels({ query, bin: '/x/claude', env: { PATH: '/bin', ANTHROPIC_API_KEY: 'k' } });
  assert.deepEqual(models, [
    { id: 'opus', label: 'Opus 5.5', description: 'Most capable for ambitious work', resolved: 'claude-opus-5-5', default: true },
    { id: 'sonnet', label: 'Sonnet 5', description: 'Most efficient for everyday tasks', resolved: 'claude-sonnet-5' },
    { id: 'claude-fable-5-1', label: 'Fable 5.1', description: 'For your toughest challenges' },
  ]);
  assert.equal(seen.options.pathToClaudeCodeExecutable, '/x/claude');
  assert.equal(seen.options.env.ANTHROPIC_API_KEY, undefined, 'API key stripped');
  assert.ok(aborted, 'the probe query is closed');
  assert.deepEqual(claudeModels(null), []);
});

test('claude: a supportedModels() that never answers times out', async () => {
  const query = () => ({ supportedModels: () => new Promise(() => {}) });
  await assert.rejects(AGENTS.claude.listModels({ query, timeoutMs: 50 }), /took over/);
});

test('codex: `codex debug models` (stub) → listed models in priority order, hidden ones skipped', async () => {
  const models = await AGENTS.codex.listModels({ bin: fixture('codex-stub.mjs') });
  assert.deepEqual(models.map((m) => m.id), ['gpt-6-astra', 'gpt-6-sol', 'gpt-5.5']);
  // efforts: the model's supported_reasoning_levels (gpt-5.5 stops at xhigh in codex-cli 0.157).
  // defaultEffort: the model's default_reasoning_level.
  assert.deepEqual(models[1], { id: 'gpt-6-sol', label: 'GPT-6-Sol', description: 'Workhorse model for coding and everyday work.',
    efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], defaultEffort: 'medium' });
  assert.deepEqual(models[2].efforts, ['low', 'medium', 'high', 'xhigh']);
  await assert.rejects(AGENTS.codex.listModels({ bin: fixture('codex-stub.mjs'), env: { ...process.env, CODEX_STUB_MODELS: 'fail' } }), /503 Service Unavailable/);
  assert.deepEqual(codexModels({}), []);
});

test('discoverModels: signed out or failing → empty list with the reason', async (t) => {
  const bin = tmp(), path0 = process.env.PATH;
  fs.symlinkSync(fixture('codex-stub.mjs'), path.join(bin, 'codex'));
  process.env.PATH = `${bin}:${path0}`;
  t.after(() => {
    process.env.PATH = path0;
    for (const k of ['CODEX_STUB_LOGIN', 'CODEX_STUB_MODELS']) delete process.env[k];
    clearLoginCache();
    fs.rmSync(bin, { recursive: true, force: true });
  });
  clearLoginCache();
  const ok = await discoverModels('codex');
  assert.equal(ok.error, null);
  assert.equal(ok.models[0].id, 'gpt-6-astra');
  process.env.CODEX_STUB_MODELS = 'fail';
  const failed = await discoverModels('codex');
  assert.deepEqual(failed.models, []);
  assert.match(failed.error, /503/);
  process.env.CODEX_STUB_LOGIN = 'out';
  clearLoginCache();
  const out = await discoverModels('codex');
  assert.deepEqual([out.models, out.error], [[], 'not signed in']);
  assert.equal((await discoverModels('nope')).error, 'unknown agent');
});

test('model store: caches to models.json with a timestamp, reloads it, and refreshes on a timer and on demand', async (t) => {
  const dir = tmp(), file = path.join(dir, 'models.json');
  t.after(() => { for (const id of ['codex', 'claude']) setModelCatalog(id, { models: [], error: 'loading', at: null }); fs.rmSync(dir, { recursive: true, force: true }); });
  let n = 0;
  const lists = { codex: [{ id: 'gpt-6-sol', label: 'GPT-6-Sol' }], claude: [] };
  const discover = async (id) => { n++; return lists[id].length ? { models: lists[id], error: null, at: 1000 + n } : { models: [], error: 'not signed in', at: 1000 + n }; };
  const changes = [];
  const store = createModelStore({ file, ids: ['codex', 'claude'], discover, intervalMs: 40, minGapMs: 0, onChange: (ids) => changes.push(ids) });
  assert.equal(modelCatalog('codex').error, 'loading');
  await store.start();
  t.after(() => store.stop());
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.ok(saved.saved > 0);
  assert.deepEqual(saved.agents.codex.models, lists.codex);
  assert.ok(saved.agents.codex.at);
  assert.deepEqual(saved.agents.claude, { models: [], error: 'not signed in', at: saved.agents.claude.at });
  assert.deepEqual(changes.slice(0, 2), [['codex'], ['claude']]); // one agent at a time
  // A sign-in refreshes just that agent.
  lists.claude = [{ id: 'opus', label: 'Opus' }];
  await store.refresh(['claude']);
  assert.deepEqual(modelCatalog('claude').models.map((m) => m.id), ['opus']);
  assert.deepEqual(changes.at(-1), ['claude']);
  // The periodic refresh keeps running.
  const before = n;
  await new Promise((r) => setTimeout(r, 150));
  assert.ok(n > before + 1, 'refreshed on the interval');
  store.stop();
  // A new process starts from the cached lists before discovering again.
  setModelCatalog('codex', { models: [], error: 'loading', at: null });
  assert.ok(createModelStore({ file, ids: ['codex'], discover }).load());
  assert.deepEqual(modelCatalog('codex').models, lists.codex);
});

test('model store: at most one discovery per agent per minimum gap; an early request runs at the gap\'s end', async (t) => {
  const dir = tmp(), file = path.join(dir, 'models.json');
  t.after(() => { setModelCatalog('codex', { models: [], error: 'loading', at: null }); fs.rmSync(dir, { recursive: true, force: true }); });
  let n = 0;
  const discover = async () => { n++; return { models: [{ id: `m${n}`, label: 'M' }], error: null, at: Date.now() }; };
  const store = createModelStore({ file, ids: ['codex'], discover, minGapMs: 300 });
  t.after(() => store.stop());
  await Promise.all([store.start(), store.refresh(), store.refresh(['codex'])]);
  assert.equal(n, 1, 'boot + concurrent requests share one discovery');
  await store.refresh(['codex']);
  await store.refresh(['codex']);
  assert.equal(n, 1, 'too soon: served from the cache');
  assert.deepEqual(modelCatalog('codex').models.map((m) => m.id), ['m1']);
  await new Promise((r) => setTimeout(r, 450));
  assert.equal(n, 2, 'the deferred request ran once, after the gap');
  // A restart within the gap of the cached lists doesn't rediscover at boot right away.
  store.stop();
  const again = createModelStore({ file, ids: ['codex'], discover, minGapMs: 60_000 });
  await again.start();
  again.stop();
  assert.equal(n, 2);
});

test('model store: a cached list younger than a day is not rediscovered at boot; an older one is', async (t) => {
  const dir = tmp(), file = path.join(dir, 'models.json');
  t.after(() => { for (const id of ['codex', 'claude']) setModelCatalog(id, { models: [], error: 'loading', at: null }); fs.rmSync(dir, { recursive: true, force: true }); });
  const now = Date.now();
  fs.writeFileSync(file, JSON.stringify({ agents: { codex: { models: [{ id: 'old', label: 'Old' }], error: null, at: now - 25 * 3600e3 },
    claude: { models: [{ id: 'opus', label: 'Opus' }], error: null, at: now - 3600e3 } } }));
  const asked = [];
  const store = createModelStore({ file, ids: ['codex', 'claude'], discover: async (id) => { asked.push(id); return { models: [{ id: 'new', label: 'New' }], error: null, at: Date.now() }; } });
  t.after(() => store.stop());
  assert.equal(MODELS_TTL, 24 * 3600e3);
  await store.start();
  assert.deepEqual(asked, ['codex']);
  assert.deepEqual(modelCatalog('claude').models.map((m) => m.id), ['opus']);
  await store.refreshStale();
  assert.deepEqual(asked, ['codex'], 'nothing is a day old now');
});

test('model store: a failed rediscovery keeps the last good list on disk too, and is retried after retryMs', async (t) => {
  const dir = tmp(), file = path.join(dir, 'models.json');
  t.after(() => { setModelCatalog('codex', { models: [], error: 'loading', at: null }); fs.rmSync(dir, { recursive: true, force: true }); });
  let fail = false, n = 0;
  const two = [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }];
  const discover = async () => { n++; return fail ? { models: [], error: 'timed out', at: Date.now() } : { models: two, error: null, at: Date.now() }; };
  const logs = [];
  const store = createModelStore({ file, ids: ['codex'], discover, intervalMs: 24 * 3600e3, retryMs: 1, minGapMs: 0, log: (m) => logs.push(m) });
  t.after(() => store.stop());
  await store.refresh(['codex']);
  const at = store.get('codex').at;
  fail = true;
  await store.refresh(['codex']);
  assert.deepEqual(store.get('codex').models, two);
  assert.equal(store.get('codex').error, 'timed out');
  assert.equal(store.get('codex').at, at);
  assert.ok(store.get('codex').failedAt > 0);
  assert.match(logs.at(-1), /codex: rediscovery failed, keeping 2 models \(timed out\)/);
  const disk = JSON.parse(fs.readFileSync(file, 'utf8')).agents.codex;
  assert.deepEqual(disk.models, two);
  assert.ok(disk.failedAt && disk.error === 'timed out');
  // A restart keeps the failure, so the retry schedule survives it.
  setModelCatalog('codex', { models: [], error: 'loading', at: null });
  assert.ok(store.load());
  assert.deepEqual(store.get('codex').models, two);
  assert.ok(store.get('codex').failedAt);
  // Stale after retryMs rather than a day; a success clears the failure.
  fail = false;
  const before = n;
  await new Promise((r) => setTimeout(r, 5));
  await store.refreshStale();
  assert.equal(n, before + 1);
  assert.equal(store.get('codex').error, null);
  assert.equal(store.get('codex').failedAt, undefined);
  await store.refreshStale();
  assert.equal(n, before + 1, 'a good list is only rediscovered after intervalMs');
});

test('model store: a first discovery that fails stores the empty list with the reason', async (t) => {
  const dir = tmp(), file = path.join(dir, 'models.json');
  t.after(() => { setModelCatalog('codex', { models: [], error: 'loading', at: null }); fs.rmSync(dir, { recursive: true, force: true }); });
  setModelCatalog('codex', { models: [], error: 'loading', at: null });
  const store = createModelStore({ file, ids: ['codex'], discover: async () => ({ models: [], error: 'not signed in', at: 5 }), minGapMs: 0 });
  await store.refresh(['codex']);
  assert.deepEqual(store.get('codex'), { models: [], error: 'not signed in', at: 5 });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).agents.codex, { models: [], error: 'not signed in', at: 5 });
});

test('model store: a changed CLI install (stamp) rediscovers that agent at once, else the daily rule holds', async (t) => {
  const dir = tmp(), file = path.join(dir, 'models.json');
  t.after(() => { setModelCatalog('claude', { models: [], error: 'loading', at: null }); fs.rmSync(dir, { recursive: true, force: true }); });
  let n = 0, ver = 'v1';
  const discover = async () => { n++; return { models: [{ id: `m-${ver}`, label: ver }], error: null, at: Date.now() }; };
  const mk = () => createModelStore({ file, ids: ['claude'], discover, minGapMs: 0, stamp: () => `/bin/claude-${ver}@1` });
  const s1 = mk();
  await s1.start(); s1.stop();
  assert.equal(n, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).stamps, { claude: '/bin/claude-v1@1' });
  await s1.refreshStale();
  assert.equal(n, 1, 'same install, list under a day old: no discovery');
  ver = 'v2';
  const s2 = mk();
  await s2.start(); s2.stop();
  assert.equal(n, 2, 'a restart after an update rediscovers');
  assert.deepEqual(modelCatalog('claude').models.map((m) => m.id), ['m-v2']);
  ver = 'v3';
  await s2.refreshStale();
  assert.equal(n, 3, 'the hourly check notices an update while running');
});

test('binStamp: resolves a bare name on PATH through symlinks; null when missing', () => {
  const dir = tmp(), real = path.join(dir, 'versions', '2.1.355');
  fs.mkdirSync(path.dirname(real), { recursive: true });
  fs.writeFileSync(real, '');
  fs.symlinkSync(real, path.join(dir, 'claude'));
  try {
    assert.match(binStamp('claude', `/nonexistent:${dir}`), new RegExp(`^${real.replace(/[.]/g, '\\.')}@\\d`));
    assert.equal(binStamp('claude', '/nonexistent'), null);
    assert.equal(binStamp(path.join(dir, 'nope')), null);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
