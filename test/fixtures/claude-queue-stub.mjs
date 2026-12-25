#!/usr/bin/env node
// Stand-in for the Claude CLI's stream-json session (recorded behaviour, 2.1.355), for chat-queue.test.mjs. A prompt with
// 'slow' runs one step that lasts until $STUB_GATE exists (then removed) or an interrupt; messages that arrived meanwhile
// are read after the step (replayed with their uuid), and any left start the next turn. Every read prompt is answered
// 'read: <prompt>'; '/silent' is swallowed without a replay. As in the real CLI, queued_turn_count is no help (0).
// 'slow die' exits mid-step once a message waits.
import fs from 'node:fs';
import readline from 'node:readline';

const argv = process.argv.slice(2);
if (argv.includes('--version')) { console.log('2.1.355 (Claude Code)'); process.exit(0); }
if (argv[0] === 'auth') { console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'pro' })); process.exit(0); }
const out = (o) => process.stdout.write(JSON.stringify({ session_id: 'stub-session', ...o }) + '\n');
const textOf = (m) => (typeof m.message.content === 'string' ? m.message.content : m.message.content.filter((b) => b.type === 'text').map((b) => b.text).join(''));
const say = (text) => out({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text }] } });
const queue = [];
let running = false, stop = null;
const next = () => queue.splice(Math.max(0, queue.findIndex((m) => m.priority === 'now')), 1)[0];
const read = (m) => { out({ ...m, isReplay: true }); say(`read: ${textOf(m).slice(-400)}`); };

async function run() {
  if (running) return;
  running = true;
  while (queue.length) {
    const m = next();
    out({ type: 'system', subtype: 'init', apiKeySource: 'none', model: 'stub', cwd: process.cwd(), permissionMode: 'bypassPermissions', slash_commands: [] });
    read(m);
    let cut = false;
    if (textOf(m).includes('slow')) {
      out({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'tool_use', id: `t${Date.now()}`, name: 'Bash', input: { command: 'sleep' } }] } });
      cut = await new Promise((resolve) => {
        const t = setInterval(() => { if (textOf(m).includes('die') && queue.length) process.exit(1); if (fs.existsSync(process.env.STUB_GATE)) { fs.rmSync(process.env.STUB_GATE); clearInterval(t); resolve(false); } }, 20);
        stop = () => { clearInterval(t); resolve(true); };
      });
      stop = null;
      if (!cut) while (queue.length) read(next());
    }
    out({ type: 'result', subtype: cut ? 'error_during_execution' : 'success', is_error: cut, ...(cut && { errors: [] }), duration_ms: 5, num_turns: 1, queued_turn_count: 0, usage: {} });
    await new Promise((r) => setTimeout(r, 10));
  }
  running = false;
}
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.type === 'user') { if (textOf(m) !== '/silent') queue.push(m); run(); return; }
  if (m.type !== 'control_request') return;
  const reply = (response) => out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response } });
  if (m.request.subtype === 'interrupt') { reply({ still_queued: queue.map((x) => x.uuid) }); stop?.(); }
  else if (m.request.subtype === 'cancel_async_message') {
    const i = queue.findIndex((x) => x.uuid === m.request.message_uuid);
    if (i >= 0) queue.splice(i, 1);
    reply({ cancelled: i >= 0, message_uuid: m.request.message_uuid });
  } else reply({ commands: [], models: [], account: {} });
}).on('close', () => process.exit(0));
