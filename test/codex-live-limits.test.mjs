// The Codex usage card's refresh reads live windows from the account (`codex app-server` account/rateLimits/read)
// and falls back to the newest local rollout snapshot, with its own (older) time, when that fails.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENTS, codexLiveLimits } from '../agents.mjs';

const stub = fileURLToPath(new URL('./fixtures/codex-stub.mjs', import.meta.url));
const env = (mode) => ({ ...process.env, CODEX_STUB_APPSERVER: mode });

test('codexLiveLimits maps the app-server reading to 5h/weekly windows', async () => {
  const w = await codexLiveLimits({ bin: stub, env: env('ok') });
  assert.deepEqual(w.map((x) => [x.window, x.pct]), [['5h', 12], ['weekly', 54]]);
  assert.ok(w.every((x) => x.resetsAt > Date.now() / 1000));
});

test('codexLiveLimits rejects with the CLI error when the app-server fails', async () => {
  await assert.rejects(codexLiveLimits({ bin: stub, env: env('fail') }), /failed to read account rate limits/);
});

test('codex limits: live first, the rollout snapshot (with its own time) when live fails', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-cll-'));
  try {
    const day = path.join(home, 'sessions', '2026', '12', '21');
    fs.mkdirSync(day, { recursive: true });
    const t = '2026-12-21T17:16:48.648Z';
    fs.writeFileSync(path.join(day, 'rollout-x.jsonl'), JSON.stringify({ timestamp: t, type: 'event_msg', payload: { type: 'token_count',
      rate_limits: { primary: { used_percent: 53, window_minutes: 300, resets_at: 1797887240 }, secondary: { used_percent: 36, window_minutes: 10080, resets_at: 1798322532 } } } }) + '\n');
    const live = await AGENTS.codex.limits({ codexHome: home, bin: stub, env: env('ok') });
    assert.deepEqual(live.windows.map((x) => x.pct), [12, 54]);
    assert.ok(Date.now() - live.at < 5000);
    const old = await AGENTS.codex.limits({ codexHome: home, bin: stub, env: env('fail') });
    assert.deepEqual(old.windows.map((x) => x.pct), [53, 36]);
    assert.equal(old.at, Date.parse(t));
    await assert.rejects(AGENTS.codex.limits({ codexHome: path.join(home, 'none'), bin: stub, env: env('fail') }), /failed to read/);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
