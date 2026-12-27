// agent-orch: login + chat UI for Claude Code, with the ttyd terminal proxied by Caddy at /shell/.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFile, spawn } from 'node:child_process';
import net from 'node:net';
import { pipeline } from 'node:stream/promises';
import { WebSocketServer } from 'ws';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { createOrchestrator, parseJsonl, SHOT_HINT, rigorLevelsView } from './orchestrator.mjs';
import { createGitHub, parseRepoSpec } from './github.mjs';
import { createGitHubUsers } from './github-users.mjs';
import { retireRuntime, chatIdle, whenIdle } from './runtimes.mjs';
import { AGENTS, isAgent, agentEfforts, clampEffort, runAgentCli, clearLoginCache, isMissingSession, modelCatalog, claudeWindows, fetchLimits, agentVersion, readVersion, windowLabel, setMcpSource } from './agents.mjs';
import { createModelStore, binStamp } from './models.mjs';
import { runHelper, claudeHelperSpawn } from './helpers.mjs';
import { createConnections, SPECS, codexAccount, onPath, tmuxRunnerFor, loginSocketFor } from './connections.mjs';
import { logWindow, logSince, toolEvents } from './chat-log.mjs';
import { mediaCollector, MEDIA_ID_RE, MEDIA_TYPES, toolResultImages, readStars, setStar } from './media.mjs';
import { createUsageLog, createLimitStore, RANGES as USAGE_RANGES } from './usage.mjs';
import { chatUsage } from './chat-usage.mjs';
import { chatMarkdown, exportFileName } from './chat-export.mjs';
import { handleFiles } from './files.mjs';
import { createStorage } from './storage.mjs';
import { createStats } from './stats.mjs';
import { healthRow } from './health.mjs';
import { createResources, registerPid, withOwner, readSystem, cpuPercent } from './resources.mjs';
import { createCluster } from './cluster.mjs';
import { WS_PATH, PAIR_PATH, CLAIM_PATH, WHOAMI_PATH, EXT_PATH, GIT_PATH } from './cluster-protocol.mjs';
import { createClusterGit } from './cluster-git.mjs';
import { createRemoteLogins } from './remote-login.mjs';
import { createExtensions } from './extensions.mjs';
import { createConnectors } from './connectors.mjs';
import { createPush, checkSub } from './push.mjs';
import { createAgentShare, wireAgentShare, shareTargets } from './agent-share.mjs';
import { saveUpload, readUpload, placeUploads, attachmentView, attachmentNote, claudeImageBlocks, codexImages, MAX_ATTACHMENTS } from './uploads.mjs';
import { headRefusal } from './role.mjs';
import { createBrowserViews, LOCAL as BV_LOCAL } from './browser-view.mjs';
import { ensurePlaywrightMcp } from './browser.mjs';
import { searchConvos } from './search.mjs';
import { createRollingRestart, preflight, readRestartState, serverFile } from './rolling.mjs';
import { createSounds, MAX_SOUND_BYTES as MAX_CUSTOM_SOUND_BYTES } from './sounds.mjs';
import { createVersion, formatVersion } from './version.mjs';
import { createPreviews, normalizeSlug } from './previews.mjs';
import { createDeployApi } from './deploy.mjs';
import { projectName } from './project-name.mjs';
import { repoInfo } from './worktrees.mjs';
import { taskChanges } from './changes.mjs';
import { projectCommits, commitDetail } from './commits.mjs';
import { createCredentials, projectSecrets } from './credentials.mjs';
import { describeCron, nextRun, validTz } from './cron.mjs';
import { createUsers, ADMIN_ID, sharedWith, canOrchestrate, chatOnly } from './users.mjs';
import { createChatMode } from './chat-mode.mjs';
import { digest } from './digest.mjs';

// Backstop: a stray rejected promise is logged instead of killing the server (uncaught exceptions still exit).
process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', e));

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DATA = process.env.CW_DATA_DIR ? path.resolve(process.env.CW_DATA_DIR) : path.join(ROOT, 'data');
// Compute-only workers (BRIEF goal 11): a paired worker never runs the head (UI, chat, planner, orchestrator), and
// set-password can't make it one. Checked before anything is created or started.
const refusal = headRefusal({ dataDir: DATA });
if (refusal) { console.error(refusal); process.exit(1); }
const LOGS = path.join(DATA, 'logs');
const PUBLIC = path.join(ROOT, 'public');
const INSTALL_SCRIPTS = { '/install/worker-linux.sh': 'install-worker.sh', '/install/worker-macos.sh': 'install-worker-macos.sh', '/install/worker-windows.ps1': 'install-worker-windows.ps1' };
const HOME = os.homedir();
const WORKSPACE = path.join(HOME, 'workspace');
const PORT = Number(process.env.PORT || 3000);
const CLAUDE_BIN = path.join(HOME, '.local/bin/claude');
// Over HTTPS the cookie is `__Host-` prefixed so no other (same-site *.sslip.io) host can set or shadow it (AUDIT #34).
const COOKIE = 'cw_session', HOST_COOKIE = '__Host-cw_session';
const SESSION_DAYS = 30;
const DEVICE_NAME = process.env.CW_DEVICE_NAME || 'Oracle VM';

// Chat must run on the Claude subscription, never API credits: strip every variable that
// would make the CLI authenticate with a key or route to another provider.
const API_ENV = /^(ANTHROPIC_(API_KEY|AUTH_TOKEN|BASE_URL)|CLAUDE_CODE_USE_(BEDROCK|VERTEX|FOUNDRY))$/;
const CLAUDE_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !API_ENV.test(k)));
// Key sources that bill API credits; a session reporting one of these is shut down.
const API_KEY_SOURCES = new Set(['ANTHROPIC_API_KEY', 'apiKeyHelper', '/login managed key', 'user', 'project', 'org', 'temporary']);

fs.mkdirSync(LOGS, { recursive: true });
fs.mkdirSync(WORKSPACE, { recursive: true });

// ---------- small JSON store ----------
function readJSON(file, fallback) {
  try { return JSON.parse(fs.readFileSync(path.join(DATA, file), 'utf8')); } catch { return fallback; }
}
function writeJSON(file, value) {
  const p = path.join(DATA, file);
  fs.writeFileSync(p + '.tmp', JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(p + '.tmp', p);
}

// ---------- auth ----------
// Accounts live in users.mjs (users.json; the admin is the original owner). A session is {exp, remember, user}: one
// from before users existed has no user and is the admin's, so those logins carry on.
let sessions = readJSON('sessions.json', {});
let sessionsMtime = 0;
// `set-password` rewrites sessions.json from another process; pick that up so old logins stop working.
function syncSessions() {
  try {
    const mtime = fs.statSync(path.join(DATA, 'sessions.json')).mtimeMs;
    if (mtime !== sessionsMtime) { sessions = readJSON('sessions.json', {}); sessionsMtime = mtime; }
  } catch {}
}
function pruneSessions() {
  const now = Date.now();
  for (const [k, v] of Object.entries(sessions)) if (v.exp < now) delete sessions[k];
}
function newSession(remember, user) {
  pruneSessions();
  const token = crypto.randomBytes(32).toString('hex');
  const ttl = remember ? SESSION_DAYS * 864e5 : 864e5;
  sessions[token] = { exp: Date.now() + ttl, remember, user };
  writeJSON('sessions.json', sessions);
  return { token, remember, ttl };
}
function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    const k = part.slice(0, i).trim();
    if (k in out) continue; // the first cookie of a name is the most specific (host-only) one
    try { out[k] = decodeURIComponent(part.slice(i + 1).trim()); } catch {} // skip malformed %-escapes
  }
  return out;
}
function sessionToken(req) {
  const c = parseCookies(req);
  return c[HOST_COOKIE] || c[COOKIE];
}
// Only Caddy on loopback talks to us, so its X-Forwarded-Proto is trustworthy.
const isHttps = (req) => !!req.socket.encrypted || (req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
// The signed-in user ({id, name, role, …} from users.mjs), or null; a deleted user's sessions stop working.
function sessionUser(req) {
  syncSessions();
  const t = sessionToken(req);
  const s = t && sessions[t];
  return s && s.exp > Date.now() ? users.get(s.user || ADMIN_ID) : null;
}
const isAuthed = (req) => !!sessionUser(req);
const isAdmin = (u) => u?.role === 'admin';
// Signs a user out everywhere (deleted, or their password reset), except the session `keep`.
function dropSessions(userId, keep = null) {
  let n = 0;
  for (const [k, v] of Object.entries(sessions)) if ((v.user || ADMIN_ID) === userId && k !== keep) { delete sessions[k]; n++; }
  if (n) writeJSON('sessions.json', sessions);
}
function sessionCookie(req, token, maxAgeSec) {
  const age = maxAgeSec == null ? '' : `; Max-Age=${maxAgeSec}`;
  return isHttps(req) ? `${HOST_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax${age}`
    : `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax${age}`;
}

// Brute-force protection: 5 misses per IP locks it for 15 minutes.
const attempts = new Map();
function clientIp(req) {
  // Only Caddy on loopback talks to us, so its X-Forwarded-For is trustworthy.
  return (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress;
}
function lockedFor(ip) {
  const a = attempts.get(ip);
  if (!a || a.until < Date.now()) return 0;
  return a.until - Date.now();
}
function recordFailure(ip) {
  const now = Date.now();
  // Prune lapsed entries: expired locks and stale partial counts.
  for (const [k, v] of attempts) if (v.until < now && v.last < now - 15 * 60e3) attempts.delete(k);
  const a = attempts.get(ip) || { count: 0, until: 0 };
  a.count += 1; a.last = now;
  if (a.count >= 5) { a.until = Date.now() + 15 * 60e3; a.count = 0; }
  attempts.set(ip, a);
  return 5 - a.count;
}

function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try { return new URL(origin).host === req.headers.host; } catch { return false; }
}

// ---------- conversations ----------
let convos = readJSON('convos.json', []);
const saveConvos = () => writeJSON('convos.json', convos);
// A project folder can have several chats. Each is named after its folder unless renamed (a project's extra chats are
// named from their first message, so they count as renamed).
(function normalizeChats() {
  let changed = false;
  for (const c of convos) {
    const name = path.basename(c.cwd);
    if (c.title !== name && !c.renamed) { c.title = name; changed = true; }
    // Full access on this disposable server (owner, 2026-11-29: "always allow every command in all the chats"); the asking
    // modes are gone, Plan mode and Orchestrator Mode are kept.
    if (!['plan', 'bypassPermissions', 'orchestrator'].includes(c.mode)) { c.mode = 'bypassPermissions'; changed = true; }
  }
  if (changed) writeJSON('convos.json', convos);
})();
const findConvo = (id) => convos.find((c) => c.id === id);
// A project folder's main chat: its orchestrator project's chat, else its oldest. Only the main chat carries the
// project's priority (sidebar order), orchestrator notes, task fallbacks/effort and the Live previews row; the folder's
// other chats are plain conversations beside it (same code, same task queue).
function mainChatId(cwd) {
  const same = convos.filter((c) => c.cwd === cwd);
  const owner = orch?.projectChat?.(cwd);
  if (owner && same.some((c) => c.id === owner)) return owner;
  return same.reduce((a, b) => (b.createdAt < a.createdAt ? b : a), same[0])?.id ?? null;
}
// ---------- users: who owns what ----------
// A chat belongs to the user who made it (convos[].owner; none = the admin). A project folder belongs to its main
// chat's owner (none = the admin), and so do its tasks, schedules and files. Admins may open anything; everyone's
// sidebar lists only their own chats, plus every other chat when the admin gave them all projects (users.mjs allProjects).
const chatOwner = (c) => c?.owner || ADMIN_ID;
const ownsConvo = (u, c) => !!c && (isAdmin(u) || chatOwner(c) === u.id || sharedWith(u, c.cwd));
function pathOwner(cwd) {
  const id = cwd && mainChatId(cwd);
  return id ? chatOwner(findConvo(id)) : ADMIN_ID;
}
const ownsPath = (u, cwd) => !!cwd && (isAdmin(u) || pathOwner(cwd) === u.id || sharedWith(u, cwd));
const NOT_YOURS = 'That belongs to another user', ADMIN_ONLY = 'Only an admin can do that';
const NO_ORCH_MODE = "Your admin hasn't given you Orchestrator Mode";
// What a non-admin may use: their own chats, projects, tasks, schedules and files (paths inside the project
// only), the model lists, their own usage and sounds, and their own GitHub (github-users.mjs). Machines, sign-ins,
// settings, extensions, the terminal, stats, the server's GitHub sign-in, Browser, approvals and everyone else's work stay the admin's. → an error for a 403, or null.
const USER_PATHS = new Set(['/api/status', '/api/version', '/api/me', '/api/me/github', '/api/me/github/device', '/api/me/github/token',
  '/api/github', '/api/github/repos', '/api/projects/import', '/api/agents', '/api/convos', '/api/projects', '/api/folders', '/api/uploads',
  '/api/orch/rigor-levels', '/api/orch/cron-preview', '/api/orch/schedules', '/api/metrics', '/api/metrics/history', '/api/away', '/api/orch/digest']);
function userBlocked(req, url, u) {
  const p = url.pathname;
  if (!p.startsWith('/api/')) return null; // the app and its static files
  if (USER_PATHS.has(p)) return null;
  if (p === '/api/chat' || p.startsWith('/api/chat/')) return null; // chat-mode.mjs: only ever their own chats
  if ((p === '/api/settings/sound' || p === '/api/sounds') && req.method === 'GET') return null;
  if (/^\/api\/uploads\/[a-f0-9]{24}$/.test(p) || p.startsWith('/api/media/')) return null;
  if (/^\/api\/credentials(\/[\w-]{1,40})?$/.test(p)) return null; // everyone's own; the routes only touch me.id's
  let m;
  if (/^\/api\/convos\/[\w-]+\/export\.md$/.test(p)) return null; // its route answers 404 for a chat that isn't theirs
  if ((m = p.match(/^\/api\/convos\/([\w-]+)(?:\/|$)/))) return ownsConvo(u, findConvo(m[1])) ? null : NOT_YOURS;
  if (p.startsWith('/api/files/')) {
    const q = url.searchParams; // every path is confined to the chat's project in files.mjs; a POST's body cid is checked by rootFor
    return !q.has('cid') || ownsConvo(u, findConvo(q.get('cid'))) ? null : NOT_YOURS;
  }
  if ((m = p.match(/^\/api\/orch\/tasks?\/(\d+)(\/[\w-]+)?$/))) return ['/assign', '/run-on'].includes(m[2]) ? ADMIN_ONLY : ownsPath(u, orch.pathOf('task', m[1])) ? null : NOT_YOURS;
  if ((m = p.match(/^\/api\/orch\/projects?\/(\d+)(\/[\w-]+)?$/))) return ownsPath(u, orch.pathOf('project', m[1])) ? null : NOT_YOURS;
  if ((m = p.match(/^\/api\/orch\/schedules\/(\d+)(\/runs?)?$/))) return ownsPath(u, orch.pathOf('schedule', m[1])) ? null : NOT_YOURS;
  if ((m = p.match(/^\/api\/orch\/messages\/(\d+)$/))) return ownsPath(u, orch.pathOf('message', m[1])) ? null : NOT_YOURS;
  return ADMIN_ONLY;
}
// What a browser may receive: everything for an admin; for anyone else only their own chats, projects and tasks, and
// nothing about machines, sign-ins, the account's plan usage or other users' work. null = don't send.
const USER_MSGS = new Set(['media_stars', 'status', 'previews', 'models', 'version', 'error', 'myusage', 'me']);
function forClient(ws, msg) {
  const u = ws.user;
  if (msg.t === 'convos' && u) return { ...msg, convos: msg.convos.filter((c) => chatOwner(c) === u.id || sharedWith(u, c.cwd)) }; // everyone's sidebar: their own (and shared) chats
  if (!u || isAdmin(u)) return msg;
  if (msg.cid) return ownsConvo(u, findConvo(msg.cid)) ? msg : null;
  const mine = (cwd) => ownsPath(u, cwd);
  switch (msg.t) {
    case 'otask': return mine(orch?.pathOf('task', msg.task?.id)) ? msg : null;
    case 'oproject': return mine(msg.project?.path) ? msg : null;
    case 'oorder': return mine(orch?.pathOf('project', msg.project_id)) ? msg : null;
    case 'olane': return mine(orch?.pathOf('task', msg.taskId)) ? msg : null;
    case 'oprojects': return { ...msg, order: (msg.order || []).filter((p) => mine(p.path)) };
    case 'oactivity': return { ...msg, projects: (msg.projects || []).filter((p) => mine(p.path)) };
    default: return USER_MSGS.has(msg.t) ? msg : null;
  }
}
// A chat turn's user and model, for its token record (usage.mjs) and the cap check.
const chatModel = (c) => c.model || (modelCatalog(chatAgent(c)).models || []).find((m) => m.default)?.id || null;
// The admin-set cap the chat's owner has reached for its agent/model, as the chat's error text, or null.
function capRefusal(c) {
  const b = users.capBlock(chatOwner(c), chatAgent(c), chatModel(c));
  if (!b) return null;
  const when = b.resetsAt ? ` It resets ${new Date(b.resetsAt * 1000).toUTCString().replace(/:\d\d GMT$/, ' UTC')}.` : '';
  return `You've reached your ${b.cap}% cap of the ${b.label} weekly limit (you've used about ${b.mine}%).${when} Pick another model, or ask your admin to raise the cap.`;
}
const stats = createStats({ dataDir: DATA, convos: () => convos, log: (m) => console.log(`[stats] ${m}`) });
// The first build reads every chat log and git history (~6 s here), so it runs soon after boot, not when Stats opens.
setTimeout(() => stats.collect().catch((e) => console.error('[stats] warm-up failed', e.message)), 15e3).unref();
const logPath = (id) => path.join(LOGS, `${id}.jsonl`);
function appendLog(id, ev) { fs.appendFileSync(logPath(id), JSON.stringify(ev) + '\n'); }
// How much of a chat's log a browser has drawn: `<boot>.<generation>.<bytes>` (every emitted event and history frame
// carries one). A browser reopening a chat it still has drawn sends it back, and gets only the events added since (sendHistory).
// The generation goes up whenever the log is rewritten rather than appended to (writeLog, removeConvo), and a restart
// changes the boot, so a stale mark always gets a fresh window.
const LOG_BOOT = crypto.randomBytes(4).toString('hex'), logGen = new Map();
const logMark = (id, bytes) => `${LOG_BOOT}.${logGen.get(id) || 0}.${bytes}`;
const logRewritten = (id) => logGen.set(id, (logGen.get(id) || 0) + 1);
function readLog(id) {
  try {
    return parseJsonl(fs.readFileSync(logPath(id), 'utf8'));
  } catch { return []; }
}
// A fallback list from a request body: null = none; an array (even empty) is used as-is, in order,
// deduplicated. Every entry must be a discovered model of a known agent. → {list} | {error}
function checkFallbacks(v) {
  if (v !== null && !Array.isArray(v)) return { error: 'fallbacks must be an array of {agent, model} or null' };
  if (!v) return { list: null };
  if (v.length > 20) return { error: 'At most 20 fallbacks' };
  const list = [];
  for (const f of v) {
    const agent = f?.agent, model = f?.model;
    if (!isAgent(agent)) return { error: `Unknown agent: ${agent}` };
    if (typeof model !== 'string' || !(modelCatalog(agent).models || []).some((m) => m.id === model)) return { error: `Unknown ${agent} model: ${model}` };
    if (!list.some((x) => x.agent === agent && x.model === model)) list.push({ agent, model });
  }
  return { list };
}
function publicConvo(c) {
  const rt = runtimes.get(c.id);
  // project: its orchestrator project's {id, position, priority, lastActivityAt} on the folder's main chat (mainId: that
  // chat's id), null for a plain chat and for a project's other chats. lastActivityAt (epoch ms, the sidebar's order):
  // the orchestrator's (tasks, events, messages) or the folder's latest chat message, whichever is later.
  const mainId = mainChatId(c.cwd);
  let project = mainId === c.id ? orch?.projectRank(c.cwd) ?? null : null;
  if (project) project = { ...project, lastActivityAt: Math.max(project.lastActivityAt ?? 0, ...convos.filter((x) => x.cwd === c.cwd).map((x) => x.updatedAt || 0)) || null };
  return { ...c, fallbacks: c.fallbacks ?? null, effort: c.effort ?? null, persona: c.persona ?? null, busy: !!rt?.busy || planning.has(c.id) || agentTurns.has(c.id),
    mainId, project, preview: previews.view(c.cwd) };
}
const planning = new Set(); // convo ids with an orchestrator planner turn in progress
const agentTurns = new Map(); // convo id -> AbortController of a running non-Claude chat turn
const chatAgent = (c) => (c.agent && c.agent !== 'claude' && isAgent(c.agent) ? c.agent : 'claude');
const MODES = ['plan', 'bypassPermissions', 'orchestrator'];
// The chat's reasoning effort as its agent (and model) takes it: null = the agent's default (and for agents without efforts).
const chatEffort = (c) => clampEffort(chatAgent(c), c.effort || null, c.model || null);
// A live Claude chat session switches to the chat's current effort from its next turn (null goes back to the model default).
const applyChatEffort = (c) => runtimes.get(c.id)?.q.applyFlagSettings({ effortLevel: chatEffort(c) }).catch((e) => console.error('[chat] effort not applied', c.id, e?.message || e));
const sdkMode = (mode) => (mode === 'plan' ? 'plan' : 'bypassPermissions');

const STOP_WORDS = new Set('a an the and or of for to in on with me my our your i we you it this that please can could would should make build create write add set up setup help need want let using use into from some new small simple quick basic'.split(' '));
// A typed name keeps every word; a name derived from a message drops filler words and keeps four.
function slugify(text, fromMessage = false) {
  if (!text) return '';
  const words = String(text).toLowerCase().replace(/[^a-z0-9\s._-]/g, ' ').split(/[\s_]+/).filter(Boolean);
  const keep = fromMessage ? words.filter((w) => !STOP_WORDS.has(w)) : words;
  return (keep.length ? keep : words).slice(0, fromMessage ? 4 : 8).join('-').replace(/[^a-z0-9.-]/g, '').replace(/-+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 40);
}
// Names a new project shouldn't reuse: ~/workspace's folders and every chat's folder.
const takenNames = () => [...new Set([...(() => { try { return fs.readdirSync(WORKSPACE); } catch { return []; } })(), ...convos.map((c) => path.basename(c.cwd))].map((n) => n.toLowerCase()))];
const importing = new Map(); // repo → its running clone, so a double tap clones once
function uniqueProjectDir(slug) {
  let dir = path.join(WORKSPACE, slug);
  for (let n = 2; fs.existsSync(dir); n++) dir = path.join(WORKSPACE, `${slug}-${n}`);
  return dir;
}
const PROJECT_MARKERS = [['package.json', 'Node'], ['pyproject.toml', 'Python'], ['requirements.txt', 'Python'], ['go.mod', 'Go'], ['Cargo.toml', 'Rust'], ['Gemfile', 'Ruby'], ['pom.xml', 'Java'], ['index.html', 'Web']];
function listFolders(dir) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  return entries
    .filter((d) => d.isDirectory() && !d.name.startsWith('.') && d.name !== 'node_modules')
    .slice(0, 300)
    .map((d) => {
      const full = path.join(dir, d.name);
      let names = [];
      try { names = fs.readdirSync(full); } catch {}
      let mtime = 0;
      try { mtime = fs.statSync(full).mtimeMs; } catch {}
      return {
        name: d.name,
        path: full,
        items: names.length,
        hasSubfolders: names.slice(0, 200).some((n) => !n.startsWith('.') && n !== 'node_modules' && (() => { try { return fs.statSync(path.join(full, n)).isDirectory(); } catch { return false; } })()),
        git: names.includes('.git'),
        kind: (PROJECT_MARKERS.find(([f]) => names.includes(f)) || [])[1] || null,
        mtime,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

function safeCwd(p) {
  const full = path.resolve(WORKSPACE, p || '.');
  if (full !== HOME && !full.startsWith(HOME + path.sep)) throw new Error('Folder must be inside your home directory');
  return full;
}
// ---------- Claude account (subscription check) ----------
let claudeAuth = { loggedIn: false, authMethod: null, plan: null, checkedAt: 0 };
function refreshClaudeAuth() {
  return runHelper(CLAUDE_BIN, ['auth', 'status'], { env: CLAUDE_ENV, timeoutMs: 15000 }).then(({ stdout }) => {
    try {
      const s = JSON.parse(stdout);
      claudeAuth = { loggedIn: !!s.loggedIn, authMethod: s.authMethod || null, plan: s.subscriptionType || null, checkedAt: Date.now() };
    } catch {
      claudeAuth = { loggedIn: false, authMethod: null, plan: null, checkedAt: Date.now() };
    }
    return claudeAuth;
  });
}
const onSubscription = () => claudeAuth.loggedIn && claudeAuth.authMethod === 'claude.ai';
setInterval(() => refreshClaudeAuth().catch((e) => console.error('[auth] refresh failed', e)), 5 * 60e3);

// ---------- self-restart ----------
// The boot commit tells the UI how far HEAD has moved since this process started (a restart is due).
const git = (args) => new Promise((resolve) => execFile('git', args, { cwd: ROOT, timeout: 5000 }, (err, out) => resolve(err ? '' : out.trim())));
// AGENT_ORCH_BOOT_COMMIT overrides it (tests only).
let bootCommit = '', restartPending = false, restartGen = 0, sinceBoot = { at: 0, count: 0, busy: false };
if (process.env.AGENT_ORCH_BOOT_COMMIT) bootCommit = process.env.AGENT_ORCH_BOOT_COMMIT;
else git(['rev-parse', 'HEAD']).then((c) => { bootCommit = c; });
// The last commit that touched public/: a client that loaded older files is offered a reload (no restart needed).
let publicAt = { at: 0, sha: '', busy: false };
function publicCommit() {
  if (!publicAt.busy && Date.now() - publicAt.at > 30e3) {
    publicAt.busy = true;
    git(['log', '-1', '--format=%H', '--', 'public']).then((sha) => { publicAt = { at: Date.now(), sha, busy: false }; });
  }
  return publicAt.sha;
}
// The running build (Settings → About, GET /api/version, the ws 'version' frame); restartReason: why a drain is on.
const version = createVersion({ dir: ROOT, boot: process.env.AGENT_ORCH_BOOT_COMMIT || '', unit: process.env.AGENT_ORCH_UNIT || 'agent-orch.service' });
let restartReason = null;
function commitsSinceBoot() {
  if (bootCommit && !sinceBoot.busy && Date.now() - sinceBoot.at > 30e3) {
    sinceBoot.busy = true;
    git(['rev-list', '--count', `${bootCommit}..HEAD`]).then((n) => { sinceBoot = { at: Date.now(), count: Number(n) || 0, busy: false }; });
  }
  return sinceBoot.count;
}
// Stop claiming tasks, then exit 0 once the running ones and every chat reply/planner turn finish; systemd
// (Restart=always) brings the app back. Cancelled by POST /api/restart-when-idle {cancel:true}.
function startRestartDrain(reason) {
  if (restartPending) return;
  restartPending = true; restartReason = reason;
  const gen = ++restartGen;
  console.log(`[restart] ${reason}: waiting for running tasks and chat turns to finish`);
  const idle = () => chatIdle({ runtimes, agentTurns, planning, chatPlanning: orch.chatPlanning });
  const cancelled = () => gen !== restartGen;
  whenIdle({ drained: orch.drain(), cancelled, idle }).then(async (ok) => {
    if (!ok) return;
    const head = await git(['rev-parse', 'HEAD']);
    console.log('[restart] idle; checking that the new code boots');
    const why = await restartPreflight().catch((e) => String(e?.message || e));
    if (cancelled()) return;
    if (!why) {
      if (await whenIdle({ drained: null, cancelled, idle })) { console.log('[restart] exiting for restart'); process.exit(0); }
      return;
    }
    // Stay up on the old code: resume claiming like a cancel, and let the auto path wait for a newer HEAD.
    console.error(`[restart] preflight failed: ${why}`);
    restartPending = false; restartReason = null; restartGen++; autoRestartSkipHead = head;
    orch.undrain();
    orch.logEvent(`Restart skipped: the code at ${head.slice(0, 8) || 'HEAD'} does not boot (${why.slice(0, 300)})`, { level: 'warn' });
    for (const ws of allClients) send(ws, { t: 'status', ...updateStatus() });
  });
  for (const ws of allClients) send(ws, { t: 'status', ...updateStatus() });
}
// Proves the code at HEAD boots before a restart (rolling.mjs preflight): '' when it does, else why not.
const restartPreflight = () => preflight({ root: ROOT });
// Apply updates (the owner's setting, orchestrator applyUpdates): once merged commits since boot touch server code
// (rolling.mjs serverFile), 'auto' schedules a rolling restart within 2 min even while busy, 'idle' drains and restarts
// once idle, 'manual' only shows the banner. A cancelled or refused restart waits for a newer HEAD.
// restartDeferred {head, version}: the owner cancelled the restart for that HEAD (POST /api/restart/cancel); the banner
// offers "Update ready: vX.YY · Restart now" until they restart or a newer HEAD lands (which re-arms unless manual).
let autoRestartSkipHead = '', autoRestartBusy = false, restartDeferred = null;
async function autoRestartCheck() {
  const mode = orch?.applyUpdates();
  if (mode !== 'auto') rolling.cancel();
  if (restartDeferred && !autoRestartBusy && (await git(['rev-parse', 'HEAD'])) !== restartDeferred.head) {
    restartDeferred = null;
    for (const ws of allClients) send(ws, { t: 'status', ...updateStatus() });
  }
  if (restartPending || autoRestartBusy || !bootCommit || !mode || mode === 'manual') return;
  autoRestartBusy = true;
  try {
    if (mode === 'auto') return void await rolling.check();
    const head = await git(['rev-parse', 'HEAD']);
    if (!head || head === bootCommit || head === autoRestartSkipHead) return;
    const files = (await git(['diff', '--name-only', `${bootCommit}..${head}`])).split('\n').filter(serverFile);
    if (files.length && !restartPending && orch.applyUpdates() === 'idle') startRestartDrain(`auto: ${files.length} server file(s) changed since boot (${files.slice(0, 3).join(', ')})`);
  } finally {
    autoRestartBusy = false;
    // A re-armed restart (a newer HEAD) ends the deferral at once, not on the next poll.
    if (restartDeferred && (restartPending || rolling.status())) {
      restartDeferred = null;
      for (const ws of allClients) send(ws, { t: 'status', ...updateStatus() });
    }
  }
}
// Rolling restarts (rolling.mjs): <DATA>/restart.json keeps the last one (the 10-min window, and "Updated to vX.YY"
// for the clients of the process it started).
const RESTART_STATE = path.join(DATA, 'restart.json'), BOOT_AT = Date.now();
const lastRestart = readRestartState(RESTART_STATE);
const updatedTo = lastRestart.to && lastRestart.version && BOOT_AT - lastRestart.at < 10 * 60e3 ? { version: lastRestart.version, at: Math.round(lastRestart.at / 1000) } : null;
const updateStatus = () => ({ restartPending, update: rolling.status(), deferred: restartDeferred && { version: restartDeferred.version }, updated: updatedTo && Date.now() - BOOT_AT < 10 * 60e3 ? updatedTo : null });
// Server files (rolling.mjs serverFile) changed between the running code and `head`.
async function serverChanges(head) {
  return head === bootCommit || !bootCommit ? [] : (await git(['diff', '--name-only', `${bootCommit}..${head}`])).split('\n').filter(serverFile);
}
// Update all (#458): whether this head runs code older than its checkout's server files (it then restarts last), cached 30 s.
let headBehindAt = 0, headBehindNow = false;
async function headBehind() {
  if (Date.now() - headBehindAt > 30e3) { headBehindAt = Date.now(); headBehindNow = (await serverChanges(await git(['rev-parse', 'HEAD']))).length > 0; }
  return headBehindNow;
}
const envMs = (k) => (Number(process.env[k]) >= 0 && process.env[k] !== undefined && process.env[k] !== '' ? Number(process.env[k]) : undefined);
const rolling = createRollingRestart({
  stateFile: RESTART_STATE,
  bootCommit: () => bootCommit,
  head: () => git(['rev-parse', 'HEAD']),
  changed: (head) => serverChanges(head),
  version: async (head) => formatVersion(Number(await git(['rev-list', '--count', head])) || 0).slice(1), // '3.59': readers add the v
  preflight: () => restartPreflight().catch((e) => String(e?.message || e)),
  busy: () => (restartPending ? 'a restart-when-idle drain is in progress' : ''),
  merging: () => orch?.restartBlocker() || '',
  prepare: () => orch.prepareRestart(),
  resume: () => orch.resumeAfterRestart(),
  chatIdle: () => chatIdle({ runtimes, agentTurns, planning, chatPlanning: orch.chatPlanning }),
  exit: (code) => process.exit(code),
  log: (m) => console.log(`[restart] ${m}`),
  alert: (m) => {
    console.error(`[restart] ${m}`);
    orch?.logEvent(m, { level: 'warn' });
    notify({ title: 'Update not applied', body: m, tag: 'update' });
    for (const ws of allClients) send(ws, { t: 'status', ...updateStatus(), alert: m });
  },
  onChange: () => { for (const ws of allClients) send(ws, { t: 'status', ...updateStatus() }); },
  cfg: { delayMs: envMs('AGENT_ORCH_ROLLING_DELAY_MS'), windowMs: envMs('AGENT_ORCH_ROLLING_WINDOW_MS') },
});

// ---------- server metrics ----------
const readText = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return ''; } };
const run = (cmd, args) => new Promise((resolve) => execFile(cmd, args, { timeout: 5000 }, (err, out) => resolve(out || '')));

function cpuTimes() {
  const f = readText('/proc/stat').split('\n')[0].trim().split(/\s+/).slice(1, 9).map(Number);
  const [, , , idle = 0, iowait = 0, , , steal = 0] = f;
  return { total: f.reduce((a, b) => a + b, 0), idle: idle + iowait, iowait, steal };
}
function memInfo() {
  const o = {};
  for (const l of readText('/proc/meminfo').split('\n')) {
    const m = l.match(/^(\w+):\s+(\d+)/);
    if (m) o[m[1]] = Number(m[2]) * 1024;
  }
  return o;
}
function netTotals() {
  let best = { iface: '', rx: 0, tx: 0 };
  for (const l of readText('/proc/net/dev').split('\n').slice(2)) {
    const [name, rest] = l.split(':');
    if (!rest || name.trim() === 'lo') continue;
    const f = rest.trim().split(/\s+/).map(Number);
    if (f[0] + f[8] >= best.rx + best.tx) best = { iface: name.trim(), rx: f[0], tx: f[8] };
  }
  return best;
}
function diskIo() {
  let r = 0, w = 0;
  for (const l of readText('/proc/diskstats').split('\n')) {
    const f = l.trim().split(/\s+/);
    if (f.length > 9 && /^(sd[a-z]+|vd[a-z]+|xvd[a-z]+|nvme\d+n\d+)$/.test(f[2])) { r += Number(f[5]) * 512; w += Number(f[9]) * 512; }
  }
  return { r, w };
}
function listDir(dir) { try { return fs.readdirSync(dir); } catch { return []; } }
function temperatures() {
  const out = [];
  for (const z of listDir('/sys/class/thermal').filter((d) => d.startsWith('thermal_zone'))) {
    const v = Number(readText(`/sys/class/thermal/${z}/temp`));
    if (v) out.push({ name: readText(`/sys/class/thermal/${z}/type`).trim() || z, c: v / 1000 });
  }
  for (const h of listDir('/sys/class/hwmon')) {
    const base = `/sys/class/hwmon/${h}`;
    for (const f of listDir(base).filter((x) => /^temp\d+_input$/.test(x))) {
      const v = Number(readText(`${base}/${f}`));
      if (v) out.push({ name: readText(`${base}/name`).trim() || h, c: v / 1000 });
    }
  }
  return out;
}
function energyMicrojoules() {
  let total = null;
  // Top-level RAPL domains only (e.g. "intel-rapl:0"); subdomains ("intel-rapl:0:0") are already counted in them.
  for (const d of listDir('/sys/class/powercap').filter((x) => (x.match(/:/g) || []).length === 1)) {
    const v = readText(`/sys/class/powercap/${d}/energy_uj`);
    if (v) total = (total || 0) + Number(v);
  }
  return total;
}

// Samples are kept on disk so the charts survive restarts: every 3 s sample for the last 24 h,
// and one averaged point per minute for 90 days.
const SAMPLE_MS = 3000;
const RAW_KEEP_MS = 24 * 3600e3;
const MINUTE_KEEP_MS = 90 * 864e5;
const METRIC_FIELDS = ['cpu', 'steal', 'iowait', 'mem', 'rx', 'tx', 'dr', 'dw'];
const METRICS_DIR = path.join(DATA, 'metrics');
fs.mkdirSync(METRICS_DIR, { recursive: true });
const RAW_FILE = path.join(METRICS_DIR, 'raw.jsonl');
// Per-agent usage history (plan windows, tokens per turn/run, limit events): usage.mjs.
const usageLog = createUsageLog(DATA);
const users = createUsers({ dataDir: DATA, usageLog, agents: () => Object.keys(AGENTS) });
const credentials = createCredentials({ dataDir: DATA }); // each user's own service logins and keys (credentials.mjs)
// Chat (chat-mode.mjs): the plain chat at /chat, the only thing a "Chat only" account sees. A capped user's send is refused.
const chatMode = createChatMode({ dataDir: DATA, claudeBin: CLAUDE_BIN, env: CLAUDE_ENV, usageLog, isApiKey: (s) => API_KEY_SOURCES.has(s),
  models: () => modelCatalog('claude').models,
  refuse: (u, model) => {
    const b = users.capBlock(u.id, 'claude', model);
    return b && `You've reached your ${b.cap}% share of the ${b.label} weekly limit.${b.resetsAt ? ` It resets ${new Date(b.resetsAt * 1000).toUTCString().replace(/:\d\d GMT$/, ' UTC')}.` : ''} Ask your admin to raise it.`;
  } });
// A project's .env secrets go into its owner's Credentials by themselves (credentials.mjs importProject): after every
// commit sync and once at boot. Anything new or changed is mentioned in the project's main chat.
function saveProjectKeys(dir, { quiet = false } = {}) {
  try {
    const got = credentials.importProject(pathOwner(dir), dir, projectSecrets(dir));
    const cid = got.length && !quiet && mainChatId(dir);
    if (cid) emit(cid, { t: 'notice', text: `Saved ${got.length > 3 ? `${got.length} keys` : got.join(', ')} from the project's .env to Credentials.` });
  } catch (e) { console.error('[credentials] project keys not saved', dir, e.message); }
}
// A project logs its own schedules in .agent-orch/schedules.json (orchestrator syncScheduleFile): synced like the keys
// above, and what was added, changed, removed or refused is mentioned in the project's main chat.
function saveProjectSchedules(dir, { quiet = false } = {}) {
  try {
    const r = orch?.syncScheduleFile(dir);
    const cid = r && !quiet && mainChatId(dir);
    if (!cid) return;
    const lines = [['Scheduled', r.added], ['Updated the schedule', r.updated], ['Removed the schedule', r.removed]]
      .filter(([, l]) => l.length).map(([w, l]) => `${w} ${l.join(', ')}.`);
    if (lines.length) emit(cid, { t: 'notice', text: `${lines.join(' ')} See Schedules in the sidebar.` });
    if (r.errors.length) emit(cid, { t: 'notice', text: `Not scheduled: ${r.errors.join('; ')}` });
  } catch (e) { console.error('[schedules] project schedules not synced', dir, e.message); }
}
try { usageLog.compact(); } catch (e) { console.error('[usage] compact failed', e); }
// Every agent's latest plan-limit check (usage.mjs createLimitStore): only when the owner presses refresh on the usage
// card, for that one agent (each check can start a CLI). Claude goes through refreshUsage (it also feeds the sidebar);
// codex reads its newest rollout (agents.mjs fetchLimits). Readings land in usageLog and feed each connection's health.
const limitStore = createLimitStore({ file: path.join(DATA, 'limits.json'), ids: Object.keys(AGENTS), usageLog,
  log: (m) => console.log(`[limits] ${m}`),
  fetch: async (id) => {
    if (id !== 'claude') return fetchLimits(id);
    if (!AGENTS.claude.loggedIn()) return fetchLimits(id);
    if (!claudeAuth.checkedAt) await refreshClaudeAuth(); // at boot, before refreshUsage can tell it's a subscription
    await refreshUsage();
    return usage.available && !usage.error ? { ...limitStore.get('claude'), error: null }
      : { source: AGENTS.claude.limitSource, exposed: true, error: usage.error || 'Plan limits unavailable' };
  },
  onChange: () => { try { const list = connList(); for (const ws of allClients) send(ws, { t: 'connections', connections: list }); } catch {} } });
const MINUTE_FILE = path.join(METRICS_DIR, 'minutes.jsonl');

function loadSeries(file, keepMs) {
  const cutoff = Date.now() - keepMs;
  return parseJsonl(readText(file)).filter((s) => s.t > cutoff);
}
function rewriteSeries(file, rows) {
  fs.writeFileSync(file + '.tmp', rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''));
  fs.renameSync(file + '.tmp', file);
}
const raw = loadSeries(RAW_FILE, RAW_KEEP_MS);
const minutes = loadSeries(MINUTE_FILE, MINUTE_KEEP_MS);
const history = raw; // latest sample is history[history.length - 1]

function average(rows, t) {
  const out = { t };
  for (const f of METRIC_FIELDS) out[f] = round(rows.reduce((a, r) => a + (r[f] || 0), 0) / rows.length, f);
  return out;
}
const round = (v, f) => (['rx', 'tx', 'dr', 'dw'].includes(f) ? Math.round(v) : Math.round(v * 10) / 10);

let prev = null;
let minuteStart = Math.floor(Date.now() / 60e3) * 60e3;
function sample() {
  const now = Date.now();
  const cur = { t: now, cpu: cpuTimes(), net: netTotals(), io: diskIo() };
  if (prev) {
    const dt = (now - prev.t) / 1000;
    const dTotal = cur.cpu.total - prev.cpu.total || 1;
    const mem = memInfo();
    const s = {
      t: now,
      cpu: Math.max(0, 100 * (1 - (cur.cpu.idle - prev.cpu.idle) / dTotal)),
      steal: 100 * (cur.cpu.steal - prev.cpu.steal) / dTotal,
      iowait: 100 * (cur.cpu.iowait - prev.cpu.iowait) / dTotal,
      mem: 100 * (1 - mem.MemAvailable / mem.MemTotal),
      rx: Math.max(0, (cur.net.rx - prev.net.rx) / dt),
      tx: Math.max(0, (cur.net.tx - prev.net.tx) / dt),
      dr: Math.max(0, (cur.io.r - prev.io.r) / dt),
      dw: Math.max(0, (cur.io.w - prev.io.w) / dt),
    };
    for (const f of METRIC_FIELDS) s[f] = round(s[f], f);
    raw.push(s);
    fs.appendFile(RAW_FILE, JSON.stringify(s) + '\n', () => {});
    // Roll the finished minute up into one averaged point.
    const m = Math.floor(now / 60e3) * 60e3;
    if (m > minuteStart) {
      const rows = raw.filter((r) => r.t >= minuteStart && r.t < m);
      if (rows.length) {
        const avg = average(rows, minuteStart);
        minutes.push(avg);
        fs.appendFile(MINUTE_FILE, JSON.stringify(avg) + '\n', () => {});
      }
      minuteStart = m;
    }
  }
  prev = cur;
}
// Trim both files hourly so they only hold what is kept.
setInterval(() => {
  const now = Date.now();
  while (raw.length && raw[0].t < now - RAW_KEEP_MS) raw.shift();
  while (minutes.length && minutes[0].t < now - MINUTE_KEEP_MS) minutes.shift();
  rewriteSeries(RAW_FILE, raw);
  rewriteSeries(MINUTE_FILE, minutes);
}, 3600e3);
sample();
setInterval(() => { sample(); pushMetrics(); }, SAMPLE_MS);

// Chart data for a time range, averaged down to at most ~480 points.
const RANGES = { '15m': 15 * 60e3, '1h': 3600e3, '6h': 6 * 3600e3, '24h': 24 * 3600e3, '7d': 7 * 864e5, all: 0 };
function historyFor(rangeKey) {
  const now = Date.now();
  const rangeMs = RANGES[rangeKey] ?? RANGES['1h'];
  const earliest = Math.min(minutes[0]?.t ?? now, raw[0]?.t ?? now);
  const start = rangeMs ? now - rangeMs : earliest;
  // Use the 3 s samples whenever they cover the range; otherwise the minute averages plus the current minute.
  // (Minute points are stamped at the start of their minute, so allow a minute of slack.)
  const useRaw = (rangeMs && rangeMs <= RAW_KEEP_MS) || (raw.length && start >= raw[0].t - 60e3 - SAMPLE_MS);
  const src = useRaw
    ? raw.filter((r) => r.t >= start)
    : [...minutes.filter((r) => r.t >= start), ...raw.filter((r) => r.t >= (minutes[minutes.length - 1]?.t ?? 0) + 60e3)];
  const bucketMs = Math.max(SAMPLE_MS, Math.ceil((now - start) / 480 / 1000) * 1000);
  const points = [];
  let bucket = [], bStart = null;
  for (const r of src) {
    const b = Math.floor(r.t / bucketMs) * bucketMs;
    if (bStart !== null && b !== bStart) { points.push(average(bucket, bucket[bucket.length - 1].t)); bucket = []; }
    bStart = b;
    bucket.push(r);
  }
  if (bucket.length) points.push(average(bucket, bucket[bucket.length - 1].t));
  return { range: rangeKey, start, end: now, bucketMs, sampleMs: SAMPLE_MS, earliest, points };
}

// Every client gets each 3 s sample (sidebar card); clients with the server window open
// also get the full snapshot.
function pushMetrics() {
  const last = history[history.length - 1];
  if (!last) return;
  const tick = JSON.stringify({ t: 'mtick', s: last });
  for (const ws of allClients) if (ws.readyState === 1) ws.send(tick);
  const subs = [...allClients].filter((ws) => ws.metricsSub);
  if (subs.length) {
    metrics(Infinity).then((d) => {
      const msg = JSON.stringify({ t: 'mdetail', d });
      for (const ws of subs) if (ws.readyState === 1) ws.send(msg);
    }).catch(() => {});
  }
}

// ---------- Claude plan usage (5-hour and weekly limits) ----------
// Uses the data behind Claude Code's /usage screen. It is a control call to the CLI and uses
// no model tokens. The SDK marks it experimental, so every field is read defensively.
let usage = { available: false, updatedAt: 0 };
let usageRun = null;
// One long-lived probe answers every check (a fresh one would start a Claude CLI process each time); it is closed
// after a failed check and whenever auto-refresh stops.
let usageProbe = null, usageFails = 0, usageTriedAt = 0;
const usageProbeQuery = () => (usageProbe ||= query({
  prompt: (async function* idle() { await new Promise(() => {}); })(),
  options: { pathToClaudeCodeExecutable: CLAUDE_BIN, env: CLAUDE_ENV, cwd: WORKSPACE, spawnClaudeCodeProcess: claudeHelperSpawn },
}));
function closeUsageProbe() { try { usageProbe?.close(); } catch {} usageProbe = null; }
// One check at a time: callers during a check wait for its answer (the limit store reads `usage` afterwards).
function refreshUsage(liveQuery) { return (usageRun ||= refreshUsageNow(liveQuery).finally(() => { usageRun = null; })); }
async function refreshUsageNow(liveQuery) {
  if (!onSubscription()) {
    usage = { available: false, updatedAt: Date.now() };
    for (const ws of allClients) send(ws, { t: 'usage', usage });
    return;
  }
  try {
    const q = liveQuery || usageProbeQuery();
    const u = await Promise.race([
      q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }),
      new Promise((_, rej) => setTimeout(() => rej(new Error('timed out')), 20000)),
    ]);
    const rl = u.rate_limits || {};
    const win = (w) => (w && w.utilization != null ? { pct: w.utilization, resetsAt: w.resets_at } : null);
    usage = {
      available: !!u.rate_limits_available,
      plan: u.subscription_type || claudeAuth.plan,
      session: win(rl.five_hour),
      weekly: win(rl.seven_day),
      weeklyOpus: win(rl.seven_day_opus),
      weeklySonnet: win(rl.seven_day_sonnet),
      models: (rl.model_scoped || []).filter((m) => m.utilization != null).map((m) => ({ name: m.display_name, pct: m.utilization, resetsAt: m.resets_at })),
      extraUsage: rl.extra_usage ? !!rl.extra_usage.is_enabled : null,
      breakdown: Array.isArray(rl.seven_day_breakdown?.rows) ? rl.seven_day_breakdown.rows.map((r) => ({ name: r.display_name, pct: r.percent })) : null,
      updatedAt: Date.now(),
      readAt: Date.now(), // a failed refresh moves updatedAt but not this: the numbers are still this old
    };
    const windows = claudeWindows(rl);
    for (const w of windows) usageLog.window('claude', w.window, w.pct, w.resetsAt);
    if (usage.available) limitStore.note('claude', { windows, at: usage.updatedAt });
    usageFails = 0;
  } catch (e) {
    usage = { ...usage, error: String(e?.message || e), updatedAt: Date.now() };
    usageFails++;
    if (!liveQuery) closeUsageProbe(); // a stuck or dead probe: the next check starts a new one
  }
  for (const ws of allClients) send(ws, { t: 'usage', usage });
}
// Auto-refresh: every 5 s while a browser is connected; with none, once a minute only while the orchestrator's Claude
// is at its limit (so a reset or a plan upgrade is seen and queued tasks start); otherwise off, and the probe closes.
// Failures back off (15 s, 30 s, … up to 5 min). Test and preflight copies (CW_NO_ORCHESTRATOR=1) never poll.
const USAGE_POLL_MS = 5000, USAGE_IDLE_POLL_MS = 60e3;
if (process.env.CW_NO_ORCHESTRATOR !== '1') setInterval(() => { // NO_ORCH is declared further down
  const watching = allClients.size > 0;
  if (usageRun) return;
  // Nobody watching and Claude not at its limit: stop at once (the limit check reads the DB, so only then).
  if (!onSubscription() || (!watching && !orch?.stateView().blockedUntil)) { if (usageProbe) closeUsageProbe(); return; }
  const due = Math.max(watching ? USAGE_POLL_MS : USAGE_IDLE_POLL_MS, usageFails ? Math.min(300e3, 15e3 * 2 ** (usageFails - 1)) : 0);
  if (Date.now() - usageTriedAt < due - 250) return;
  usageTriedAt = Date.now();
  refreshUsage().catch((e) => console.error('[usage] refresh failed', e));
}, 1000).unref?.();
// Until the first check answers, the card shows the last saved reading.
{
  const saved = limitStore.get('claude'), find = (id) => saved?.windows?.find((w) => w.window === id);
  const win = (w) => w && { pct: w.pct, resetsAt: w.resetsAt ? new Date(w.resetsAt * 1000).toISOString() : null };
  if (saved?.at && find('five_hour')) usage = { available: true, session: win(find('five_hour')), weekly: win(find('seven_day')), updatedAt: saved.at, readAt: saved.at };
}
refreshClaudeAuth().catch((e) => console.error('[auth] refresh failed', e));

let instance = null;
fetch('http://169.254.169.254/opc/v2/instance/', { headers: { Authorization: 'Bearer Oracle' }, signal: AbortSignal.timeout(3000) })
  .then((r) => r.json())
  .then((d) => {
    instance = {
      shape: d.shape, region: d.canonicalRegionName || d.region, ad: d.availabilityDomain,
      ocpus: d.shapeConfig?.ocpus, memoryGB: d.shapeConfig?.memoryInGBs, bandwidthGbps: d.shapeConfig?.networkingBandwidthInGbps,
    };
  })
  .catch(() => {});

const slowCache = { at: 0, top: [], services: [] };
async function slowMetrics() {
  if (Date.now() - slowCache.at < 1900) return slowCache;
  const [ps, svc] = await Promise.all([
    run('ps', ['-eo', 'pid,comm,%cpu,rss', '--sort=-%cpu', '--no-headers']),
    run('systemctl', ['is-active', 'agent-orch', 'agent-orch-shell', 'caddy']),
  ]);
  slowCache.top = ps.trim().split('\n').slice(0, 8).map((l) => {
    const [pid, comm, cpu, rss] = l.trim().split(/\s+/);
    return { pid: Number(pid), name: comm, cpu: Number(cpu), rss: Number(rss) * 1024 };
  });
  const names = ['Web app', 'Terminal', 'HTTPS proxy'];
  slowCache.services = svc.trim().split('\n').map((s, i) => ({ name: names[i], active: s.trim() === 'active' }));
  slowCache.at = Date.now();
  return slowCache;
}

async function metrics(since) {
  const mem = memInfo();
  const disk = fs.statfsSync('/');
  const [load1, load5, load15, procs] = readText('/proc/loadavg').split(' ');
  const [running, total] = (procs || '0/0').split('/').map(Number);
  const cpuLine = readText('/proc/cpuinfo');
  const net = netTotals();
  const slow = await slowMetrics();
  return {
    device: DEVICE_NAME,
    instance,
    os: (readText('/etc/os-release').match(/^PRETTY_NAME="?([^"\n]+)/m) || [])[1] || os.type(),
    kernel: os.release(),
    arch: os.arch(),
    uptime: Number(readText('/proc/uptime').split(' ')[0]),
    cpu: {
      cores: os.cpus().length,
      model: os.cpus()[0]?.model && os.cpus()[0].model !== 'unknown' ? os.cpus()[0].model : (cpuLine.match(/CPU part\s*:\s*0xd0c/) ? 'Arm Neoverse-N1' : os.arch()),
      load: [load1, load5, load15].map(Number),
    },
    procs: { running, total },
    mem: {
      total: mem.MemTotal, available: mem.MemAvailable, used: mem.MemTotal - mem.MemAvailable,
      cached: (mem.Cached || 0) + (mem.Buffers || 0), swapTotal: mem.SwapTotal, swapUsed: mem.SwapTotal - mem.SwapFree,
    },
    disk: { total: disk.blocks * disk.bsize, free: disk.bavail * disk.bsize, used: (disk.blocks - disk.bfree) * disk.bsize },
    net: { iface: net.iface, rxTotal: net.rx, txTotal: net.tx },
    sensors: { temps: temperatures(), energyAvailable: prev?.energy != null },
    services: slow.services,
    top: slow.top,
    claude: { loggedIn: claudeAuth.loggedIn, authMethod: claudeAuth.authMethod, plan: claudeAuth.plan, subscription: onSubscription() },
    history: since === Infinity ? [] : history.filter((h) => h.t > since).slice(-200),
  };
}

// ---------- live Claude runtimes ----------
const runtimes = new Map(); // convo id -> { q, push, busy, pending: Map }
// Slash commands (names, no '/') the Claude SDK's init reported: per chat, and per folder for a chat there that hasn't run
// yet. Only what the SDK said, in memory (the next init refreshes it); codex chats get none.
const slashCmds = { chat: new Map(), folder: new Map() };
const chatCommands = (c) => (chatAgent(c) === 'claude' ? slashCmds.chat.get(c.id) || slashCmds.folder.get(c.cwd) || [] : []);
const subscribers = new Map(); // convo id -> Set<ws>
const allClients = new Set();

// ---------- Skills, MCP servers, subagents and personas (extensions.mjs; Settings → Skills & connectors) ----------
const ext = createExtensions({ dataDir: DATA, relayBase: `http://127.0.0.1:${PORT}` });
// Connector sign-ins (connectors.mjs): the OAuth flow, the relay runs reach them through, and the Claude account's own.
const connectors = createConnectors({ dataDir: DATA, ext, log: (m) => console.log(`[connectors] ${m}`),
  onChange: () => { for (const ws of allClients) send(ws, { t: 'ext', kind: 'mcp' }); },
  listAccount: async () => {
    const r = await runHelper(CLAUDE_BIN, ['mcp', 'list'], { env: CLAUDE_ENV, cwd: os.tmpdir(), timeoutMs: 45_000 });
    if (r.error || r.timedOut || r.code) throw new Error(r.error?.message || (r.timedOut ? 'Claude Code took too long to answer' : r.stderr.trim().split('\n').pop() || `Claude Code exited (${r.code})`));
    return r.stdout;
  } });
ext.setMcpInfo(connectors.info);
ext.onChange((kind) => { if (kind === 'mcp') connectors.prune(); });

// ---------- Live previews (previews.mjs): https://<slug>.<domain> per project, served from its main tree via Caddy ----------
// Status changes reach every client as the chats' `preview` field plus {t:'previews'} (the Live previews manager refetches).
let previewPush = null;
// A test or preflight boot (CW_DATA_DIR elsewhere: rolling.mjs preflight, README's test servers) has its own empty previews
// list: it must never rewrite the live /etc/caddy include (that dropped every live preview until the next real boot), so
// its Caddy files live in its data dir and sudo/caddy/systemctl are skipped.
const sandboxCaddy = DATA !== path.join(ROOT, 'data') && !process.env.CW_REAL_CADDY && {
  caddyfile: path.join(DATA, 'Caddyfile'), includeFile: path.join(DATA, 'agent-orch-previews.caddy'),
  exec: async (cmd, args) => {
    if (cmd === 'sudo' && args[0] === 'install') fs.copyFileSync(args.at(-2), args.at(-1));
    return { code: 0, stdout: '', stderr: '' };
  },
  tlsProbe: async () => true, // no real Caddy behind a test instance, so no certificate to wait for
};
if (sandboxCaddy && !fs.existsSync(sandboxCaddy.caddyfile)) { try { fs.copyFileSync('/etc/caddy/Caddyfile', sandboxCaddy.caddyfile); } catch {} } // the owner's sites stay taken
const storage = createStorage({ appRoot: ROOT, dataDir: DATA, workspace: WORKSPACE, projects: () => convos.map((c) => c.cwd).filter(Boolean), served: () => previews.list().map((v) => v.dir) });
const previews = createPreviews({ dataDir: DATA, forbid: [ROOT], ...sandboxCaddy, log: (m) => console.log(`[previews] ${m}`),
  onChange: () => {
    clearTimeout(previewPush);
    previewPush = setTimeout(() => { broadcastConvos(); for (const ws of allClients) send(ws, { t: 'previews' }); }, 150);
  },
  // A moved address rewrote the project's own files (previews.mjs rewriteHost): commit and push them, unless a chat there is
  // mid-turn (its own commit after the reply takes them).
  onMove: async (dir, { to, files }) => {
    if (convos.some((x) => x.cwd === dir && chatBusy(x))) return;
    await syncGit(dir, `Live preview moved to https://${to} (${files.length} file${files.length === 1 ? '' : 's'} updated)`);
  } });
// The line every agent working on the project gets (chat, planner and task runs). Agents publish a project themselves
// through bin/preview.mjs (owner, 2026-10-24: "give projects the ability to create their own live previews and give me the
// link directly"), never by hand: before that they had added their own Caddy site blocks (agla-station/pakdo.greygoose.baby).
const PREVIEW_CMD = `node ${path.join(ROOT, 'bin', 'preview.mjs')}`;
const PUBLISH_RULE = `Publish only through that command: don't add or change domains, subdomains or Caddy site blocks (/etc/caddy) yourself, and don't start services or tunnels to serve it publicly.`;
// The owner's standing design rule (2026-10-21), sent with every chat, planner and task run at every rigor level: low-rigor
// runs had been shipping gradient blue/purple UIs.
const DESIGN_RULE = 'Design (the owner\'s standing rule for every chat, plan and task, at every rigor level): unless the owner says otherwise or gives references, any UI you build or change looks the way Apple would make it, following Apple\'s Human Interface Guidelines with a Swiss (International Typographic Style) sensibility. Keep it minimal and classy: neutral surfaces (white or off-white, near-black in dark mode), greys and hairline separators, with at most one restrained accent colour. No gradients, no blue-purple or neon palettes, no glows, heavy shadows or emoji decoration. Use the system font stack (-apple-system, SF Pro, system-ui) and a clear type scale where size and weight carry the hierarchy, not colour. Lay it out on a strict grid with generous whitespace, left-aligned text, consistent 4/8px spacing and modest corner radii. Support light and dark mode, 44pt touch targets, safe areas and WCAG AA contrast. For detail, read the apple-design skill (~/.claude/skills/apple-design/SKILL.md) when it is installed. Low rigor means less process (fewer tests and edge cases), never weaker visual design. Don\'t restyle a whole existing app unasked, but bring whatever you touch in line.';
const previewNote = (dir) => {
  if (path.resolve(dir || '/') === ROOT) return "Live preview: none (agent-orch can't preview its own folder: it would boot a second server). Don't add domains, subdomains or Caddy site blocks for it.";
  const v = previews.view(dir);
  return v ? `Live preview: ${v.url} (served from this project's main branch, redeployed after each commit/merge; web apps must listen on process.env.PORT and should read their own address from process.env.PREVIEW_URL rather than hard-code it, static sites need an index.html or a build script that outputs dist/). It is the project's public address: give the owner this link whenever they'd want to look at it. \`${PREVIEW_CMD} --logs\` shows its last log lines and \`--restart\` redeploys it. ${PUBLISH_RULE}`
    : `Live preview: none yet. When the owner wants to see or use the project online, or you've built a website or web app worth showing, publish it yourself instead of asking the owner to deploy it: run \`${PREVIEW_CMD} [name]\` in the project folder (name = the subdomain, default the folder name). It prints the https link: put that link in your reply. It serves the main branch and redeploys after each commit/merge, so commit first; web apps must listen on process.env.PORT, static sites need an index.html or a build script that outputs dist/. ${PUBLISH_RULE}`;
};
// bin/preview.mjs → POST /api/agent/preview: the project folder holding `dir` (a task worktree resolves to its main tree
// in the script) gets an address, `<name or folder>.<default domain>` (-2…-9 when taken); one it already has is kept.
// action 'logs' | 'restart' work on the existing one.
const AGENT_KEY = crypto.randomBytes(24).toString('hex'); // this boot's key, in <DATA>/agent-api.json (mode 600)
async function agentPreview({ dir, name, action } = {}) {
  const abs = path.resolve(String(dir || '/'));
  const cwd = [...new Set(convos.map((c) => c.cwd))].filter((c) => c && (abs === c || abs.startsWith(c + path.sep))).sort((a, b) => b.length - a.length)[0];
  if (!cwd) return [404, { error: `${abs} isn't in an agent-orch project folder.` }];
  const cur = previews.view(cwd);
  if (action === 'logs' || action === 'restart') {
    if (!cur) return [404, { error: "This project has no live preview yet: run the command without --logs/--restart to publish it." }];
    if (action === 'logs') return [200, { ok: true, preview: cur, text: previews.logs(cwd) || '' }];
    previews.restart(cwd);
    return [200, { ok: true, preview: cur }];
  }
  if (cur) return [200, { ok: true, preview: cur, existed: true }];
  const r = await autoAddress(cwd, name, {});
  return r.error ? [400, r] : [200, { ok: true, preview: previews.view(cwd) }];
}
// A first address for a project: `<name or folder>.<default domain>`, -2…-9 when taken.
async function autoAddress(cwd, name, opts) {
  const base = normalizeSlug(name || path.basename(cwd));
  let error = 'No free address.';
  for (let i = 1; i <= 9; i++) {
    const slug = i === 1 ? base : `${base.slice(0, 37)}-${i}`, c = previews.check(slug, cwd, null);
    if (c.ok) return previews.set(cwd, slug, null, opts);
    error = c.error;
    if (!/^Taken by|^Already used|reserved/.test(c.error)) break;
  }
  return { error };
}
// Deploying from another machine (deploy.mjs): what it needs from projects, chats and git. Tokens are the admin's; a project
// made this way is the admin's too, with its own chat and private GitHub repo like any other. agent-orch's own folder is never a target.
const deployDirs = () => [...new Set(convos.map((c) => c.cwd))].filter((d) => d && path.resolve(d) !== ROOT);
function newDeployProject(key, dir) {
  const c = { id: crypto.randomUUID(), owner: ADMIN_ID, title: path.basename(dir), cwd: dir, mode: 'bypassPermissions', model: '', createdAt: Date.now(), updatedAt: Date.now(), deployName: key, deployed: Date.now() };
  convos.unshift(c);
  saveConvos();
  broadcastConvos();
  return setupRepo(c);
}
const deployApi = createDeployApi({ dataDir: DATA, previews, log: (m) => console.log(`[deploy] ${m}`), ops: {
  list: deployDirs,
  // By the name it was deployed under, else its folder's name.
  find: (key) => convos.find((c) => c.deployName === key && path.resolve(c.cwd) !== ROOT)?.cwd || deployDirs().find((d) => normalizeSlug(path.basename(d)) === key) || null,
  findRepo(spec) {
    const r = parseRepoSpec(spec), key = (r?.full || r?.url || '').toLowerCase();
    return key ? convos.find((c) => c.repo?.full?.toLowerCase() === key && fs.existsSync(c.cwd) && path.resolve(c.cwd) !== ROOT)?.cwd || null : null;
  },
  isDeployed: (dir) => convos.some((c) => c.cwd === dir && c.deployed),
  markDeployed(dir, key) {
    const c = findConvo(mainChatId(dir));
    if (c && (!c.deployed || c.deployName !== key)) { c.deployed = Date.now(); c.deployName = key; saveConvos(); }
  },
  busy: (dir) => convos.some((c) => c.cwd === dir && chatBusy(c)),
  async create(key) { const dir = uniqueProjectDir(key); fs.mkdirSync(dir, { recursive: true }); await newDeployProject(key, dir); return dir; },
  async clone(spec, key) {
    if (!gh.status().linked && !(await gh.refresh()).linked) throw new Error('GitHub isn\'t linked on this server yet.');
    const dir = uniqueProjectDir(key);
    await gh.clone(spec, dir);
    await newDeployProject(key, dir);
    return dir;
  },
  lock: (dir, fn) => (orch ? orch.withRepo(dir, fn) : fn()),
  pull: (dir) => gh.pull(dir),
  commit: (dir, message) => syncGit(dir, message),
  autoAddress,
  notify(dir, text) { const id = mainChatId(dir); if (id) emit(id, { t: 'notice', text }); },
} });
setMcpSource((agent, run) => ext.mcpRun(agent, run)); // every runAgentCli run (tasks, planner, non-Claude chats) reads the list as it starts
ext.onChange((kind) => { for (const ws of allClients) send(ws, { t: 'ext', kind }); });
// A chat's persona as its system-prompt block (null: none, or deleted), and the MCP servers Claude chats get.
const personaOf = (convo) => ext.personaPrompt(convo.persona);
// Web Push to the owner's home-screen app (push.mjs): VAPID keys and subscribed devices under DATA.
const push = createPush({ dataDir: DATA, log: (m) => console.log(`[push] ${m}`) });
// At most one push per tag per minute, so a flapping event can't buzz the phone over and over.
const PUSH_TAG_MS = 60_000, PERM_PUSH_MS = 15_000;
const pushedAt = new Map(); // tag -> last send (ms)
function notify(n) {
  const t = Date.now(), key = n.tag || '';
  if (t - (pushedAt.get(key) || 0) < PUSH_TAG_MS) return;
  pushedAt.set(key, t);
  for (const [k, at] of pushedAt) if (t - at >= PUSH_TAG_MS) pushedAt.delete(k);
  return push.send(n);
}
const mcpSet = () => JSON.stringify(ext.mcpFor('claude'));

// Every message to a browser passes forClient: a non-admin only gets their own chats' and projects' events.
function send(ws, msg) {
  if (ws.readyState !== 1) return;
  const m = forClient(ws, msg);
  if (m) ws.send(JSON.stringify(m));
}
function broadcast(cid, msg) { for (const ws of subscribers.get(cid) || []) send(ws, { cid, ...msg }); }
function broadcastConvos() {
  const list = convos.map(publicConvo);
  for (const ws of allClients) send(ws, { t: 'convos', convos: list });
}
function emit(cid, ev) {
  if (!findConvo(cid)) return; // deleted while its session was winding down
  const stamped = { ...ev, ts: Date.now() };
  appendLog(cid, stamped);
  let bytes = null;
  try { bytes = fs.statSync(logPath(cid)).size; } catch {}
  broadcast(cid, bytes == null ? stamped : { ...stamped, mark: logMark(cid, bytes) });
}

// ---------- Orchestrator Mode (agent-orch) ----------
// CW_NO_ORCHESTRATOR=1 (preflight against a copy of real data): the DB is opened and migrated, but nothing runs or pushes.
const NO_ORCH = process.env.CW_NO_ORCHESTRATOR === '1';
const orch = process.argv[2] === 'set-password' ? null : createOrchestrator({
  // CPU-only work slots from its cores, plus reserved slots for controller-only work.
  config: { agentSlots: 'auto' },
  query,
  claudeBin: CLAUDE_BIN,
  claudeEnv: CLAUDE_ENV,
  dataDir: DATA,
  // The usage card's /usage reading, in the shape pacing expects (fractions, epoch seconds).
  usageLog,
  // Approvals, failed tasks, review checkpoints and waiting events reach the owner's phone (orchestrator.mjs notifyOwner).
  notify: (n) => notify(n),
  getLimits: () => {
    if (!usage.available) return [];
    const observed = (usage.readAt || usage.updatedAt) / 1000;
    const row = (type, w) => w && { limit_type: type, status: w.pct >= 100 ? 'rejected' : 'allowed', utilization: w.pct / 100,
      resets_at: w.resetsAt ? Date.parse(w.resetsAt) / 1000 : null, observed_at: observed };
    return [row('five_hour', usage.session), row('seven_day', usage.weekly)].filter(Boolean);
  },
  onSubscription: () => onSubscription(),
  emitChat: (cid, ev, { persist = true } = {}) => (persist ? emit(cid, ev) : broadcast(cid, ev)),
  broadcast: (msg) => { for (const ws of allClients) send(ws, msg); },
  convoExists: (cid) => !!findConvo(cid),
  convoMode: (cid) => { const c = findConvo(cid); return c ? c.mode || 'default' : null; },
  convoFallbacks: (cid) => findConvo(cid)?.fallbacks ?? null,
  // Read at every task session boundary: tasks follow the chat's live effort, never a snapshot.
  convoEffort: (cid) => findConvo(cid)?.effort ?? null,
  // The chat's persona (extensions.mjs) as a system-prompt block, appended to its project's planner and task runs.
  convoPersona: (cid) => { const c = findConvo(cid); return [ext.personaPrompt(c?.persona), c && previewNote(c.cwd), DESIGN_RULE].filter(Boolean).join('\n\n'); },
  refreshUsage: () => refreshUsage().catch((e) => console.error('[usage] refresh failed', e)),
  onCommit: (dir) => syncGit(dir).catch((e) => console.error('[github] sync failed', dir, e)),
  projectReady: (dir) => gh.status().linked && !!convos.find((c) => c.cwd === dir)?.repo,
  projectArchived: (dir) => convos.some((c) => c.cwd === dir && c.archived), // no reflection: see PATCH /api/convos/:id
  chatDirs: () => convos.map((c) => c.cwd), // retention.mjs sweeps old screenshots in each
  projectUser: (dir) => (dir ? pathOwner(dir) : null),
  userCap: (dir, agent, model) => users.capBlock(pathOwner(dir), agent, model),
  disabled: NO_ORCH,
  reap: () => resources.reap({ reason: 'low memory' }),
});
if (orch && !NO_ORCH) setInterval(() => autoRestartCheck().catch((e) => console.error('[restart] auto check failed', e)), Number(process.env.AGENT_ORCH_RESTART_POLL_MS) || 60e3);

// ---------- GitHub protocol ----------
// Every project is a private GitHub repo; every finished task and chat reply is pushed.
// A push that origin's diverged main stopped (github.mjs never forces) needs the owner: it buzzes the phone.
const gh = createGitHub({ env: CLAUDE_ENV, log: (m) => console.log(`[github] ${m}`),
  alert: (dir, error) => notify({ title: 'Push to GitHub stopped', body: `${path.basename(dir)}: ${error}`, tag: 'push-diverged', url: '/' }) });
// Users' own GitHub accounts (github-users.mjs): a connected user's new projects get their repo there. A change reloads
// that user's account in their open browsers ({t:'me'}: /api/me carries `github`).
const ghUsers = createGitHubUsers({ dataDir: DATA, env: CLAUDE_ENV, log: (m) => console.log(`[github] ${m}`),
  onChange: (uid) => { for (const ws of allClients) if (ws.user?.id === uid) send(ws, { t: 'me' }); } });
// The GitHub a folder's new repo is made in: its owner's own when they connected one, else the admin's (the server's).
const ghOf = (dir) => ghUsers.gh(pathOwner(dir)) || gh;
// ---------- Sign-in connections (agent CLIs + GitHub), driven from the web UI ----------
// Each agent's models, discovered from its CLI (models.mjs); clients refetch /api/agents on {t:'models'}.
const modelStore = createModelStore({ file: path.join(DATA, 'models.json'), log: (m) => console.log(`[models] ${m}`),
  stamp: (id) => binStamp(AGENTS[id]?.bin), // a CLI update rediscovers that agent's models within the hour
  // New lists can change a connection's state too.
  onChange: () => { const list = connList(); for (const ws of allClients) { send(ws, { t: 'models' }); send(ws, { t: 'connections', connections: list }); } } });
modelStore.start().catch((e) => console.error('[models] discovery failed', e));
// A sign-in or sign-out re-checks the login and rediscovers that agent's models (in the background).
const signInChanged = (id) => () => { clearLoginCache(); modelStore.refresh([id]).catch(() => {}); };
// health: the compact status each Connections row shows (health.mjs), from the cached model and limit checks.
const agentEntry = (a, extra = {}) => ({ id: a.id, label: a.label, installed: () => a.available(), signedIn: () => a.loggedIn(), envFilter: a.envFilter, afterChange: signInChanged(a.id),
  health: (st) => healthRow(a.id, { ...st, version: st.installed ? agentVersion(a.id) : null, models: modelCatalog(a.id), limits: limitStore.get(a.id) }), ...extra });
// The head's Claude and Codex sign-ins, shared with its worker machines so none of them signs in (agent-share.mjs); set
// once the cluster hub exists. Codex needs nothing extra; Claude needs one long-lived token, made here once.
let agentShare = null;
const connections = createConnections({
  // Its own tmux socket: a test server on this machine must never clear the live server's sign-in in progress.
  tmux: tmuxRunnerFor(loginSocketFor(DATA, path.join(ROOT, 'data'))),
  log: (m) => console.log(`[connections] ${m}`),
  entries: [
    agentEntry(AGENTS.claude, { spec: SPECS.claude, account: () => AGENTS.claude.account() }),
    { id: 'claude-machines', label: 'Claude for your machines', installed: () => !!agentShare && AGENTS.claude.available(),
      signedIn: () => !!agentShare?.hasClaude(), envFilter: AGENTS.claude.envFilter,
      spec: { ...SPECS.claudeShare, logoutWarning: 'Your worker machines stop running Claude until you share it again. Codex stays shared.' },
      onCapture: (token) => { const r = agentShare.setClaudeToken(token); if (r.error) throw new Error(r.error); },
      logout: async () => agentShare.setClaudeToken(null),
      ui: { on: 'Shared with your machines', off: 'Not shared with your machines yet',
        connect: 'Share with machines', disconnect: 'Stop sharing' } },
    agentEntry(AGENTS.codex, { spec: SPECS.codex, account: () => codexAccount() }),
    { id: 'github', label: 'GitHub', installed: () => onPath('gh'), signedIn: () => gh.status().linked, account: () => gh.status().login,
      spec: SPECS.github, afterChange: () => gh.refresh() },
  ],
  onChange: () => { const list = connList(); for (const ws of allClients) send(ws, { t: 'connections', connections: list }); },
});
// Remote sign-in on worker machines (remote-login.mjs); set once the cluster hub exists. The controller's own rows carry
// `sharedWith`: the other machines signed in to the same account (they share one set of limits).
let remoteLogins = null;
const connList = () => (remoteLogins ? remoteLogins.annotate(connections.list()) : connections.list());

// Resource analyzer + reaper (resources.mjs). AGENT_ORCH_REAPER=on|dry|off; test instances (CW_DATA_DIR) only dry-run.
const resources = createResources({
  dataDir: DATA,
  mode: process.env.AGENT_ORCH_REAPER || (NO_ORCH || !orch ? 'off' : process.env.CW_DATA_DIR ? 'dry' : 'on'),
  isActive: (o) => (o.kind === 'task' ? !!orch?.isRunning(o.id) : runtimes.has(o.id) || agentTurns.has(o.id) || chatMode.isLive(o.id)),
  loginActive: () => connections.active(),
  log: (message, level = 'info') => { if (orch) orch.logEvent(message, { level }); else console.log(`[resources] ${message}`); },
});
if (orch) resources.start();

// Cluster (cluster.mjs, BRIEF goal 11): node registry in the orchestrator DB + the worker hub at WS_PATH. The controller
// is node 'controller'; its capacity comes from /proc. CW_CLUSTER_HEARTBEAT_MS shortens liveness in tests. Worker health:
// telemetry series in <DATA>/metrics/nodes, and the version check against this checkout's origin/main
// (AGENT_ORCH_OUTDATED_COMMITS: how far behind a worker may fall before it updates itself once idle).
let localCpus = null; // the controller's last /proc/stat reading, for its CPU % per core
const cluster = orch && createCluster({
  dbFile: path.join(DATA, 'orchestrator', 'agent-orch.db'),
  heartbeatMs: Number(process.env.CW_CLUSTER_HEARTBEAT_MS) || undefined,
  metricsDir: path.join(DATA, 'metrics', 'nodes'),
  repoDir: ROOT,
  outdatedAfter: Number(process.env.AGENT_ORCH_OUTDATED_COMMITS) || undefined,
  local: () => {
    const sys = readSystem(), swapUsed = sys.swapTotal ? (sys.swapTotal - (sys.swapFree || 0)) / sys.swapTotal : 0;
    const cpu = localCpus && cpuPercent(localCpus, sys.cpus);
    localCpus = sys.cpus;
    let disk = null;
    try { const f = fs.statfsSync(DATA); disk = { path: DATA, free: f.bavail * f.bsize, total: f.blocks * f.bsize }; } catch {}
    return {
      inventory: { cores: os.cpus().length, mem: os.totalmem(),
        agents: Object.values(AGENTS).map((a) => { const installed = !!a.available(); return { id: a.id, installed, signedIn: installed && !!a.loggedIn() }; }) },
      resources: { memAvailable: sys.memAvailable ?? os.freemem(), load: sys.load, ...(sys.psi != null ? { psi: sys.psi } : {}), swapUsedPct: Math.round(swapUsed * 1000) / 10, at: Date.now(),
        ...(cpu?.length ? { cpu } : {}), ...(disk ? { disk } : {}) },
    };
  },
  ext, // workers run with this machine's skills, subagents and MCP servers (the extension bundle)
  log: (m) => console.log(`[cluster] ${m}`),
  onChange: (kind) => (kind === 'resources' ? resourcesPush() : clusterPush()),
  // An auto-drain or a worker's self-update: in the event log, and a warning also as a toast in every open app.
  onNotice: ({ node, level, text }) => {
    orch?.logEvent(text, { level: level === 'warn' ? 'warn' : 'info' });
    if (level === 'warn') for (const ws of allClients) send(ws, { t: 'cluster', kind: 'notice', node, text });
  },
  // Update all: the workers are done and the head is behind: a rolling restart now (preflight first, head runs paused).
  onRolloutDone: () => { rolling.restartNow('update all'); },
});
// 'cluster' pushes: the UI re-reads GET /api/cluster/nodes. A worker's periodic CPU/RAM reading ({kind: 'resources'},
// only the Machines view cares) goes out at most every 5 s.
function clusterPush(kind) { for (const ws of allClients) send(ws, kind ? { t: 'cluster', kind } : { t: 'cluster' }); }
let resourcesTimer = null;
function resourcesPush() { resourcesTimer ??= setTimeout(() => { resourcesTimer = null; clusterPush('resources'); }, 5000); }
// Personas travel in each job's system text; everything else is announced to the workers as it changes.
if (cluster) ext.onChange((kind) => { if (kind !== 'personas') cluster.syncExt(); });
// The scheduler places work on online workers through the hub (orchestrator.mjs `place`/`runRemote`).
if (cluster && !NO_ORCH) orch.attachCluster(cluster);
// Workers clone and push each project through here (GIT_PATH), with their node token; this head then pushes to GitHub.
const clusterGit = cluster && createClusterGit({ node: cluster.tokenNode, repo: orch.gitRepo, pushable: orch.pushableTasks, log: (m) => console.log(`[cluster-git] ${m}`) });
// Workers get the head's Claude token and Codex sign-in when they connect and whenever either changes; a worker whose
// Codex copy refreshed itself sends it back and the head keeps the newest (agent-share.mjs).
if (cluster) {
  agentShare = createAgentShare({ dataDir: DATA, send: (id, frame) => cluster.send(id, frame), targets: shareTargets(cluster),
    log: (m) => console.log(`[share] ${m}`),
    onChange: () => { const list = connList(); for (const ws of allClients) send(ws, { t: 'connections', connections: list }); } });
  wireAgentShare(cluster, agentShare, (m) => console.log(`[share] ${m}`));
}
// The owner's live browser views (Browser sheet, task drawers): profiles on this server or on workers (browser-view.mjs).
const browserViews = createBrowserViews({ cluster: () => cluster || null, tasks: () => orch?.browserTasks() || [], send: (ws, m) => send(ws, m),
  log: (m) => console.log(`[browser] ${m}`), failed: orch?.browserFailed });
orch?.attachBrowserViews(browserViews);
if (cluster) cluster.onMessage((id, msg) => browserViews.onCluster(id, msg));
if (cluster) remoteLogins = createRemoteLogins({ cluster, local: () => connections.list(),
  onChange: (node) => { const list = remoteLogins.list(node); for (const ws of allClients) send(ws, { t: 'connections', node, connections: list }); } });

// convo.repo mirrors the folder's real `origin` (a stale copy survives repo moves); cleared when there is none.
async function refreshRepo(convo) {
  if (!fs.existsSync(convo.cwd)) return false;
  const repo = await gh.remoteOf(convo.cwd);
  if (repo?.full === convo.repo?.full && repo?.url === convo.repo?.url) return false;
  if (repo) convo.repo = repo; else delete convo.repo;
  return true;
}
async function refreshAllRepos() {
  const changed = (await Promise.all(convos.map(refreshRepo))).some(Boolean);
  if (!changed) return;
  saveConvos();
  broadcastConvos();
  orch?.refreshProjects();
}
async function setupRepo(convo) {
  try {
    await refreshRepo(convo);
    convo.repo = await ghOf(convo.cwd).ensureRepo(convo.cwd);
    convo.git = { ...(convo.git || {}), error: null };
  } catch (e) {
    convo.git = { ...(convo.git || {}), error: e.message };
  }
  shareRepoState(convo);
  saveConvos();
  broadcastConvos();
  orch?.refreshProjects();
}
// One sync per folder at a time (a rewind waits for the running one). Resolves the new commit's sha, or null.
const gitSyncs = new Map(); // folder -> its latest syncGit promise
const syncGit = (dir, message) => queueGit(dir, () => syncGitNow(dir, message));
function queueGit(dir, job) {
  const p = (gitSyncs.get(dir) || Promise.resolve()).catch(() => {}).then(job);
  gitSyncs.set(dir, p);
  p.finally(() => gitSyncs.get(dir) === p && gitSyncs.delete(dir)).catch(() => {});
  return p;
}
async function syncGitNow(dir, message) {
  const c = convos.find((x) => x.cwd === dir);
  if (!c || !fs.existsSync(dir)) return null;
  previews.redeploy(dir); // a no-op unless HEAD moved (or the folder changed what it serves)
  saveProjectKeys(dir);
  saveProjectSchedules(dir);
  const g = ghOf(dir);
  const r = message ? await g.commitAndPush(dir, message) : await g.push(dir);
  if (r.repo && r.repo.full !== c.repo?.full) { c.repo = r.repo; orch?.refreshProjects(); }
  // error (the chat's sticky 'not pushed') only once pushes have failed for 10 min or origin diverged; the queue retries a race.
  c.git = { pushedAt: r.ok ? Date.now() : c.git?.pushedAt || null, error: r.warn ? r.error : null, unpushed: r.ok ? 0 : await gh.unpushed(dir),
    checkedAt: c.git?.checkedAt || 0 };
  shareRepoState(c);
  saveConvos();
  broadcastConvos();
  return r.committed || null;
}
// A chat turn's commit goes into the chat's log as a 'commit' event (never shown): rewindChat undoes those after a prompt.
const chatSync = (cid, dir, message) => syncGit(dir, message)
  .then((sha) => { if (sha && findConvo(cid)) appendLog(cid, { t: 'commit', sha, ts: Date.now() }); })
  .catch((e) => console.error('[github] sync failed', dir, e));
// Opening a project after an hour (owner, 2026-10-13): GitHub is checked first and, when it has commits this folder lacks,
// they're pulled (github.mjs pull, under the orchestrator's git lock) before anything works there: a message sent meanwhile
// waits for it, and the folder's open chats show each step ({t:'gitpull'} frames; a pull or a conflict is also logged as a
// notice in the chat that asked). Skipped while a chat of the folder is mid-turn. c.git.checkedAt is the last good fetch.
const FRESH_MS = 60 * 60e3, FRESH_RETRY_MS = 5 * 60e3;
const freshening = new Map(); // folder -> { promise, state: 'checking'|'pulling', pulled }
function freshen(c) {
  const dir = c.cwd, cur = freshening.get(dir);
  if (cur) return cur.promise;
  if (!fs.existsSync(dir) || Date.now() - (c.git?.checkedAt || 0) < FRESH_MS) return Promise.resolve(); // no origin: pull says 0
  if (convos.some((x) => x.cwd === dir && chatBusy(x))) return Promise.resolve();
  const job = { state: 'checking', pulled: 0 };
  const show = () => { for (const x of convos) if (x.cwd === dir) broadcast(x.id, { t: 'gitpull', state: job.state, pulled: job.pulled }); };
  const pull = () => gh.pull(dir, { onBehind: (n) => { Object.assign(job, { state: 'pulling', pulled: n }); show(); } });
  job.promise = queueGit(dir, () => (orch ? orch.withRepo(dir, pull) : pull())).catch((e) => ({ ok: false, pulled: 0, error: String(e?.message || e) }))
    .then((r) => {
      c.git = { ...(c.git || {}), checkedAt: r.ok ? Date.now() : Date.now() - FRESH_MS + FRESH_RETRY_MS };
      shareRepoState(c);
      saveConvos();
      if (r.ok && r.pulled) {
        emit(c.id, { t: 'notice', text: `Pulled ${r.pulled} new commit${r.pulled > 1 ? 's' : ''} from GitHub${r.merged ? ' and merged them with this server\'s own' : ''}: the project is on the latest version.` });
        syncGit(dir).catch((e) => console.error('[github] sync failed', dir, e)); // pushes a merge commit; redeploys the preview
      } else if (!r.ok && r.pulled) emit(c.id, { t: 'error', text: `Couldn't pull the latest version from GitHub: ${r.error}` });
      else if (!r.ok) console.error('[github] pull failed', dir, r.error);
      job.state = r.ok ? 'done' : 'failed';
      show();
    }).finally(() => freshening.delete(dir));
  freshening.set(dir, job);
  show();
  return job.promise;
}
// Repo and push state belong to the folder: copy them onto the folder's other chats.
function shareRepoState(c) {
  for (const x of convos) {
    if (x === c || x.cwd !== c.cwd) continue;
    if (c.repo) x.repo = c.repo; else delete x.repo;
    if (c.git) x.git = c.git;
  }
}
// Anything that couldn't be pushed (offline, GitHub down, not linked yet) is retried.
if (!NO_ORCH) setInterval(async () => {
  try {
    const linked = new Map(); // github.mjs instance -> signed in (checked once a round)
    const seen = new Set();
    for (const c of convos) {
      if (seen.has(c.cwd) || !fs.existsSync(c.cwd)) continue;
      seen.add(c.cwd); // once per folder, however many chats it has
      const g = ghOf(c.cwd);
      if (!linked.has(g)) linked.set(g, g.status().linked || (await g.refresh()).linked);
      if (!linked.get(g)) continue;
      if (!c.repo) await setupRepo(c);
      else if (c.git?.error || (await gh.unpushed(c.cwd)) > 0) await syncGit(c.cwd);
    }
  } catch (e) { console.error('[github] retry failed', e); }
}, 3 * 60e3);
gh.refresh().then((s) => console.log(`[github] ${s.linked ? `linked as ${s.login}` : 'not linked'}`))
  .catch((e) => console.error('[github] refresh failed', e));

// ---------- messages sent while a reply is running (like Claude Code's own queue) ----------
// They wait in chatQueue, shown above the composer ({t:'queued', items}) with Send now, Edit and Remove, and enter the
// chat's log only when the agent gets them. A Claude chat hands them to the CLI at once (`claude: true`, uuid, priority
// 'next'): it reads them after the running step and says so by replaying the uuid (claudeTook); until then they can be
// withdrawn. The planner and Codex can't take a message mid-turn, so theirs go together as the next turn (takeWaiting).
// Send now interrupts the reply and sends that message first. Stop hands every waiting message back to the composer.
// Saved in <DATA>/chat-queue.json: what a restart or a dead session leaves is shown as not sent, and goes with the next
// message or its Send now.
const chatQueue = new Map(Object.entries(readJSON('chat-queue.json', {}))); // convo id -> [{id, text, files, claude?, uuid?, now?}]
const QUEUE_GRACE_MS = 5000;
const queueOf = (cid) => chatQueue.get(cid) || [];
const queueView = (cid) => queueOf(cid).map(({ id, text, files, now }) => ({ id, text, ...(files.length && { attachments: files.map(attachmentView) }), ...(now && { now }) }));
function setQueue(cid, items) {
  if (items.length) chatQueue.set(cid, items); else chatQueue.delete(cid);
  writeJSON('chat-queue.json', Object.fromEntries([...chatQueue].map(([k, v]) => [k, v.map(({ id, text, files }) => ({ id, text, files }))])));
  broadcast(cid, { t: 'queued', items: queueView(cid) });
}
const dropQueued = (cid, items) => { if (items.length) setQueue(cid, queueOf(cid).filter((x) => !items.includes(x))); };
function enqueue(convo, text, files, extra) {
  const it = { id: crypto.randomUUID(), text, files, ...extra };
  setQueue(convo.id, [...queueOf(convo.id), it]);
  return it;
}
// The next planner or Codex turn: the message being sent now, else everything waiting, logged as they go. null: none.
function takeWaiting(cid) {
  const all = queueOf(cid).filter((x) => !x.claude), now = all.filter((x) => x.now), go = now.length ? now : all;
  if (!go.length) return null;
  dropQueued(cid, go);
  for (const x of go) emit(cid, userEvent(x.text, x.files));
  return { text: go.map((x) => x.text + attachmentNote(x.files)).join('\n\n'), images: codexImages(go.flatMap((x) => x.files)) };
}
// Messages nothing is going to pick up any more (an ended session, a restart) go out in order, before a newer one.
function sendHeld(convo) {
  const held = queueOf(convo.id);
  dropQueued(convo.id, held);
  for (const x of held) sendUserMessage(convo, x.text, x.files).catch((e) => emit(convo.id, { t: 'error', text: String(e?.message || e) }));
}
// Takes messages back from the agent. → those really taken back; one Claude has already read stays and lands in the log.
async function withdraw(convo, items) {
  const rt = runtimes.get(convo.id);
  const got = await Promise.all(items.map(async (it) => {
    const { uuid } = it;
    if (uuid && rt && !(await rt.q.cancelAsyncMessage(uuid).catch(() => false))) return null;
    if (uuid && it.uuid === uuid) it.uuid = null;
    return queueOf(convo.id).includes(it) ? it : null;
  }));
  return got.filter(Boolean);
}
// Edit or Remove: → the message, or null when the agent already has it.
async function unqueue(convo, id) {
  const it = queueOf(convo.id).find((x) => x.id === id);
  if (!it || !(await withdraw(convo, [it])).length) return null;
  dropQueued(convo.id, [it]);
  settleBusy(convo);
  return it;
}
async function sendQueuedNow(convo, id) {
  const cid = convo.id, it = queueOf(cid).find((x) => x.id === id);
  if (!it || it.now) return;
  if (!chatBusy(convo)) { // left over: nothing to interrupt
    const capped = capRefusal(convo);
    if (capped) return emit(cid, { t: 'error', text: capped });
    dropQueued(cid, [it]);
    return sendUserMessage(convo, it.text, it.files);
  }
  if (it.claude && !(await withdraw(convo, [it])).length) return; // Claude is reading it this moment
  it.now = true;
  setQueue(cid, [it, ...queueOf(cid).filter((x) => x !== it)]);
  if (!it.claude) { if (planning.has(cid)) orch.abortPlan(cid); else agentTurns.get(cid)?.abort(); return; }
  const rt = runtimes.get(cid);
  if (!rt) return;
  // The others come back too, so this one is first; then all go in again behind the interrupt.
  const others = withdraw(convo, queueOf(cid).filter((x) => x.claude && x !== it)), stopped = interruptClaude(convo, rt);
  const again = [it, ...await others];
  await stopped;
  if (runtimes.get(cid) !== rt) return;
  for (const x of again) if (queueOf(cid).includes(x)) giveClaude(rt, x);
}
// Stop: everything waiting goes back to the composer of the browser that asked, never lost and never sent behind it.
async function stopReply(convo, ws) {
  const cid = convo.id, rt = runtimes.get(cid), waiting = queueOf(cid);
  const free = waiting.filter((x) => !x.uuid), given = withdraw(convo, waiting.filter((x) => x.uuid));
  dropQueued(cid, free);
  if (planning.has(cid)) orch.abortPlan(cid);
  else if (agentTurns.has(cid)) agentTurns.get(cid).abort();
  else if (rt) { interruptClaude(convo, rt); emit(cid, { t: 'notice', text: 'Interrupted' }); }
  const back = await given;
  dropQueued(cid, back);
  settleBusy(convo);
  const items = waiting.filter((x) => free.includes(x) || back.includes(x));
  if (items.length) send(ws, { t: 'unqueued', cid, items: items.map(({ text, files }) => ({ text, attachments: files.map(attachmentView) })) });
}
function interruptClaude(convo, rt) {
  for (const [pid, p] of rt.pending) {
    p.resolve({ behavior: 'deny', message: 'Interrupted by user', interrupt: true });
    broadcast(convo.id, { t: 'perm_done', pid, decision: 'cancelled' });
  }
  rt.pending.clear();
  rt.stopped = !rt.idle;
  return rt.q.interrupt().catch(() => {});
}
function giveClaude(rt, it) {
  it.uuid = crypto.randomUUID();
  rt.push(claudeMessage(it.text + attachmentNote(it.files), it.files, { uuid: it.uuid, priority: it.now ? 'now' : 'next' }));
}
function claudeTook(convo, rt, uuid) {
  const it = uuid && queueOf(convo.id).find((x) => x.uuid === uuid);
  if (!it) return;
  rt.idle = false;
  rt.lastUserText = it.text;
  emit(convo.id, userEvent(it.text, it.files));
  dropQueued(convo.id, [it]);
}
// A Claude chat is done once its turn has ended and nothing it was given is still waiting (that starts the next turn).
function settleBusy(convo) {
  const rt = runtimes.get(convo.id);
  if (!rt?.busy || !rt.idle || queueOf(convo.id).some((x) => x.claude)) return;
  rt.busy = false;
  broadcast(convo.id, { t: 'busy', busy: false });
  broadcastConvos();
}

// One planner turn at a time per chat, so two never run on the same planner session at once.
async function orchestratorTurn(convo, text, files = []) {
  if (planning.has(convo.id)) return enqueue(convo, text, files);
  emit(convo.id, userEvent(text, files));
  text = takeMergedRecap(convo) + text + attachmentNote(files); // the planner (and the tasks it writes) use the files by path
  planning.add(convo.id);
  broadcast(convo.id, { t: 'busy', busy: true });
  broadcastConvos();
  try {
    for (let next = text; next;) {
      await orch.planTurn(convo, next);
      if (!findConvo(convo.id)) break; // deleted mid-plan: don't re-plan (and reactivate) its project
      next = takeWaiting(convo.id)?.text;
    }
  } catch (e) {
    emit(convo.id, { t: 'error', text: `Orchestrator error: ${e?.message || e}` });
  } finally {
    planning.delete(convo.id);
    if (findConvo(convo.id)) { convo.updatedAt = Date.now(); saveConvos(); }
    broadcast(convo.id, { t: 'busy', busy: false });
    broadcastConvos();
  }
}

function inputQueue() {
  const queue = [];
  let wake = null;
  return {
    push(msg) { queue.push(msg); wake?.(); },
    async *iterate() {
      for (;;) {
        while (queue.length) yield queue.shift();
        await new Promise((r) => (wake = r));
        wake = null;
      }
    },
  };
}

function toolResultText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((b) => (b.type === 'text' ? b.text : b.type === 'image' ? '[image]' : b.type === 'tool_reference' ? `Loaded tool ${b.tool_name}` : '')).join('\n');
  }
  return content == null ? '' : JSON.stringify(content);
}
const clip = (s, n = 30000) => (s.length > n ? s.slice(0, n) + `\n… (${s.length - n} more characters)` : s);

function startRuntime(convo) {
  const input = inputQueue();
  // What the session starts with; a change to either restarts it at the next message (sendUserMessage).
  const rt = { push: input.push, busy: false, idle: true, pending: new Map(), q: null, persona: personaOf(convo), mcp: ext.mcpRun('claude'), mcpSet: mcpSet() };

  // No chat asks before acting (owner, 2026-11-29). Full access still sends the calls Claude Code thinks risky (rm -rf,
  // kill, sudo, files outside the project) here, so they are allowed at once. Only Claude's questions and, in Plan mode,
  // the plan itself (and anything Claude tries before it's approved) reach the owner.
  const canUseTool = (toolName, toolInput, { signal, suggestions }) =>
    toolName !== 'AskUserQuestion' && toolName !== 'ExitPlanMode' && convo.mode !== 'plan'
      ? Promise.resolve({ behavior: 'allow', updatedInput: toolInput }) :
    new Promise((resolve) => {
      const pid = crypto.randomUUID();
      const req = { pid, tool: toolName, input: toolInput, canAlways: !!suggestions?.length };
      // A push only if nobody answers within 15 s: an owner watching the chat gets no duplicate.
      const pushTimer = setTimeout(() => {
        if (rt.pending.has(pid)) notify({ title: 'Claude needs permission', body: `${convo.title}: ${toolName}`, tag: `perm-${convo.id}`, url: `/#${convo.id}` });
      }, PERM_PUSH_MS);
      pushTimer.unref?.();
      rt.pending.set(pid, { req, resolve, toolInput, suggestions, pushTimer });
      broadcast(convo.id, { t: 'perm', ...req });
      signal?.addEventListener('abort', () => {
        if (rt.pending.delete(pid)) broadcast(convo.id, { t: 'perm_done', pid, decision: 'cancelled' });
      });
    });

  rt.q = query({
    prompt: input.iterate(),
    options: {
      cwd: convo.cwd,
      resume: convo.sessionId || undefined,
      model: convo.model || undefined,
      ...(chatEffort(convo) && { effort: chatEffort(convo) }),
      permissionMode: sdkMode(convo.mode),
      // Lets the mode picker switch to "Bypass" later without restarting the session.
      allowDangerouslySkipPermissions: true,
      includePartialMessages: true,
      systemPrompt: { type: 'preset', preset: 'claude_code', append: chatSystemAppend(convo) },
      extraArgs: { 'replay-user-messages': null, ...(rt.mcp && { 'mcp-config': rt.mcp }) }, // replays: when a queued message is read (claudeTook)
      pathToClaudeCodeExecutable: CLAUDE_BIN,
      env: withOwner(CLAUDE_ENV, 'chat', convo.id),
      canUseTool,
      stderr: (d) => process.stderr.write(`[claude ${convo.id.slice(0, 8)}] ${d}`),
    },
  });

  // A retired runtime's slot may already hold its replacement, which it must not delete or speak for (AUDIT #3).
  const owned = () => !rt.retired && runtimes.get(convo.id) === rt;
  (async () => {
    try {
      for await (const m of rt.q) if (!rt.retired) handleMessage(convo, rt, m);
      if (owned()) emit(convo.id, { t: 'error', text: 'Claude session ended. Send a message to resume it.' });
    } catch (err) {
      if (owned()) emit(convo.id, { t: 'error', text: String(err?.message || err) });
    } finally {
      for (const [pid, p] of rt.pending) p.resolve({ behavior: 'deny', message: 'Session closed' });
      if (!owned()) return;
      runtimes.delete(convo.id);
      releaseQueue(convo.id);
      broadcast(convo.id, { t: 'busy', busy: false });
      broadcastConvos();
    }
  })().catch((e) => console.error('[chat] runtime loop failed', convo.id, e));

  runtimes.set(convo.id, rt);
  return rt;
}

// The session that had these messages is gone: they are kept, shown as not sent.
function releaseQueue(cid) {
  if (queueOf(cid).length) setQueue(cid, queueOf(cid).map(({ id, text, files }) => ({ id, text, files })));
}

function handleMessage(convo, rt, m) {
  const cid = convo.id;
  if (m.session_id && convo.sessionId !== m.session_id) {
    convo.sessionId = m.session_id;
    saveConvos();
  }
  switch (m.type) {
    case 'system':
      if (m.subtype === 'init') {
        rt.idle = false; // a turn starts
        console.log(`[claude ${cid.slice(0, 8)}] init apiKeySource=${m.apiKeySource} model=${m.model}`);
        if (API_KEY_SOURCES.has(m.apiKeySource)) {
          emit(cid, { t: 'error', text: `Stopped: Claude was about to use an API key (${m.apiKeySource}), which bills API credits. Sign in with your Claude subscription in the Terminal (/login) instead.` });
          rt.q.close();
          break;
        }
        const commands = Array.isArray(m.slash_commands) ? [...new Set(m.slash_commands.map((x) => String(x).replace(/^\//, '')).filter(Boolean))] : [];
        slashCmds.chat.set(cid, commands);
        slashCmds.folder.set(convo.cwd, commands);
        broadcast(cid, { t: 'init', model: m.model, cwd: m.cwd, mode: m.permissionMode, commands });
      }
      break;
    case 'stream_event': {
      const e = m.event;
      if (!m.parent_tool_use_id && e?.type === 'content_block_delta' && e.delta?.type === 'text_delta') {
        broadcast(cid, { t: 'delta', text: e.delta.text });
      }
      break;
    }
    case 'assistant':
      // Context size of the latest model call: what the next call will have to read again.
      if (!m.parent_tool_use_id && m.message?.usage) {
        const u = m.message.usage;
        convo.ctxTokens = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
      }
      for (const b of m.message?.content || []) {
        const sub = !!m.parent_tool_use_id;
        if (b.type === 'text' && b.text.trim()) emit(cid, { t: 'text', text: b.text, sub });
        else if (b.type === 'tool_use') emit(cid, { t: 'tool_use', id: b.id, name: b.name, input: b.input, sub });
      }
      if (m.error) emit(cid, { t: 'error', text: authHint(m.error) });
      if (m.error === 'rate_limit') usageLog.limitHit('claude', null);
      break;
    case 'user': {
      if (m.isReplay) { claudeTook(convo, rt, m.uuid); break; }
      const content = m.message?.content;
      if (Array.isArray(content)) {
        for (const b of content) {
          if (b.type === 'tool_result') {
            emit(cid, { t: 'tool_result', id: b.tool_use_id, text: clip(toolResultText(b.content)), isError: !!b.is_error });
            rt.media ||= mediaCollector(DATA, convo.cwd);
            for (const img of toolResultImages(b.content)) { const ev = rt.media.image(img); if (ev) emit(cid, { t: 'image', ...ev, tool: b.tool_use_id }); }
            emitShots(cid, rt.media);
          }
        }
      }
      break;
    }
    case 'result': {
      rt.idle = true;
      const stopped = rt.stopped;
      rt.stopped = false;
      if (rt.media) emitShots(cid, rt.media);
      usageLog.tokens('claude', m.usage, 'chat', cid, { user: chatOwner(convo), model: chatModel(convo) });
      if (m.subtype === 'success' && !m.is_error) usageLog.limitCleared('claude');
      emit(cid, {
        t: 'result',
        ok: m.subtype === 'success' && !m.is_error,
        text: m.subtype === 'success' || stopped ? '' : m.subtype, // the owner's own interrupt is no error
        // total_cost_usd is only an API-price estimate; on a subscription nothing is billed, so it isn't shown.
        ms: m.duration_ms,
        turns: m.num_turns,
      });
      convo.updatedAt = Date.now();
      saveConvos();
      settleBusy(convo);
      // A waiting message starts the next turn at once. If none starts, the CLI ran it without a replay: it was read.
      // (The result's queued_turn_count can't tell: it says 0 with one still waiting.)
      if (rt.busy) setTimeout(() => {
        if (runtimes.get(cid) !== rt || !rt.idle) return;
        for (const x of queueOf(cid).filter((q) => q.uuid)) claudeTook(convo, rt, x.uuid);
        rt.idle = true;
        settleBusy(convo);
      }, QUEUE_GRACE_MS).unref?.();
      // GitHub protocol: whatever this reply changed is committed and pushed.
      chatSync(cid, convo.cwd, `Chat: ${String(rt.lastUserText || 'update').replace(/\s+/g, ' ').slice(0, 72)}`);
      break;
    }
  }
}

// Screenshots the agent saved under .agent-orch/shots/ since the turn started (or the last check).
function emitShots(cid, media) { for (const img of media.shots()) emit(cid, { t: 'image', ...img }); }

function authHint(code) {
  if (code === 'authentication_failed') {
    return 'Claude Code is not signed in on this server. Switch to Terminal and finish signing in, then try again.';
  }
  if (code === 'rate_limit') {
    return 'You have hit your Claude Pro usage limit. It resets on its own and nothing extra is charged. Run /usage in the Terminal to see when.';
  }
  if (code === 'billing_error') {
    return 'Claude reported a billing problem with your account. Check claude.ai → Settings → Billing.';
  }
  return `Claude returned an error: ${code}`;
}

// ---------- non-Claude chats: one runAgentCli turn per message, its normalised events shown as chat events ----------
async function agentChatTurn(convo, text, files = []) {
  if (agentTurns.has(convo.id)) return enqueue(convo, text, files);
  emit(convo.id, userEvent(text, files));
  const msg = { text: takeMergedRecap(convo) + text + attachmentNote(files), images: codexImages(files) };
  const cid = convo.id;
  broadcast(cid, { t: 'busy', busy: true });
  for (let m = msg; m;) {
    const next = m.text;
    const agent = chatAgent(convo), a = AGENTS[agent], ac = new AbortController();
    // Only this chat's own agent's limit matters (never Claude's): while it's limited, say so and skip the turn.
    const lim = orch.limitResetFor(agent, convo.model);
    if (lim) {
      emit(cid, { t: 'error', until: lim.at, untilKnown: lim.known, text: `Not sent: ${lim.name} is at its usage limit${lim.known ? ' until {until}' : "; the reset time isn't known yet. Try again around {until}"}.` });
      emit(cid, { t: 'result', ok: false, text: 'rate_limited', ms: 0 });
      m = takeWaiting(cid);
      continue;
    }
    agentTurns.set(cid, ac);
    broadcastConvos();
    const started = Date.now();
    const media = mediaCollector(DATA, convo.cwd);
    const turn = async (resume) => {
      try {
        return await runAgentCli({
          agent, prompt: resume ? personaSwitch(convo, next) : next, images: m.images, cwd: convo.cwd, resume, model: convo.model || undefined, effort: convo.effort || undefined, signal: ac.signal, env: withOwner(CLAUDE_ENV, 'chat', cid),
          onSpawn: ({ pid, pgid }) => registerPid({ pid, pgid, kind: 'chat', id: cid }),
          systemAppend: resume ? undefined : chatSystemAppend(convo), autonomous: convo.mode !== 'plan',
          onEvent: (e) => {
            if (e.k === 'text') emit(cid, { t: 'text', text: e.text });
            else if (e.k === 'tool') emit(cid, { t: 'tool_use', id: e.id, name: e.name, input: e.input });
            else if (e.k === 'tool_result') { emit(cid, { t: 'tool_result', id: e.id, text: clip(e.text || ''), isError: !!e.isError }); emitShots(cid, media); }
            else if (e.k === 'image') { const img = media.image(e); if (img) emit(cid, { t: 'image', ...img, tool: e.tool }); }
          },
        });
      } catch (e) {
        return { outcome: 'error', text: String(e?.message || e), stderr: '' };
      }
    };
    // A session id only resumes on the agent that created it.
    const resume = convo.agentSession?.agent === agent ? convo.agentSession.id : null;
    let res = await turn(resume);
    // The session is gone (errorCode 'no_session' or Claude's text): forget it and retry once fresh.
    if (resume && isMissingSession(res)) {
      convo.agentSession = null;
      res = await turn(null);
    }
    if (res.sessionId) convo.agentSession = { agent, id: res.sessionId, persona: personaOf(convo) };
    emitShots(cid, media);
    usageLog.tokens(agent, res.usage, 'chat', cid, { user: chatOwner(convo), model: chatModel(convo) });
    usageLog.windows(agent, res.windows);
    orch.recordLimit(res, agent, convo.model); // blocks/unblocks only this agent (tasks routed to it follow) and logs usage history
    if (res.outcome === 'auth_error') emit(cid, { t: 'error', text: `${a.label} is not signed in on this server. ${a.login}.` });
    else if (res.outcome === 'rate_limited') emit(cid, { t: 'error', text: `${a.label} hit its ${res.limitType ? windowLabel(res.limitType) : 'usage'} limit${res.resetsAt ? '; it resets {until}' : ''}.`, ...(res.resetsAt && { until: res.resetsAt, untilKnown: true }) });
    else if (res.outcome === 'aborted') { if (!queueOf(cid).some((x) => x.now)) emit(cid, { t: 'notice', text: 'Interrupted' }); }
    else if (res.outcome !== 'ok') emit(cid, { t: 'error', text: `${a.label} failed: ${String(res.text || res.stderr || res.outcome).trim().slice(-600)}` });
    emit(cid, { t: 'result', ok: res.outcome === 'ok', text: ['ok', 'aborted'].includes(res.outcome) ? '' : res.outcome, ms: Date.now() - started, turns: res.numTurns });
    agentTurns.delete(cid);
    convo.updatedAt = Date.now();
    saveConvos();
    chatSync(cid, convo.cwd, `Chat: ${String(next).replace(/\s+/g, ' ').slice(0, 72)}`);
    m = takeWaiting(cid); // Stop has already handed what was waiting back to the composer
  }
  broadcast(cid, { t: 'busy', busy: false });
  broadcastConvos();
}

// files: attachments already placed in the project (uploads.mjs placeUploads). The log shows them with the owner's text;
// the agent gets the text plus where they are, and sees images directly (Claude: image blocks, Codex: -i).
const claudeMessage = (text, files, extra) => {
  const images = claudeImageBlocks(files);
  return { type: 'user', ...extra, message: { role: 'user', content: images.length ? [{ type: 'text', text }, ...images] : text }, parent_tool_use_id: null };
};
const userEvent = (text, files) => ({ t: 'user', text, ...(files?.length && { attachments: files.map(attachmentView) }) });
// hold: a message sent mid-reply is only queued (→ the item), for sendQueuedNow to put first.
async function sendUserMessage(convo, text, files = [], { hold = false } = {}) {
  // A non-Claude chat depends only on its own agent: no Claude sign-in or limit check.
  if (chatAgent(convo) !== 'claude') return convo.mode === 'orchestrator' ? orchestratorTurn(convo, text, files) : agentChatTurn(convo, text, files);
  if (!onSubscription()) await refreshClaudeAuth();
  if (!onSubscription()) {
    emit(convo.id, userEvent(text, files));
    emit(convo.id, {
      t: 'error',
      text: claudeAuth.loggedIn
        ? `Not sent: Claude Code is signed in with "${claudeAuth.authMethod}", not your Claude subscription. Run /login in the Terminal and choose your Claude account.`
        : 'Not sent: Claude Code is not signed in. Open the Terminal and sign in with your Claude account.',
    });
    return;
  }
  if (convo.mode === 'orchestrator') return orchestratorTurn(convo, text, files);
  // Mid-reply: Claude reads it after the running step, in the same session (never a fresh one, which would end the reply).
  const working = runtimes.get(convo.id);
  if (working?.busy) {
    const it = enqueue(convo, text, files, { claude: true });
    if (!hold) giveClaude(working, it);
    return it;
  }
  // Orchestrator-style context control: a session that has grown past the limit is retired, and the next
  // message starts a fresh one carrying the project memory (.agent-orch/) and a recap of the recent chat.
  const merged = takeMergedRecap(convo);
  let prompt = merged + text + attachmentNote(files);
  if (convo.sessionId && (convo.ctxTokens || 0) > CHAT_CONTEXT_LIMIT) {
    retireRuntime(runtimes, convo.id);
    const recap = chatRecap(convo.id);
    convo.sessionId = null;
    convo.ctxTokens = 0;
    emit(convo.id, { t: 'notice', text: 'This chat was getting long, so it continues in a fresh session with the project memory and a recap of the recent conversation. That keeps replies fast and uses less of your plan.' });
    prompt = `[This conversation continues from an earlier session in this project that grew too long. Recent conversation:]\n${recap}\n\n${merged || '[New message]\n'}${text}${attachmentNote(files)}`;
  }
  // A persona or MCP servers changed since the session started apply from the next message: a fresh runtime, same session.
  const live = runtimes.get(convo.id);
  if (live && (live.persona !== personaOf(convo) || live.mcpSet !== mcpSet())) retireRuntime(runtimes, convo.id);
  const rt = runtimes.get(convo.id) || startRuntime(convo);
  rt.lastUserText = text;
  rt.media = mediaCollector(DATA, convo.cwd);
  convo.updatedAt = Date.now();
  saveConvos();
  emit(convo.id, userEvent(text, files));
  Object.assign(rt, { busy: true, idle: false, stopped: false });
  broadcast(convo.id, { t: 'busy', busy: true });
  broadcastConvos();
  rt.push(claudeMessage(prompt, files));
}

const CHAT_CONTEXT_LIMIT = 120000; // tokens of context before a chat rolls over to a fresh session
function chatRecap(cid, budget = 6000) {
  const lines = [];
  let used = 0;
  for (const ev of readLog(cid).reverse()) {
    if (ev.t !== 'user' && !(ev.t === 'text' && !ev.sub)) continue;
    const line = `${ev.t === 'user' ? 'Owner' : 'Claude'}: ${String(ev.text).replace(/\s+/g, ' ').slice(0, 800)}`;
    if (used + line.length > budget) break;
    lines.unshift(line);
    used += line.length;
  }
  return lines.join('\n') || '(no earlier messages)';
}
// since: the mark of what this browser still has drawn (logMark); when only appends followed, just those are sent.
// ws.orchSent: projects whose tasks this connection already got; every change since reached it as an 'otask' frame.
function sendHistory(ws, convo, since) {
  const rt = runtimes.get(convo.id), file = logPath(convo.id), [boot, gen, bytes] = String(since || '').split('.');
  const tail = boot === LOG_BOOT && Number(gen) === (logGen.get(convo.id) || 0) && bytes ? logSince(file, Number(bytes)) : null;
  const { events, start, end } = tail || logWindow(file);
  send(ws, {
    t: 'history', cid: convo.id, events, ...(tail ? { since } : { start }), mark: logMark(convo.id, end), busy: chatBusy(convo), queued: queueView(convo.id),
    pending: rt ? [...rt.pending.values()].map((x) => x.req) : [],
    mode: convo.mode, agent: chatAgent(convo), model: convo.model, cwd: convo.cwd, commands: chatCommands(convo),
    orch: orch.convoSnapshot(convo, (pid) => { const had = ws.orchSent.has(pid); ws.orchSent.add(pid); return had; }),
  });
}
const chatBusy = (c) => !!runtimes.get(c.id)?.busy || planning.has(c.id) || agentTurns.has(c.id);
// Drops a chat (the caller saves and broadcasts): its session, queues and log go; the project's next oldest chat becomes its
// main chat; with none left, its background work pauses (the folder and tasks are kept) and its live preview address is freed.
function removeConvo(c, { keepPreview = false } = {}) {
  retireRuntime(runtimes, c.id);
  dropQueued(c.id, queueOf(c.id));
  agentTurns.get(c.id)?.abort();
  orch.abortPlan(c.id);
  const heir = convos.filter((x) => x.id !== c.id && x.cwd === c.cwd).sort((a, b) => a.createdAt - b.createdAt)[0];
  orch.detachConvo(c.id, heir?.id || null);
  if (!heir && !keepPreview) previews.remove(c.cwd).catch((e) => console.error('[previews] remove failed', c.cwd, e));
  convos = convos.filter((x) => x.id !== c.id);
  slashCmds.chat.delete(c.id);
  fs.rmSync(logPath(c.id), { force: true });
  logRewritten(c.id);
}
// The sidebar's Delete → whole project (DELETE /api/convos/:id {project: true, …}): every chat of the folder goes, plus
// what the owner ticked: `repo` deletes its GitHub repo (first, so a refusal changes nothing), `preview` frees its live
// preview address (else it keeps serving), `files` cancels its open tasks and schedules (orch.closeProject) and deletes
// the folder and its task worktrees. Never a folder outside home, home or ~/workspace itself, one holding agent-orch or
// another project's folder. → {ok, done} | {error}.
async function deleteProject(c, me, { files, repo, preview }) {
  const dir = c.cwd, done = [], tilde = (d) => d.replace(HOME, '~');
  if (files) {
    const real = (() => { try { return fs.realpathSync(dir); } catch { return path.resolve(dir); } })();
    const inside = (a, b) => a === b || a.startsWith(b + path.sep);
    if (!inside(real, HOME) || real === HOME || inside(WORKSPACE, real) || inside(ROOT, real) || inside(DATA, real) || path.relative(HOME, real).startsWith('.'))
      return { error: `${tilde(dir)} can't be deleted from here`, status: 400 };
    const nested = convos.find((x) => x.cwd !== dir && inside(path.resolve(x.cwd), real));
    if (nested) return { error: `${tilde(dir)} holds another project (${tilde(nested.cwd)}): delete that one first`, status: 409 };
  }
  if (repo && c.repo?.full) {
    const bound = await ghUsers.boundUser(dir); // a repo in a user's own GitHub is deleted as them
    if (!isAdmin(me) && bound !== me.id) return { error: 'Only the admin can delete GitHub repos', status: 403 };
    const r = await ((bound && ghUsers.gh(bound)) || gh).deleteRepo(c.repo.full);
    if (!r.ok) return { error: r.error, status: 502 };
    done.push(`GitHub repo ${c.repo.full}`);
  }
  const chats = convos.filter((x) => x.cwd === dir);
  for (const x of chats) removeConvo(x, { keepPreview: true });
  done.push(chats.length === 1 ? 'its chat' : `${chats.length} chats`);
  if (files) orch.closeProject(dir);
  if (preview && previews.view(dir)) { await previews.remove(dir).catch((e) => console.error('[previews] remove failed', dir, e)); done.push('live preview'); }
  if (files) {
    const wt = path.join(path.dirname(dir), '.agent-orch-worktrees'), prefix = `${path.basename(dir)}-task-`;
    try { for (const n of fs.readdirSync(wt)) if (n.startsWith(prefix)) fs.rmSync(path.join(wt, n), { recursive: true, force: true }); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
    done.push(`folder ${tilde(dir)}`);
  }
  console.log(`[delete] ${tilde(dir)}: ${done.join(', ')}`);
  return { ok: true, done };
}
// Merges chat `from` into `into` (its project's main chat; the caller saves and broadcasts). Its messages go into `into`'s
// log as one block where they began, between two notices, so both conversations stay readable; `into`'s agent session
// never saw them, so its next message carries a recap (takeMergedRecap). Then `from` is removed.
function mergeChat(from, into) {
  const theirs = readLog(from.id);
  if (theirs.length) {
    const mine = readLog(into.id), start = theirs[0].ts ?? from.createdAt, at = mine.findIndex((e) => (e.ts ?? 0) > start);
    mine.splice(at < 0 ? mine.length : at, 0, { t: 'notice', text: `Merged in from the chat "${from.title}"`, ts: start },
      ...theirs, { t: 'notice', text: `End of "${from.title}"`, ts: theirs.at(-1).ts ?? start });
    writeLog(into.id, mine);
    (into.mergedRecaps ??= []).push({ title: from.title, recap: chatRecap(from.id) });
  }
  into.updatedAt = Math.max(into.updatedAt, from.updatedAt);
  usageLog.mergeTotals('chat', from.id, into.id);
  removeConvo(from);
}
function writeLog(id, events) {
  fs.writeFileSync(logPath(id) + '.tmp', events.map((e) => JSON.stringify(e) + '\n').join(''));
  fs.renameSync(logPath(id) + '.tmp', logPath(id));
  logRewritten(id);
}
// Rewind and delete (owner, 2026-10-11), both only while the chat is idle; a prompt is its 'user' event's ts.
// Rewind: that prompt and everything after it leave the log, and with `code` the commits its turns made (the 'commit'
// events after it) are undone as one new commit (github.mjs revertCommits), which is pushed. The agent's session is
// dropped: the next message starts a fresh one with a recap of what's left (rewindRecap). Without `code` the commit
// events stay, so a later rewind to an earlier prompt still undoes them. → { text, attachments, reverted } | { status, error }
async function rewindChat(c, ts, code) {
  const log = readLog(c.id), at = log.findIndex((e) => e.t === 'user' && e.ts === ts);
  if (at < 0) return { status: 404, error: 'That message is no longer in this chat' };
  const prompt = log[at];
  let reverted = 0;
  if (code) {
    const other = convos.find((x) => x.cwd === c.cwd && x !== c && chatBusy(x));
    if (other) return { status: 409, error: `"${other.title}" is still working in this project: rewind the code when it has finished` };
    await gitSyncs.get(c.cwd)?.catch(() => {}); // this chat's last commit is recorded before we look
    const shas = readLog(c.id).slice(at).filter((e) => e.t === 'commit').map((e) => e.sha);
    if (shas.length) {
      const r = await gh.revertCommits(c.cwd, shas, `Rewind chat to before: ${String(prompt.text || 'a message').replace(/\s+/g, ' ').slice(0, 60)}`);
      if (!r.ok) return { status: 409, error: r.error };
      reverted = r.reverted;
      if (r.sha) syncGit(c.cwd).catch((e) => console.error('[github] sync failed', c.cwd, e));
    }
  }
  const now = readLog(c.id), cut = now.findIndex((e) => e.t === 'user' && e.ts === ts);
  writeLog(c.id, [...now.slice(0, cut), ...(code ? [] : now.slice(cut).filter((e) => e.t === 'commit'))]);
  forgetSession(c, reverted);
  return { text: prompt.text || '', attachments: prompt.attachments || [], reverted };
}
// Delete: the prompt and its reply (up to the next prompt) leave the log; files are untouched. The session keeps its
// context and is told to disregard it with the next message (or, after a rewind, the recap is simply rebuilt).
function deletePrompt(c, ts) {
  const log = readLog(c.id), at = log.findIndex((e) => e.t === 'user' && e.ts === ts);
  if (at < 0) return { status: 404, error: 'That message is no longer in this chat' };
  let end = log.findIndex((e, i) => i > at && e.t === 'user');
  if (end < 0) end = log.length;
  writeLog(c.id, [...log.slice(0, at), ...log.slice(at, end).filter((e) => e.t === 'commit'), ...log.slice(end)]);
  if (c.rewindRecap) c.rewindRecap = { ...c.rewindRecap, recap: chatRecap(c.id) };
  else (c.forgotten ??= []).push(String(log[at].text || '(attachments only)').replace(/\s+/g, ' ').slice(0, 300));
  saveConvos();
  return {};
}
// The chat's agent session (and an orchestrator chat's planner session) is dropped; its next message carries a recap.
function forgetSession(c, reverted = 0) {
  retireRuntime(runtimes, c.id);
  c.sessionId = null;
  c.ctxTokens = 0;
  c.agentSession = null;
  if (c.mode === 'orchestrator') orch.forgetPlanner(c.cwd);
  c.rewindRecap = { recap: chatRecap(c.id), reverted: (c.rewindRecap?.reverted || 0) + reverted };
  delete c.forgotten; // the fresh session never saw them
  delete c.mergedRecaps; // the recap covers them
  saveConvos();
}
// What the agent is told, once, before the next message after a merge, rewind or delete.
function takeMergedRecap(convo) {
  const list = convo.mergedRecaps || [], rw = convo.rewindRecap, gone = convo.forgotten || [];
  if (!list.length && !rw && !gone.length) return '';
  delete convo.mergedRecaps;
  delete convo.rewindRecap;
  delete convo.forgotten;
  saveConvos();
  return (rw ? `[The owner rewound this conversation to an earlier point${rw.reverted ? ' and undid the code changes made after it' : ''}, so it continues in a fresh session. The conversation so far:]\n${rw.recap}\n\n` : '')
    + gone.map((t) => `[The owner deleted one of their earlier messages from this conversation: "${t}". Disregard it and your reply to it.]\n\n`).join('')
    + list.map((m) => `[The owner merged another chat of this project, "${m.title}", into this one. Its conversation:]\n${m.recap}\n\n`).join('') + '[New message]\n';
}
// A resumed non-Claude session got its system text (and persona) only when it started: a persona picked since is
// told to it with the next message.
function personaSwitch(convo, text) {
  const now = personaOf(convo);
  if ((convo.agentSession?.persona ?? null) === now) return text;
  return `${now ? `[The owner switched this chat's persona.]\n${now}` : "[The owner cleared this chat's persona: stop following the earlier one.]"}\n\n[Message]\n${text}`;
}
// Every chat session starts knowing the project's durable memory, shared with the orchestrator, and the chat's persona.
function chatSystemAppend(convo) {
  orch.initMemory(convo.cwd);
  const mem = orch.readMemory(convo.cwd), persona = personaOf(convo), live = previewNote(convo.cwd);
  return `This project keeps durable memory in .agent-orch/, shared with the project's orchestrator:
- .agent-orch/BRIEF.md: what the project is, its goals and definition of done
- .agent-orch/CONTEXT.md: architecture, conventions, decisions, gotchas
When you learn a durable fact a future session needs, update .agent-orch/CONTEXT.md in a line or two (edit existing lines; it is not a log).
After each of your replies, changes are committed and pushed to the project's GitHub repo automatically, so don't run git commit or git push yourself.
This is the owner's disposable server and you have full access: run any command without asking, and install whatever you need (passwordless sudo, e.g. \`sudo apt-get install -y …\`, plus npm and pip).
Keep API keys, tokens and passwords in a .env file in this folder (or one folder down), never in committed files: after each reply, agent-orch saves them into the owner's Credentials sheet for this project automatically.
When the owner asks for something to run on a schedule (every day at 9, hourly, …), log it in .agent-orch/schedules.json and agent-orch's server runs it at those times, even when no chat is open (don't set up crontab, systemd timers or sleep loops yourself). The file is a JSON list of {"title", "cron" (5 fields: minute hour day month weekday), "command" (a bash command run in this folder with its .env loaded; no agent, no plan usage) or "prompt" (an agent task, only for work that needs judgement), "tz" (optional; default ${orch?.ownerTz?.() || 'UTC'}, the owner's), "enabled" (optional)}. After your reply it is applied by title: add, edit or remove an entry to change that schedule.
${SHOT_HINT}${live ? `\n${live}` : ''}
${DESIGN_RULE}

Current .agent-orch/BRIEF.md:
${mem.brief || '(empty)'}

Current .agent-orch/CONTEXT.md:
${mem.context || '(empty)'}${persona ? `\n\n${persona}` : ''}`;
}

function answerPermission(convo, msg) {
  const rt = runtimes.get(convo.id);
  const p = rt?.pending.get(msg.pid);
  if (!p) return;
  rt.pending.delete(msg.pid);
  clearTimeout(p.pushTimer);
  const { toolInput, suggestions } = p;
  let decision = msg.decision;
  if (decision === 'deny') {
    p.resolve({ behavior: 'deny', message: msg.message || 'The user declined this action.' });
  } else if (p.req.tool === 'AskUserQuestion') {
    p.resolve({ behavior: 'allow', updatedInput: { ...toolInput, answers: msg.answers || {} } });
    decision = 'answered';
  } else {
    const result = { behavior: 'allow', updatedInput: toolInput };
    if (decision === 'always' && suggestions?.length) result.updatedPermissions = suggestions;
    p.resolve(result);
    if (p.req.tool === 'ExitPlanMode') {
      const mode = MODES.includes(msg.nextMode) && msg.nextMode !== 'plan' ? msg.nextMode : 'bypassPermissions';
      convo.mode = mode;
      saveConvos();
      rt.q.setPermissionMode(sdkMode(mode)).catch(() => {});
      broadcast(convo.id, { t: 'mode', mode });
    }
  }
  emit(convo.id, { t: 'perm_done', pid: msg.pid, tool: p.req.tool, input: p.req.input, decision, answers: msg.answers });
}

// ---------- terminals ----------
const tmux = (args) => new Promise((resolve) => execFile('tmux', args, { timeout: 5000 }, (err, out) => resolve(err ? '' : out)));
async function listTerminals() {
  const out = await tmux(['list-sessions', '-F', '#{session_name}|#{session_created}|#{session_attached}']);
  return out.trim().split('\n').filter(Boolean).map((l) => {
    const [name, created, attached] = l.split('|');
    return { name, created: Number(created), attached: Number(attached) > 0 };
  }).filter((t) => /^[A-Za-z0-9_-]{1,32}$/.test(t.name)).sort((a, b) => a.created - b.created);
}

// ---------- HTTP ----------
const MIME = { '.mp3': 'audio/mpeg', '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.webmanifest': 'application/manifest+json' };
const VENDOR = {
  '/vendor/marked.js': 'node_modules/marked/lib/marked.umd.js',
  '/vendor/purify.js': 'node_modules/dompurify/dist/purify.min.js',
};

function serveFile(res, file, extraHeaders = {}) {
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache', ...extraHeaders });
    res.end(buf);
  });
}
function json(res, code, body, headers = {}) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}
// Settles on every path: an oversized, malformed or aborted body rejects with an HttpError the server wrapper answers.
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const SOUND_FILE = path.join(DATA, 'sounds', 'task-done.mp3'), MAX_SOUND_BYTES = 2 * 1024 * 1024;
const sounds = createSounds(DATA);
// ID3 tag, or an MPEG audio frame sync (11 set bits).
const isMp3 = (b) => b.length > 3 && (b.subarray(0, 3).toString('latin1') === 'ID3' || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0));
function readRaw(req, max) {
  return new Promise((resolve, reject) => {
    const chunks = []; let n = 0, done = false;
    req.on('data', (c) => {
      if (done) return;
      n += c.length;
      if (n > max) { done = true; req.pause(); reject(new HttpError(413, `File too large (max ${max / 1024 / 1024} MB)`)); return; }
      chunks.push(c);
    });
    req.on('end', () => { if (!done) { done = true; resolve(Buffer.concat(chunks)); } });
    req.on('error', (e) => { if (!done) { done = true; reject(e); } });
  });
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '', done = false;
    const fail = (e) => { if (!done) { done = true; reject(e); } };
    req.on('data', (c) => {
      if (done) return;
      data += c;
      // Stop reading but keep the socket so the 413 can still go out; the wrapper closes it after.
      if (data.length > 1e6) { req.pause(); fail(new HttpError(413, 'Body too large')); }
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      let v;
      try { v = JSON.parse(data || '{}'); } catch { return reject(new HttpError(400, 'Bad JSON body')); }
      if (!v || typeof v !== 'object' || Array.isArray(v)) return reject(new HttpError(400, 'Body must be a JSON object'));
      resolve(v);
    });
    req.on('error', () => fail(new HttpError(400, 'Body read failed')));
    req.on('close', () => fail(new HttpError(400, 'Body aborted')));
  });
}

// The sign-in page, the manifest, the push-only service worker (nothing secret; the browser refetches it without the
// cookie) and the app icons (favicons, home-screen icons, the splash mascot) load without a session.
// What a "Chat only" account may load (besides /api/chat).
const CHAT_PAGE = new Set(['/chat', '/chat.js', '/chat.css', '/vendor/marked.js', '/vendor/purify.js']);
const PUBLIC_PATHS = new Set(['/login', '/login.css', '/manifest.webmanifest', '/sw.js', '/favicon.ico', '/favicon-16.png', '/favicon-32.png', '/apple-touch-icon.png',
  '/icon-192.png', '/icon-512.png', '/icon-maskable-512.png', '/logo.png', '/mascot.png']);

// Last-resort guard: a throw in a handler must answer 500, not take the process down.
const server = http.createServer(async (req, res) => {
  try { await handleRequest(req, res); } catch (e) {
    if (e instanceof HttpError) {
      if (res.headersSent || res.destroyed) return res.destroy();
      if (e.status === 413) res.on('finish', () => req.destroy());
      return json(res, e.status, { error: e.message }, e.status === 413 ? { Connection: 'close' } : {});
    }
    console.error('request error', req.method, req.url, e);
    if (!res.headersSent) { res.writeHead(500); res.end('Internal error'); } else res.destroy();
  }
});

async function handleRequest(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');

  // Deploys from another machine: bearer token or upload ticket, no session (deploy.mjs).
  if (deployApi.handle(req, res, url)) return;
  // A signed-in connector's relay (its key) and sign-in callback (its one-time state): connectors.mjs.
  if (connectors.handle(req, res, url)) return;
  // An agent publishing its project (bin/preview.mjs): this boot's key, and only from this machine (never through Caddy).
  if (p === '/api/agent/preview' && req.method === 'POST') {
    const key = Buffer.from(String(req.headers['x-agent-orch-key'] || ''));
    if (req.headers['x-forwarded-for'] || key.length !== AGENT_KEY.length || !crypto.timingSafeEqual(key, Buffer.from(AGENT_KEY))) return json(res, 401, { error: 'Not allowed' });
    const [code, body] = await agentPreview(await readBody(req));
    return json(res, code, body);
  }
  // Caddy asks this before letting a request through to the terminal.
  if (p === '/auth/check') {
    if (isAdmin(sessionUser(req))) { res.writeHead(200); return res.end(); }
    res.writeHead(401); return res.end();
  }

  if (req.method === 'POST' && !sameOrigin(req)) return json(res, 403, { error: 'Bad origin' });

  // The worker install scripts, for the "Add machine" one-liners (`curl … | bash`). Not secret: the pairing code is.
  const inst = INSTALL_SCRIPTS[p];
  if (inst && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': inst.endsWith('.ps1') ? 'text/plain; charset=utf-8' : 'text/x-shellscript; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(fs.readFileSync(path.join(ROOT, 'bin', inst)));
  }
  // Liveness, without a session: a worker's Ping and the owner's one-liner for a disconnected machine test the head with it.
  if (p === '/api/health' && (req.method === 'GET' || req.method === 'HEAD')) return json(res, 200, { ok: true });
  // A worker asks whether the head still knows it (its node token is the credential; a wrong one counts as a failure).
  if (p === WHOAMI_PATH && req.method === 'GET') {
    if (!cluster) return json(res, 503, { error: 'cluster unavailable' });
    const ip = clientIp(req), wait = lockedFor(ip);
    if (wait) return json(res, 429, { error: 'locked', retryInSec: Math.ceil(wait / 1000) });
    const r = cluster.whoami(req.headers);
    if (r.status === 401) recordFailure(ip);
    return r.error ? json(res, r.status, { error: r.error }) : json(res, 200, r);
  }
  // A worker trades a one-time pairing code for its node token (no session: the code is the credential).
  if (p === CLAIM_PATH && req.method === 'POST') {
    if (!cluster) return json(res, 503, { error: 'cluster unavailable' });
    const ip = clientIp(req), wait = lockedFor(ip);
    if (wait) return json(res, 429, { error: 'locked', retryInSec: Math.ceil(wait / 1000) });
    const r = cluster.claim(await readBody(req));
    if (r.status === 401) recordFailure(ip);
    return r.error ? json(res, r.status, { error: r.error }) : json(res, 200, r);
  }
  // A worker's git clone, fetch or push of a project (smart HTTP, its node token; no session).
  if (p.startsWith(`${GIT_PATH}/`)) {
    if (!clusterGit) return json(res, 503, { error: 'cluster unavailable' });
    const ip = clientIp(req), wait = lockedFor(ip);
    if (wait) return json(res, 429, { error: 'locked', retryInSec: Math.ceil(wait / 1000) });
    if ((await clusterGit.handle(req, res)) === 401) recordFailure(ip);
    return;
  }
  // A worker fetches the extension bundle with its node token (no session).
  if (p === EXT_PATH && req.method === 'GET') return cluster ? cluster.handleExt(req, res) : json(res, 503, { error: 'cluster unavailable' });
  if (p === '/api/login' && req.method === 'POST') {
    const ip = clientIp(req);
    const wait = lockedFor(ip);
    if (wait) return json(res, 429, { error: 'locked', retryInSec: Math.ceil(wait / 1000) });
    const body = await readBody(req);
    // Re-check after the await: a parallel burst all passed the first check before any failure was recorded.
    const wait2 = lockedFor(ip);
    if (wait2) return json(res, 429, { error: 'locked', retryInSec: Math.ceil(wait2 / 1000) });
    const who = users.check(body.username, body.password || '');
    if (!who) {
      const left = recordFailure(ip);
      const w = lockedFor(ip);
      if (w) return json(res, 429, { error: 'locked', retryInSec: Math.ceil(w / 1000) });
      return json(res, 401, { error: 'wrong', attemptsLeft: left });
    }
    attempts.delete(ip);
    const s = newSession(!!body.remember, who.id);
    return json(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(req, s.token, s.remember ? s.ttl / 1000 : null) });
  }
  if (p === '/api/logout' && req.method === 'POST') {
    const t = sessionToken(req);
    if (t) { delete sessions[t]; writeJSON('sessions.json', sessions); }
    // Over HTTPS also expire the pre-#34 Secure `cw_session` so it can't linger.
    const clear = [sessionCookie(req, '', 0)];
    if (isHttps(req)) clear.push(`${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`);
    return json(res, 200, { ok: true }, { 'Set-Cookie': clear });
  }

  if (p === '/sounds/task-done.mp3') {
    return serveFile(res, path.join(PUBLIC, p), { 'Cache-Control': 'public, max-age=31536000, immutable' });
  }

  if (PUBLIC_PATHS.has(p)) {
    if (p === '/login') {
      if (isAuthed(req)) { res.writeHead(302, { Location: '/' }); return res.end(); }
      return serveFile(res, path.join(PUBLIC, 'login.html'));
    }
    if (p === '/sw.js') return serveFile(res, path.join(PUBLIC, p), { 'Service-Worker-Allowed': '/', 'Cache-Control': 'no-cache' });
    return serveFile(res, path.join(PUBLIC, p));
  }

  const me = sessionUser(req);
  if (!me) {
    if (p.startsWith('/api/')) return json(res, 401, { error: 'Not signed in' });
    res.writeHead(302, { Location: '/login' }); return res.end();
  }
  // Chat only (users.mjs role 'chat'): the /chat page and its API, nothing else of agent-orch.
  if (chatOnly(me) && !CHAT_PAGE.has(p) && p !== '/api/chat' && !p.startsWith('/api/chat/')) {
    if (p.startsWith('/api/')) return json(res, 403, { error: 'Your account can only use Chat' });
    res.writeHead(302, { Location: '/chat' }); return res.end();
  }
  if (!isAdmin(me)) { const why = userBlocked(req, url, me); if (why) return json(res, 403, { error: why }); }
  if (await chatMode.handle(req, res, url, me, { readBody, json })) return;
  if (p === '/chat') return serveFile(res, path.join(PUBLIC, 'chat.html'));
  // Who is signed in, and their estimated share of each weekly plan window against their caps (users.mjs).
  if (p === '/api/me' && req.method === 'GET') return json(res, 200, { user: users.view(me), usage: users.usage(me.id), ...(!isAdmin(me) && { github: ghUsers.status(me.id) }) });
  // A user's own GitHub (github-users.mjs; admins use the server's sign-in under Connections). GET → its status;
  // POST …/device starts GitHub's device sign-in ({pending: {code, url}}; the browser re-reads GET until it's linked);
  // POST …/token {token} links a personal access token; DELETE unlinks, and their folders stop pushing as them.
  if (p.startsWith('/api/me/github')) {
    if (isAdmin(me)) return json(res, 400, { error: "Admins use the server's GitHub sign-in (Settings → Connections)" });
    try {
      if (p === '/api/me/github' && req.method === 'GET') return json(res, 200, ghUsers.status(me.id));
      if (p === '/api/me/github/device' && req.method === 'POST') return json(res, 200, await ghUsers.startDevice(me.id));
      if (p === '/api/me/github/device' && req.method === 'DELETE') { ghUsers.cancelDevice(me.id); return json(res, 200, ghUsers.status(me.id)); }
      if (p === '/api/me/github/token' && req.method === 'POST') return json(res, 200, await ghUsers.linkToken(me.id, (await readBody(req)).token));
      if (p === '/api/me/github' && req.method === 'DELETE') {
        for (const dir of new Set(convos.map((c) => c.cwd))) if (fs.existsSync(dir) && (await ghUsers.boundUser(dir)) === me.id) await ghUsers.unbind(dir);
        ghUsers.unlink(me.id);
        return json(res, 200, ghUsers.status(me.id));
      }
    } catch (e) { return json(res, e.status || 502, { error: e.message }); }
  }
  // Admin: the accounts. GET → {users: [{…, usage, chats}], me}; POST {name, password, role?, caps?} adds one;
  // PATCH /api/users/:id {password?, role?, caps?: {'<agent>/<window>': pct | null}, allProjects?: bool, orchestrator?: bool};
  // DELETE gives their chats to you.
  // Credentials (credentials.mjs): the signed-in user's services and their logins/keys, for the sidebar's Credentials sheet.
  if (p === '/api/credentials' && req.method === 'GET') {
    try { return json(res, 200, { services: credentials.list(me.id) }); } catch (e) { return json(res, e.status || 500, { error: e.message }); }
  }
  if (p === '/api/credentials' && req.method === 'POST') {
    try { return json(res, 200, { service: credentials.add(me.id, await readBody(req)) }); } catch (e) { return json(res, e.status || 400, { error: e.message }); }
  }
  const crm = p.match(/^\/api\/credentials\/([\w-]{1,40})$/);
  if (crm && req.method === 'PUT') {
    try { return json(res, 200, { service: credentials.update(me.id, crm[1], await readBody(req)) }); } catch (e) { return json(res, e.status || 400, { error: e.message }); }
  }
  if (crm && req.method === 'DELETE') {
    try { credentials.remove(me.id, crm[1]); return json(res, 200, { ok: true }); } catch (e) { return json(res, e.status || 400, { error: e.message }); }
  }
  if (p === '/api/users' && req.method === 'GET') {
    return json(res, 200, { me: me.id, users: users.list().map((u) => ({ ...u, usage: users.usage(u.id), chats: convos.filter((c) => (c.owner || ADMIN_ID) === u.id).length, talks: chatMode.countOf(u.id) })) });
  }
  if (p === '/api/users' && req.method === 'POST') {
    try { return json(res, 200, { user: users.add(await readBody(req)) }); } catch (e) { return json(res, e.status || 400, { error: e.message }); }
  }
  const um = p.match(/^\/api\/users\/([\w-]{1,40})$/);
  if (um && req.method === 'PATCH') {
    const body = await readBody(req);
    if (um[1] === me.id && body.role && body.role !== me.role) return json(res, 409, { error: "You can't change your own role" });
    try {
      const u = users.update(um[1], body);
      if (body.password != null) dropSessions(u.id, sessionToken(req)); // a reset password signs them out elsewhere
      // Orchestrator Mode taken away: their own orchestrator chats go back to Full access (their queues finish; no new tasks are added).
      if (body.orchestrator === false && u.role !== 'admin') {
        for (const c of convos) {
          if (chatOwner(c) !== u.id || c.mode !== 'orchestrator') continue;
          c.mode = 'bypassPermissions';
          orch?.setConvoMode(c, c.mode);
          broadcast(c.id, { t: 'mode', mode: c.mode });
        }
        saveConvos();
      }
      // Their open browsers pick up the change now: the sidebar (shared projects) and their account (Orchestrator Mode).
      const list = convos.map(publicConvo);
      for (const ws of allClients) {
        if (ws.user?.id !== u.id) continue;
        ws.user = users.get(u.id);
        if (chatOnly(ws.user)) { ws.close(4001, 'signed out'); continue; } // made Chat only: their app reloads into /chat
        send(ws, { t: 'convos', convos: list });
        send(ws, { t: 'me' });
      }
      return json(res, 200, { user: u });
    } catch (e) { return json(res, e.status || 400, { error: e.message }); }
  }
  if (um && req.method === 'DELETE') {
    if (um[1] === me.id) return json(res, 409, { error: "You can't delete yourself" });
    try { users.remove(um[1]); } catch (e) { return json(res, e.status || 400, { error: e.message }); }
    dropSessions(um[1]);
    for (const ws of allClients) if (ws.user?.id === um[1]) ws.close(4001, 'signed out');
    let moved = 0;
    for (const c of convos) if (c.owner === um[1]) { c.owner = me.id; moved++; }
    if (moved) { saveConvos(); broadcastConvos(); }
    try { credentials.reown(um[1], me.id); } catch (e) { console.error('[credentials] not moved', um[1], e.message); }
    chatMode.removeUser(um[1]); // their Chat conversations were private: they go with the account
    return json(res, 200, { ok: true, moved });
  }

  if (VENDOR[p]) return serveFile(res, path.join(ROOT, VENDOR[p]));
  // The Files view's code editor (bin/editor/build.sh): hashed chunks never change; editor.js is revalidated by ETag.
  if (/^\/vendor\/cm\/[\w-]+\.js$/.test(p)) {
    const file = path.join(PUBLIC, p);
    let st;
    try { st = fs.statSync(file); } catch { res.writeHead(404); return res.end('Not found'); }
    const etag = `"${st.size.toString(36)}-${Math.floor(st.mtimeMs).toString(36)}"`;
    const cache = p === '/vendor/cm/editor.js' ? { 'Cache-Control': 'no-cache', ETag: etag } : { 'Cache-Control': 'public, max-age=31536000, immutable' };
    if (req.headers['if-none-match'] === etag) { res.writeHead(304, cache); return res.end(); }
    return serveFile(res, file, cache);
  }
  if (p === '/' || p === '/index.html') return serveFile(res, path.join(PUBLIC, 'index.html'));
  if (p === '/app.js' || p === '/app.css' || p === '/files.js' || p === '/files.css' || p === '/ext.js' || p === '/ext.css' || p === '/stats.js' || p === '/stats.css' || p === '/browser.js' || p === '/browser.css' || p === '/previews.js' || p === '/previews.css' || p === '/schedules.js' || p === '/schedules.css' || p === '/users.js' || p === '/users.css' || p === '/credentials.js' || p === '/credentials.css' || p === '/shots.js' || p === '/shots.css' || p === '/commits.js' || p === '/commits.css' || p === '/tokens.js' || p === '/tokens.css' || p === '/prompts.js' || p === '/prompts.css' || p === '/code-download.js' || p === '/code-download.css' || p === '/storage.js' || p === '/storage.css' || p === '/chat.js' || p === '/chat.css' || p === '/phone.css') return serveFile(res, path.join(PUBLIC, p));
  // The Files view: listing, preview, download (a file, or a zip streamed on the fly), upload, and copy/move/zip/unzip over the whole disk, opening on the chat's project (files.mjs).
  // A user's requests stay inside the chat's project: only their chats' roots, and every path (absolute ones and link
  // targets too) must resolve inside it (files.mjs `confine`).
  if (handleFiles(req, res, url, { rootFor: (cid) => { const c = findConvo(cid); return c && ownsConvo(me, c) ? c.cwd : null; }, json, readBody, confine: !isAdmin(me) })) return;

  if (p === '/api/status') {
    if (!onSubscription() && Date.now() - claudeAuth.checkedAt > 5000) await refreshClaudeAuth();
    return json(res, 200, {
      claudeSignedIn: onSubscription(), claudeAuth, host: DEVICE_NAME, workspace: WORKSPACE,
      commitsSinceBoot: commitsSinceBoot(), publicCommit: publicCommit(), applyUpdates: orch?.applyUpdates() || 'manual', ...updateStatus(),
    });
  }
  // Stop claiming tasks, then exit once the running ones and every chat reply/planner turn finish; systemd
  // (Restart=always) brings the app back. `{cancel:true}` stops the drain and task claiming resumes.
  if (p === '/api/restart-when-idle' && req.method === 'POST') {
    if ((await readBody(req)).cancel) {
      restartDeferred = null;
      if (restartPending) {
        restartPending = false; restartReason = null; restartGen++;
        autoRestartSkipHead = await git(['rev-parse', 'HEAD']);
        orch.undrain();
        console.log('[restart] cancelled');
      }
      for (const ws of allClients) send(ws, { t: 'status', ...updateStatus() });
      return json(res, 200, { draining: false });
    }
    restartDeferred = null;
    startRestartDrain('draining');
    return json(res, 202, { draining: true });
  }
  // The updates banner's "Cancel": calls off the pending restart (the rolling timer, or the idle drain: claiming resumes
  // at once) and defers it until "Restart now" or a newer HEAD (autoRestartCheck re-arms it unless Apply updates is manual).
  if (p === '/api/restart/cancel' && req.method === 'POST') {
    const phase = rolling.status()?.phase;
    if (!restartPending && !phase) return json(res, 409, { error: 'No restart is pending' });
    const head = await git(['rev-parse', 'HEAD']);
    if (phase && !rolling.defer(head)) return json(res, 409, { error: 'Too late: the restart is already under way' });
    if (restartPending) {
      restartPending = false; restartReason = null; restartGen++;
      autoRestartSkipHead = head;
      orch?.undrain();
    }
    const v = formatVersion(Number(await git(['rev-list', '--count', head])) || 0).slice(1);
    restartDeferred = { head, version: v };
    console.log(`[restart] cancelled by the owner; v${v} deferred`);
    orch?.logEvent(`Restart cancelled by the owner: update v${v} waits for Restart now or a newer commit`);
    for (const ws of allClients) send(ws, { t: 'status', ...updateStatus() });
    return json(res, 200, { cancelled: true, ...updateStatus() });
  }
  // The updates banner's "Restart now": a rolling restart right away (still preflighted; worker jobs keep running).
  if (p === '/api/restart-now' && req.method === 'POST') {
    if (!orch || NO_ORCH) return json(res, 409, { error: 'The orchestrator is not running here' });
    if (restartPending) { restartPending = false; restartGen++; orch.undrain(); } // an idle drain gives way to it
    restartDeferred = null;
    return json(res, 202, { update: rolling.restartNow('restart now') && rolling.status() });
  }
  // Settings → About: the build this process runs, the one on disk and whether a restart is on its way.
  if (p === '/api/version' && req.method === 'GET') {
    const disk = await version.disk();
    return json(res, 200, { running: version.running(), disk, restart: { pending: restartPending, reason: restartReason, auto: !!orch && !NO_ORCH && orch.applyUpdates() !== 'manual' } });
  }
  if (p === '/api/metrics/history') {
    return json(res, 200, historyFor(url.searchParams.get('range') || '1h'));
  }
  // The Stats sheet: everything you and the orchestrator did, raw; the browser slices and summarises it (stats.mjs).
  if (p === '/api/stats' && req.method === 'GET') return json(res, 200, await stats.collect({ fresh: url.searchParams.has('fresh') }));
  if (p === '/api/usage/history') {
    const range = url.searchParams.get('range') || '24h';
    if (!USAGE_RANGES[range]) return json(res, 400, { error: 'range must be 6h, 24h, 7d or 30d' });
    return json(res, 200, usageLog.history(range, Object.keys(AGENTS))); // removed agents' old readings stay out
  }
  if (p === '/api/metrics') {
    return json(res, 200, await metrics(Number(url.searchParams.get('since')) || 0));
  }
  if (p === '/api/convos' && req.method === 'GET') {
    // ?q= searches titles and messages (search.mjs), &cwd= only that project's chats; without q, the plain list.
    const q = url.searchParams.get('q'), cwd = url.searchParams.get('cwd');
    const own = convos.filter((c) => (chatOwner(c) === me.id || sharedWith(me, c.cwd)) && (!q || !cwd || c.cwd === cwd));
    if (q?.trim()) return json(res, 200, await searchConvos({ logsDir: LOGS, convos: own, q: q.slice(0, 200), limit: 20 }));
    return json(res, 200, own.map(publicConvo));
  }
  if (p === '/api/convos' && req.method === 'POST') {
    const body = await readBody(req);
    try {
      // A new project gets its own folder under ~/workspace (= its GitHub repo name): the user's name, else one word Haiku
      // picks from the first message (project-name.mjs), else the message's first words.
      const cwd = body.newProject
        ? uniqueProjectDir(slugify(body.newProject.name) || await projectName(body.newProject.fromText, { taken: takenNames(), bin: CLAUDE_BIN, env: CLAUDE_ENV, cwd: WORKSPACE })
          || slugify(body.newProject.fromText, true) || 'project')
        : safeCwd(body.folder);
      // newProject.slug (+ domain): its live preview address, checked before anything is created.
      const slug = body.newProject?.slug ? String(body.newProject.slug) : '', domain = body.newProject?.domain || null;
      if (slug && !isAdmin(me)) return json(res, 403, { error: 'Live previews: ' + ADMIN_ONLY.toLowerCase() });
      if (slug) { const ok = previews.check(slug, cwd, domain); if (!ok.ok) return json(res, 400, { error: `Live preview: ${ok.error}` }); }
      const existing = convos.find((c) => c.cwd === cwd);
      // A user opens only their own projects (a folder with no chat is the admin's, unless they imported it with their own
      // GitHub: github-users.mjs marks the clone); a new project is theirs.
      if (!body.newProject && !isAdmin(me) && !(existing ? ownsPath(me, cwd) : (await ghUsers.boundUser(cwd).catch(() => null)) === me.id))
        return json(res, 403, { error: existing ? NOT_YOURS : 'Start a new project instead' });
      if (body.mode === 'orchestrator' && !canOrchestrate(me)) return json(res, 403, { error: NO_ORCH_MODE });
      if (existing) { // another chat in an existing project: same folder and repo, named from its first message
        if (await refreshRepo(existing)) shareRepoState(existing);
        for (const x of convos) if (x.cwd === cwd) delete x.archived; // starting one brings an archived project back
        const title = String(body.title || '').replace(/\s+/g, ' ').trim().slice(0, 60) || 'New chat';
        const c = { id: crypto.randomUUID(), owner: pathOwner(cwd), title, renamed: true, cwd, mode: MODES.includes(body.mode) ? body.mode : 'bypassPermissions', model: '',
          fullAccess: true, createdAt: Date.now(), updatedAt: Date.now(), ...(existing.repo && { repo: existing.repo }), ...(existing.git && { git: existing.git }) };
        convos.unshift(c);
        saveConvos();
        broadcastConvos();
        orch?.refreshProjects();
        return json(res, 200, publicConvo(c));
      }
      // Mandatory protocol: every project lives in a GitHub repo, so GitHub must be linked first (the user's own, else the admin's).
      const g = ghUsers.gh(me.id) || gh;
      if (!g.status().linked && !(await g.refresh()).linked) {
        return json(res, 409, { error: 'Link GitHub first: every project gets its own GitHub repo.', github: false });
      }
      fs.mkdirSync(cwd, { recursive: true });
      const c = { id: crypto.randomUUID(), owner: me.id, title: path.basename(cwd), cwd, mode: MODES.includes(body.mode) ? body.mode : 'bypassPermissions', model: '', createdAt: Date.now(), updatedAt: Date.now() };
      convos.unshift(c);
      saveConvos();
      broadcastConvos();
      setupRepo(c).catch((e) => console.error('[github] setup failed', c.cwd, e));
      const pv = slug ? await previews.set(cwd, slug, domain) : null;
      return json(res, 200, { ...publicConvo(c), ...(pv?.error && { previewError: pv.error }) });
    } catch (e) { return json(res, 400, { error: e.message }); }
  }
  // The tokens other machines deploy with (deploy.mjs); the admin's alone (not in USER_PATHS). A new token is shown once.
  if (p === '/api/deploy/tokens' && req.method === 'GET') return json(res, 200, { tokens: deployApi.tokens.list() });
  if (p === '/api/deploy/tokens' && req.method === 'POST') return json(res, 200, deployApi.tokens.create((await readBody(req)).name));
  const dtm = p.match(/^\/api\/deploy\/tokens\/([a-f0-9]{12})$/);
  if (dtm && req.method === 'DELETE') return deployApi.tokens.revoke(dtm[1]) ? json(res, 200, { ok: true }) : json(res, 404, { error: 'No such token' });
  // Machines → Storage (storage.mjs; admin only, userBlocked refuses everyone else): where this server's disk went, one folder
  // measured live, and removing what the owner picks. Everything is on demand: nothing scans on a timer.
  if (p.startsWith('/api/storage')) {
    try {
      if (p === '/api/storage' && req.method === 'GET') return json(res, 200, await storage.overview({ fresh: url.searchParams.get('fresh') === '1' }));
      if (p === '/api/storage/dir' && req.method === 'GET') return json(res, 200, await storage.dir(url.searchParams.get('path')));
      if (p === '/api/storage/remove' && req.method === 'POST') return json(res, 200, await storage.remove((await readBody(req)).paths));
      if (p === '/api/storage/clean' && req.method === 'POST') return json(res, 200, await storage.clean((await readBody(req)).id));
    } catch (e) { return json(res, e.status || 500, { error: e.message }); }
  }
  // Live previews: the manager's list (every project's address and status) and the owner's domains.
  if (p === '/api/previews' && req.method === 'GET') {
    const list = previews.list().map((v) => { const c = findConvo(mainChatId(v.dir)); return { ...v, cid: c?.id || null, title: c?.title || path.basename(v.dir) }; });
    return json(res, 200, { domains: previews.domains(), previews: list });
  }
  // ?slug=&domain=&cid= (cid: the chat whose project would take it, so its own address counts as free).
  if (p === '/api/previews/check' && req.method === 'GET') {
    const c = findConvo(url.searchParams.get('cid') || '');
    return json(res, 200, previews.check(url.searchParams.get('slug') || '', c?.cwd || null, url.searchParams.get('domain') || null));
  }
  if (p === '/api/previews/domains' && req.method === 'POST') {
    const body = await readBody(req);
    const r = body.default ? previews.setDefaultDomain(body.domain) : await previews.addDomain(body.domain);
    return json(res, r.error ? 400 : 200, r);
  }
  const pdm = p.match(/^\/api\/previews\/domains\/([\w.-]+)$/);
  if (pdm && req.method === 'DELETE') {
    const r = previews.removeDomain(pdm[1]);
    return json(res, r.error ? 400 : 200, r);
  }
  // A chat's project preview: PUT {slug, domain} sets or moves it ('' removes it), restart redeploys, logs = last 200 lines,
  // POST/DELETE extra {slug, domain} adds or drops one more address serving the same site.
  const pvm = p.match(/^\/api\/convos\/([\w-]+)\/preview(?:\/(restart|logs|extra))?$/);
  if (pvm) {
    const c = findConvo(pvm[1]);
    if (!c) return json(res, 404, { error: 'No such chat' });
    if (!pvm[2] && req.method === 'PUT') {
      const body = await readBody(req);
      const r = String(body.slug || '').trim() ? await previews.set(c.cwd, String(body.slug), body.domain || null) : await previews.remove(c.cwd);
      return json(res, r.error ? 400 : 200, r.error ? r : { ok: true, preview: previews.view(c.cwd), ...(r.moved && { moved: r.moved }) });
    }
    if (pvm[2] === 'extra' && (req.method === 'POST' || req.method === 'DELETE')) {
      const body = await readBody(req);
      const r = req.method === 'POST' ? await previews.addExtra(c.cwd, String(body.slug || ''), body.domain || null) : await previews.removeExtra(c.cwd, String(body.slug || ''), body.domain || '');
      return json(res, r.error ? 400 : 200, r.error ? r : { ok: true, preview: previews.view(c.cwd) });
    }
    if (pvm[2] === 'restart' && req.method === 'POST') {
      if (!previews.view(c.cwd)) return json(res, 404, { error: 'This project has no live preview' });
      previews.restart(c.cwd);
      return json(res, 200, { ok: true });
    }
    if (pvm[2] === 'logs' && req.method === 'GET') {
      const text = previews.logs(c.cwd);
      return text == null ? json(res, 404, { error: 'This project has no live preview' }) : json(res, 200, { text });
    }
  }
  // POST …/merge: a project's other chat goes into its main chat (on the main chat: every other chat of the folder).
  const mg = p.match(/^\/api\/convos\/([\w-]+)\/merge$/);
  if (mg && req.method === 'POST') {
    const c = findConvo(mg[1]);
    if (!c) return json(res, 404, { error: 'No such chat' });
    const into = findConvo(mainChatId(c.cwd));
    const from = into === c ? convos.filter((x) => x.cwd === c.cwd && x !== c) : [c];
    if (!from.length) return json(res, 400, { error: 'This project has no other chats to merge' });
    const busy = [into, ...from].find(chatBusy);
    if (busy) return json(res, 409, { error: `"${busy.title}" is still replying: try again when it has finished` });
    for (const x of from.sort((a, b) => a.createdAt - b.createdAt)) mergeChat(x, into);
    saveConvos();
    broadcastConvos();
    for (const ws of subscribers.get(into.id) || []) sendHistory(ws, into);
    return json(res, 200, { ok: true, into: into.id, merged: from.length });
  }
  // GET …/export.md: the whole chat as Markdown (chat-export.mjs), as a download named after the chat. ?check=1 (the
  // client's preflight) answers {ok} instead, so an error toasts rather than being saved. A chat the user can't see is 404.
  const ex = p.match(/^\/api\/convos\/([\w-]+)\/export\.md$/);
  if (ex && req.method === 'GET') {
    const c = findConvo(ex[1]);
    if (!c || !ownsConvo(me, c)) return json(res, 404, { error: 'No such chat' });
    if (url.searchParams.has('check')) return json(res, 200, { ok: true });
    const a = chatAgent(c), name = exportFileName(c.title);
    const text = chatMarkdown(readLog(c.id), { title: c.title, cwd: c.cwd, agent: a === 'claude' ? 'Claude' : AGENTS[a].label.replace(/ CLI$/, '') });
    res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (x) => `%${x.charCodeAt(0).toString(16).toUpperCase()}`)}` });
    return res.end(text);
  }
  // GET …/usage: the chat's tokens (its turns and planner replies; a main chat also its project's tasks) against the
  // weekly plan windows (chat-usage.mjs).
  const cu = p.match(/^\/api\/convos\/([\w-]+)\/usage$/);
  if (cu && req.method === 'GET') {
    const c = findConvo(cu[1]);
    if (!c) return json(res, 404, { error: 'No such chat' });
    const main = mainChatId(c.cwd) === c.id;
    const tasks = main ? (orch.taskIdsFor?.(c.cwd) || []).map((id) => ({ source: 'task', ref: id })) : null;
    return json(res, 200, { main, ...chatUsage({ usageLog, refs: [{ source: 'chat', ref: c.id }], tasks, agents: Object.keys(AGENTS) }) });
  }
  // GET …/tools/:toolId: one tool call whole ({use, result}), for a card whose input or output the history clipped.
  const tc = p.match(/^\/api\/convos\/([\w-]+)\/tools\/([\w-]{1,200})$/);
  if (tc && req.method === 'GET') {
    if (!findConvo(tc[1])) return json(res, 404, { error: 'No such chat' });
    return json(res, 200, toolEvents(logPath(tc[1]), tc[2]));
  }
  // POST …/messages/:ts/rewind {code}: back to just before that prompt (rewindChat); DELETE …/messages/:ts drops it and its reply.
  const pm = p.match(/^\/api\/convos\/([\w-]+)\/messages\/(\d{1,15})(\/rewind)?$/);
  if (pm && (pm[3] ? req.method === 'POST' : req.method === 'DELETE')) {
    const c = findConvo(pm[1]);
    if (!c) return json(res, 404, { error: 'No such chat' });
    if (chatBusy(c)) return json(res, 409, { error: 'This chat is still replying: stop it or wait until it has finished' });
    const body = pm[3] ? await readBody(req) : {};
    const r = pm[3] ? await rewindChat(c, Number(pm[2]), body.code !== false) : deletePrompt(c, Number(pm[2]));
    if (r.error) return json(res, r.status, { error: r.error });
    c.updatedAt = Date.now();
    saveConvos();
    broadcastConvos();
    for (const ws of subscribers.get(c.id) || []) sendHistory(ws, c);
    return json(res, 200, { ok: true, ...r });
  }
  const m = p.match(/^\/api\/convos\/([\w-]+)$/);
  if (m) {
    const c = findConvo(m[1]);
    if (!c) return json(res, 404, { error: 'No such chat' });
    if (req.method === 'DELETE') {
      // No body (or project: false): just this chat. {project: true, files, repo, preview}: the whole project (deleteProject).
      const body = await readBody(req).catch(() => ({}));
      if (body?.project) {
        // A whole project (its chats, maybe its folder) only by its owner or an admin, never by a user it's shared with.
        if (!isAdmin(me) && pathOwner(c.cwd) !== me.id) return json(res, 403, { error: NOT_YOURS });
        const r = await deleteProject(c, me, { files: !!body.files, repo: !!body.repo, preview: !!body.preview });
        if (r.error) return json(res, r.status, { error: r.error });
        saveConvos();
        broadcastConvos();
        return json(res, 200, r);
      }
      removeConvo(c);
      saveConvos();
      broadcastConvos();
      return json(res, 200, { ok: true });
    }
    if (req.method === 'PATCH') {
      const body = await readBody(req);
      if (typeof body.title === 'string' && body.title.trim()) { c.title = body.title.trim().slice(0, 80); c.renamed = true; }
      // archived (true/false): the whole project folder, all its chats. An archived project sits folded away at the
      // bottom of the sidebar and gets no reflection; its queued tasks and schedules still run.
      if (typeof body.archived === 'boolean') for (const x of convos) if (x.cwd === c.cwd) { if (body.archived) x.archived = Date.now(); else delete x.archived; }
      saveConvos();
      broadcastConvos();
      return json(res, 200, c);
    }
  }
  // Browser profiles per machine, a profile's signed-in sites (cookie domains, never values) and clearing one.
  if (p === '/api/browser/task' && req.method === 'POST') {
    const body = await readBody(req);
    if (typeof body.prompt !== 'string' || !body.prompt.trim()) return json(res, 400, { error: 'prompt is required' });
    try {
      const profile = await browserViews.profile(body.node, body.identity);
      const r = orch.createBrowserTask({ prompt: body.prompt, ...profile });
      return json(res, r.error ? 400 : 201, r);
    } catch (e) { return json(res, 400, { error: e.message }); }
  }
  if (p === '/api/browser/tasks' && req.method === 'GET') {
    return json(res, 200, orch.listBrowserTasks({ identity: url.searchParams.get('identity') || '', node: url.searchParams.get('node') || '' }));
  }
  const browserStop = p.match(/^\/api\/browser\/task\/(\d+)\/stop$/);
  if (browserStop && req.method === 'POST') {
    const r = orch.stopBrowserTask(Number(browserStop[1]));
    return json(res, r.error ? r.status || 400 : 200, r);
  }
  // runner: how the next prompt runs, Claude in Chrome on a Mac or the built-in browser (orchestrator browserRunner).
  if (p === '/api/browser' && req.method === 'GET') return json(res, 200, { nodes: await browserViews.list(), runner: orch.browserRunner?.() || null });
  if ((p === '/api/browser/sites' && req.method === 'GET') || (p === '/api/browser/clear' && req.method === 'POST')) {
    const q = req.method === 'GET' ? Object.fromEntries(new URL(req.url, 'http://x').searchParams) : await readBody(req);
    try {
      return json(res, 200, p.endsWith('/sites') ? { sites: await browserViews.sites(String(q.node || BV_LOCAL), q.identity) } : { ok: await browserViews.clear(String(q.node || BV_LOCAL), q.identity) });
    } catch (e) { return json(res, 409, { error: e.message }); }
  }
  // The tasks the owner could start on a machine now (#444): {tasks: [{id, title, urgency, agent, model, files, waitingSince}]}.
  const cas = p.match(/^\/api\/cluster\/nodes\/([\w-]+)\/assignable$/);
  if (cas && req.method === 'GET') {
    const r = orch.assignable(cas[1]);
    return json(res, r.error ? r.status : 200, r.error ? { error: r.error } : r);
  }
  if (p.startsWith('/api/cluster/') && !cluster) return json(res, 503, { error: 'cluster unavailable' });
  // build: the agent-orch build each machine runs (a worker's own report, else counted here from its sha); version: its v3.52.
  // target: the version workers update to (origin/main); headBehind: this head restarts last in an Update all; rollout: its progress.
  if (p === '/api/cluster/nodes' && req.method === 'GET') {
    const sha = cluster.updateTarget(), build = version.buildOf(sha), hb = await headBehind();
    return json(res, 200, { nodes: orch.machines(cluster.listNodes()).map((n) => {
      const build = n.local ? version.running().build : n.inventory?.versions?.build ?? version.buildOf(n.sha || n.inventory?.versions?.sha);
      return { ...n, build, version: formatVersion(build), ...(n.local ? { headBehind: hb } : {}) };
    }), target: sha ? { sha, build, version: formatVersion(build) } : null, rollout: cluster.rollout() });
  }
  // Update all (#458): {nodes?: [ids], clis?: bool} → a rolling update of the workers behind origin/main (or those named),
  // one at a time, then this head (a rolling restart) when it is behind. 409 'All up to date' when there is nothing to do.
  if (p === '/api/cluster/update' && req.method === 'POST') {
    const body = await readBody(req);
    const r = cluster.updateAll({ nodes: body.nodes ?? null, clis: body.clis === true, head: await headBehind() });
    return r.error ? json(res, r.status, { error: r.error }) : json(res, 200, r);
  }
  if (p === '/api/cluster/update' && req.method === 'GET') return json(res, 200, { rollout: cluster.rollout() });
  // "Add machine": a pairing code, {uses: N} for one code that pairs N machines (valid 1 h); DELETE revokes a code.
  if (p === PAIR_PATH && req.method === 'POST') { const r = cluster.createPairing(await readBody(req)); return r.error ? json(res, r.status, { error: r.error }) : json(res, 200, r); }
  const pcode = p.match(/^\/api\/cluster\/pair\/([\w-]{1,20})$/);
  if (pcode && req.method === 'GET') return json(res, 200, cluster.pairing(pcode[1]));
  if (pcode && req.method === 'DELETE') { const r = cluster.revokePairing(pcode[1]); return r.error ? json(res, r.status, { error: r.error }) : json(res, 200, r); }
  const cnode = p.match(/^\/api\/cluster\/nodes\/([\w-]+)$/);
  if (cnode && (req.method === 'PATCH' || req.method === 'DELETE')) {
    const r = req.method === 'PATCH' ? cluster.update(cnode[1], await readBody(req)) : cluster.revoke(cnode[1]);
    return r.error ? json(res, r.status, { error: r.error }) : json(res, 200, r);
  }
  // A node's health: its telemetry series (?range=15m|1h|6h|24h), its log tail fetched over the socket (?tail=200),
  // the owner's "Update" (the worker pulls and restarts once idle) and "Ping" (a round trip and the worker's network
  // self-check; a disconnected node: its last seen and a command to test the head from it).
  const nsub = p.match(/^\/api\/cluster\/nodes\/([\w-]+)\/(metrics|logs|update|ping)$/);
  if (nsub) {
    const [, id, what] = nsub;
    let r = null;
    if (what === 'metrics' && req.method === 'GET') r = cluster.metrics(id, url.searchParams.get('range') || '1h');
    else if (what === 'logs' && req.method === 'GET') r = await cluster.logsTail(id, Number(url.searchParams.get('tail')) || 200);
    else if (what === 'update' && req.method === 'POST') r = cluster.requestUpdate(id);
    else if (what === 'ping' && req.method === 'POST') r = await cluster.ping(id, { headUrl: `${isHttps(req) ? 'https' : 'http'}://${req.headers.host}` });
    if (r) return r.error ? json(res, r.status, { error: r.error }) : json(res, 200, r);
  }
  if (p === '/api/resources' && req.method === 'GET') return json(res, 200, resources.summary());
  if (p === '/api/resources/kill' && req.method === 'POST') {
    const pid = Number((await readBody(req)).pid);
    if (!Number.isInteger(pid) || pid <= 1) return json(res, 400, { error: 'pid required' });
    const r = resources.killPid(pid);
    return json(res, r.error ? r.status : 200, r);
  }
  // Settings → This project: its Reflection models {pool: [{agent, model}, ...]}; the older {model} sets a pool of one and
  // the retired {fallbacks} is only stored.
  const rs = p.match(/^\/api\/orch\/projects\/(\d+)\/reflect-settings$/);
  if (rs && req.method === 'PUT') {
    const body = await readBody(req), v = {};
    if ('model' in body) {
      if (body.model == null) v.model = null;
      else {
        const { list, error } = checkFallbacks([body.model]);
        if (error) return json(res, 400, { error });
        v.model = list[0];
      }
    }
    if ('fallbacks' in body) {
      const { list, error } = checkFallbacks(body.fallbacks);
      if (error) return json(res, 400, { error });
      v.fallbacks = list;
    }
    // Reflection models (#508): each reflection runs on a random one; at least one.
    if ('pool' in body) {
      if (!Array.isArray(body.pool) || !body.pool.length) return json(res, 400, { error: 'Pick at least one reflection model' });
      const { list, error } = checkFallbacks(body.pool);
      if (error) return json(res, 400, { error });
      v.pool = list;
    }
    if (!Object.keys(v).length) return json(res, 400, { error: 'Expected pool, model and/or fallbacks' });
    const r = orch.setReflectSettings(Number(rs[1]), v);
    return json(res, r.error ? r.status : 200, r.error ? { error: r.error } : r);
  }
  // The task-finished sound: an owner-uploaded MP3 (<DATA>/sounds/task-done.mp3) replaces /sounds/task-done.mp3.
  if (p === '/api/settings') {
    const st = fs.statSync(SOUND_FILE, { throwIfNoEntry: false });
    return json(res, 200, { sound: { custom: !!st, at: st ? Math.floor(st.mtimeMs) : null } });
  }
  if (p === '/api/settings/sound' && req.method === 'GET') {
    return fs.readFile(SOUND_FILE, (err, buf) => {
      if (err) return json(res, 404, { error: 'No custom sound' });
      res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': buf.length, 'Cache-Control': 'private, no-cache',
        'Content-Security-Policy': "default-src 'none'; sandbox" });
      res.end(buf);
    });
  }
  // Composer attachments (uploads.mjs): POST the raw bytes, any size (X-File-Name: the URI-encoded name) → {id, name, size, type,
  // image?}; the message then names them by id. GET serves one back: images inline, anything else as a download.
  if (p === '/api/uploads' && req.method === 'POST') {
    let name = 'file';
    try { name = decodeURIComponent(String(req.headers['x-file-name'] || 'file')); } catch {}
    let r;
    try { r = await saveUpload(DATA, req, { name, type: req.headers['content-type'], size: req.headers['content-length'] }); }
    catch (e) { if (req.destroyed && !req.complete) return res.destroy(); throw e; } // removed from the tray mid-upload
    if (!r.error) return json(res, 200, attachmentView(r));
    if (!req.complete) { res.setHeader('Connection', 'close'); req.resume(); }
    return json(res, r.status, { error: r.error });
  }
  const up = p.match(/^\/api\/uploads\/([a-f0-9]{24})$/);
  if (up && req.method === 'GET') {
    const u = readUpload(DATA, up[1]);
    if (!u) return json(res, 404, { error: 'Not found' });
    return fs.stat(u.file, (err, st) => {
      if (err) return json(res, 404, { error: 'Not found' });
      // Only sniffed images render in the page; everything else downloads and is never interpreted by the browser.
      res.writeHead(200, { 'Content-Type': u.image ? u.type : 'application/octet-stream', 'Content-Length': st.size,
        'Content-Disposition': `${u.image ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(u.name)}`,
        'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, max-age=31536000, immutable', 'Content-Security-Policy': "default-src 'none'; sandbox" });
      pipeline(fs.createReadStream(u.file), res).catch(() => {}); // streamed: any size
    });
  }
  if (p === '/api/settings/sound' && req.method === 'POST') {
    const buf = await readRaw(req, MAX_SOUND_BYTES); // a 413 goes out through the handler's HttpError path
    if (!isMp3(buf)) return json(res, 400, { error: 'Not an MP3 file' });
    fs.mkdirSync(path.dirname(SOUND_FILE), { recursive: true });
    fs.writeFileSync(SOUND_FILE + '.tmp', buf);
    fs.renameSync(SOUND_FILE + '.tmp', SOUND_FILE);
    return json(res, 200, { ok: true, sound: { custom: true, at: Date.now() } });
  }
  if (p === '/api/settings/sound' && req.method === 'DELETE') {
    fs.rmSync(SOUND_FILE, { force: true });
    return json(res, 200, { ok: true, sound: { custom: false, at: null } });
  }
  // Custom finish sounds (sounds.mjs): POST the raw audio (X-File-Name: URI-encoded name, X-Sound-Duration: seconds the
  // browser measured) or /import {url} (downloaded once, here); GET lists them, GET /:id serves one (content-addressed, so
  // cached for good); PATCH {name, volume, duration}; DELETE also sends machines that chose it back to their default;
  // PUT /default {id | null} is the sound for all machines without their own pick.
  if (p === '/api/sounds' && req.method === 'GET') return json(res, 200, sounds.list());
  if (p === '/api/sounds' && req.method === 'POST') {
    const buf = await readRaw(req, MAX_CUSTOM_SOUND_BYTES); // a 413 goes out through the handler's HttpError path
    let name = 'Sound';
    try { name = decodeURIComponent(String(req.headers['x-file-name'] || 'Sound')); } catch {}
    const r = sounds.add(buf, { name, type: req.headers['content-type'], duration: req.headers['x-sound-duration'] });
    return json(res, r.error ? r.status : 200, r.error ? { error: r.error } : r);
  }
  if (p === '/api/sounds/import' && req.method === 'POST') {
    const body = await readBody(req);
    if (typeof body.url !== 'string') return json(res, 400, { error: 'Expected {url}' });
    const r = await sounds.importUrl(body.url.trim(), { name: body.name });
    return json(res, r.error ? r.status : 200, r.error ? { error: r.error } : r);
  }
  if (p === '/api/sounds/default' && req.method === 'PUT') {
    const r = sounds.setDefault((await readBody(req)).id ?? null);
    return json(res, r.error ? r.status : 200, r.error ? { error: r.error } : r);
  }
  const snd = p.match(/^\/api\/sounds\/([a-f0-9]{24})$/);
  if (snd && req.method === 'GET') {
    const s = sounds.get(snd[1]);
    if (!s) return json(res, 404, { error: 'Not found' });
    return fs.readFile(s.file, (err, buf) => {
      if (err) return json(res, 404, { error: 'Not found' });
      res.writeHead(200, { 'Content-Type': s.type, 'Content-Length': buf.length, 'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, max-age=31536000, immutable', 'Content-Security-Policy': "default-src 'none'; sandbox" });
      res.end(buf);
    });
  }
  if (snd && req.method === 'PATCH') {
    const r = sounds.update(snd[1], await readBody(req));
    return json(res, r.error ? r.status : 200, r.error ? { error: r.error } : r);
  }
  if (snd && req.method === 'DELETE') {
    const r = sounds.remove(snd[1]);
    if (r.error) return json(res, r.status, { error: r.error });
    for (const n of cluster?.listNodes() || []) if (n.sound === r.key) cluster.update(n.id, { sound: null });
    return json(res, 200, r);
  }
  // Web Push: the VAPID key for the browser's applicationServerKey; POST a PushSubscription JSON, DELETE {endpoint}.
  if (p === '/api/push/key' && req.method === 'GET') return json(res, 200, { key: push.publicKey(), subscribed: push.count() });
  if (p === '/api/push/subscribe' && req.method === 'POST') {
    const body = await readBody(req);
    const error = checkSub(body);
    if (error) return json(res, 400, { error });
    return json(res, 200, { ok: true, subscribed: push.subscribe({ ...body, ua: req.headers['user-agent'] }) });
  }
  if (p === '/api/push/subscribe' && req.method === 'DELETE') {
    const { endpoint } = await readBody(req);
    if (typeof endpoint !== 'string' || !endpoint) return json(res, 400, { error: 'Expected endpoint' });
    return json(res, 200, { ok: true, removed: push.unsubscribe(endpoint), subscribed: push.count() });
  }
  if (p === '/api/orch/parallel' && req.method === 'PUT') {
    const result = orch.setParallelSettings(await readBody(req));
    return json(res, result.error ? 400 : 200, result);
  }
  // The approval gate (gate.mjs): held outbound calls, the owner's answer {decision: approve | always | deny, reason?},
  // a task's Actions timeline (its audit log + approvals), and the settings {rules (the owner's "Don't allow" lines), ttlHours}.
  if (p === '/api/orch/approvals' && req.method === 'GET') return json(res, 200, { approvals: orch.pendingApprovals() });
  // 'Since you were away' (digest.mjs): ?since=<epoch ms> (missing or bad → the last 24 h). A user sees only their own
  // projects and no approvals (those stay the admin's).
  if (p === '/api/orch/digest' && req.method === 'GET') {
    const now = Date.now(), q = Number(url.searchParams.get('since'));
    const d = digest({ dbFile: path.join(DATA, 'orchestrator', 'agent-orch.db'), since: Number.isFinite(q) && q > 0 ? q : now - 24 * 3600e3, now });
    if (isAdmin(me)) return json(res, 200, d);
    const projects = d.projects.filter((x) => ownsPath(me, orch?.pathOf('project', x.id)))
      .map((x) => ({ ...x, needsYou: x.needsYou.filter((n) => n.why !== 'approval') }));
    const counts = { done: 0, failed: 0, needsYou: 0 };
    for (const x of projects) for (const k of Object.keys(counts)) counts[k] += x[k].length;
    return json(res, 200, { ...d, projects: projects.filter((x) => x.done.length || x.failed.length || x.needsYou.length), counts });
  }
  const oap = p.match(/^\/api\/orch\/approvals\/([\w-]{6,64})$/);
  if (oap && req.method === 'POST') {
    const r = orch.decideApproval(oap[1], await readBody(req));
    return json(res, r.error ? r.status || 400 : 200, r);
  }
  const oac = p.match(/^\/api\/orch\/tasks\/(\d+)\/actions$/);
  if (oac && req.method === 'GET') {
    const r = orch.taskActions(Number(oac[1]));
    return r ? json(res, 200, r) : json(res, 404, { error: 'No such task' });
  }
  // What a task changed (changes.mjs): its live branch, or once merged its 'agent-orch #<id>:' commits. ?max= caps the patch.
  const och = p.match(/^\/api\/orch\/tasks\/(\d+)\/changes$/);
  if (och && req.method === 'GET') {
    const dir = orch.pathOf('task', och[1]);
    if (!dir) return json(res, 404, { error: 'No such task' });
    const max = Number(url.searchParams.get('max')) || 200_000;
    try {
      const info = await repoInfo(dir);
      if (!info) return json(res, 500, { error: "The project's folder is not a git repository on a branch" });
      return json(res, 200, await taskChanges(info, Number(och[1]), { maxBytes: Math.min(Math.max(max, 20_000), 1_000_000) }));
    } catch (e) { return json(res, 500, { error: `Couldn't read the task's changes: ${e.message}` }); }
  }
  // A project's history (commits.mjs): /commits?before=&limit= pages its branch's log, /commit?sha=&max= is one commit's diff.
  const ocm = p.match(/^\/api\/orch\/projects\/(\d+)\/(commits|commit)$/);
  if (ocm && req.method === 'GET') {
    const dir = orch.pathOf('project', ocm[1]);
    if (!dir) return json(res, 404, { error: 'No such project' });
    const q = (k) => url.searchParams.get(k) || undefined, max = Number(q('max')) || 200_000;
    try {
      const info = await repoInfo(dir);
      if (!info) return json(res, 500, { error: "The project's folder is not a git repository on a branch" });
      return json(res, 200, ocm[2] === 'commits'
        ? await projectCommits(info.top, { branch: info.branch, before: q('before'), limit: q('limit'), q: q('q') })
        : await commitDetail(info.top, q('sha'), { maxBytes: Math.min(Math.max(max, 20_000), 1_000_000) }));
    } catch (e) {
      if (e.code === 400 || e.code === 404) return json(res, e.code, { error: e.message });
      return json(res, 500, { error: `Couldn't read the project's history: ${e.message}` });
    }
  }
  if (p === '/api/orch/gate' && req.method === 'GET') return json(res, 200, orch.gateSettings());
  if (p === '/api/orch/gate' && req.method === 'PUT') {
    const r = orch.setGateSettings(await readBody(req));
    return json(res, r.error ? 400 : 200, r);
  }
  const tf = p.match(/^\/api\/orch\/tasks\/(\d+)\/fallbacks$/);
  if (tf && req.method === 'PATCH') {
    const { list, error } = checkFallbacks((await readBody(req)).fallbacks);
    if (error) return json(res, 400, { error });
    const r = orch.setTaskFallbacks(Number(tf[1]), list);
    return json(res, r.error ? r.status : 200, r.error ? { error: r.error } : r);
  }
  // Pin a queued work task to one machine: {node: '<node id>' | 'controller' | null (any machine)}.
  const tro = p.match(/^\/api\/orch\/tasks\/(\d+)\/run-on$/);
  if (tro && req.method === 'PATCH') {
    const node = (await readBody(req)).node;
    if (node != null && typeof node !== 'string') return json(res, 400, { error: 'node must be a machine id or null' });
    const r = orch.setTaskRunOn(Number(tro[1]), node || null);
    return json(res, r.error ? r.status : 200, r.error ? { error: r.error } : r);
  }
  // Manual assignment (#444): start a queued task on one machine now, {node} → {started, taskId, node, warning?} or 409 {error}.
  const tas = p.match(/^\/api\/orch\/tasks\/(\d+)\/assign$/);
  if (tas && req.method === 'POST') {
    const node = (await readBody(req)).node;
    if (typeof node !== 'string' || !node) return json(res, 400, { error: 'node must be a machine id' });
    const r = orch.assignTask(Number(tas[1]), node);
    return json(res, r.error ? r.status : 200, r.error ? { error: r.error } : r);
  }
  // Reflection fallbacks for a project's reflection-queued tasks: {fallbacks: [{agent, model}] | null}, same rules as a chat's.
  const rf = p.match(/^\/api\/orch\/projects\/(\d+)\/reflect-fallbacks$/);
  if (rf && req.method === 'PUT') {
    const { list, error } = checkFallbacks((await readBody(req)).fallbacks);
    if (error) return json(res, 400, { error });
    const r = orch.setReflectFallbacks(Number(rf[1]), list);
    return json(res, r.error ? r.status : 200, r.error ? { error: r.error } : r);
  }
  // A chat's fallbacks: {fallbacks: [{agent, model}] | null}, in order; its queued tasks snapshot the list and move down
  // it when their model is limited (null or [] = they wait). Every entry must be a discovered model of a known agent.
  const cf = p.match(/^\/api\/convos\/([\w-]+)\/fallbacks$/);
  if (cf && req.method === 'PUT') {
    const c = findConvo(cf[1]);
    if (!c) return json(res, 404, { error: 'No such chat' });
    const body = await readBody(req);
    const { list, error } = checkFallbacks(body.fallbacks);
    if (error) return json(res, 400, { error });
    c.fallbacks = list;
    saveConvos();
    broadcastConvos();
    return json(res, 200, publicConvo(c));
  }
  // A chat's reasoning effort: {effort: level | null}. null = the agent's default; a level must be one the chat's agent
  // declares (Claude and Codex only). Chat turns and the project's tasks read it live (at their next session boundary).
  const ce = p.match(/^\/api\/convos\/([\w-]+)\/effort$/);
  if (ce && req.method === 'PUT') {
    const c = findConvo(ce[1]);
    if (!c) return json(res, 404, { error: 'No such chat' });
    const { effort = null } = await readBody(req);
    const levels = agentEfforts(chatAgent(c));
    if (effort !== null && !levels.includes(effort)) {
      return json(res, 400, { error: levels.length ? `effort must be one of ${levels.join(', ')} or null` : `${chatAgent(c)} has no effort levels` });
    }
    c.effort = effort;
    saveConvos();
    applyChatEffort(c);
    broadcastConvos();
    return json(res, 200, publicConvo(c));
  }
  // A chat's persona: {persona: id | null}. Claude chats switch at their next message; its project's planner and tasks
  // take it at their next session start.
  const cpers = p.match(/^\/api\/convos\/([\w-]+)\/persona$/);
  if (cpers && req.method === 'PUT') {
    const c = findConvo(cpers[1]);
    if (!c) return json(res, 404, { error: 'No such chat' });
    const { persona = null } = await readBody(req);
    if (persona !== null && !ext.persona(persona)) return json(res, 400, { error: 'No such persona' });
    c.persona = persona;
    saveConvos();
    broadcastConvos();
    return json(res, 200, publicConvo(c));
  }
  // Skills, MCP servers, subagents and personas (extensions.mjs). GET /api/ext lists all four (/api/ext/<kind> one); POST /api/ext/<kind>
  // saves one (body.prev = the name/id being edited), DELETE /api/ext/<kind>/<name> removes it, PATCH
  // /api/ext/mcp/<name> {enabled} switches a server, POST /api/ext/import {url, agents, replace} adds a skill from GitHub.
  // Adding with a preview: POST /api/ext/import {url, preview: true} or POST /api/ext/import/upload (a raw .zip/.skill body)
  // answers {preview: {id, name, description, files, exists}}; POST /api/ext/import {id, agents, replace} installs it.
  // Every write answers with the new lists; a rejected one is a 400 with the reason.
  if (p === '/api/ext' && req.method === 'GET') return json(res, 200, ext.list());
  // Connectors: GET /api/ext/account[?refresh=1] → the Claude account's {list, error}; POST /api/ext/connect/<name> {signIn?,
  // clientId?, clientSecret?} → {connected, tools} or {authorize: <url for the browser>}; DELETE signs out.
  if (p === '/api/ext/account' && req.method === 'GET') return json(res, 200, await connectors.accountConnectors(url.searchParams.has('refresh')));
  const cxm = p.match(/^\/api\/ext\/connect\/([\w-]{1,64})$/);
  if (cxm) {
    try {
      if (req.method === 'DELETE') connectors.signOut(cxm[1]);
      else if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' });
      const r = req.method === 'POST' ? await connectors.connect(cxm[1], { ...(await readBody(req)), origin: `${isHttps(req) ? 'https' : 'http'}://${req.headers.host}` }) : {};
      return json(res, 200, { ...r, ...ext.list('mcp') });
    } catch (e) {
      if (e instanceof HttpError) throw e;
      return json(res, 400, { error: e.message, ...(e.needsClient && { needsClient: true, redirect: e.redirect }) });
    }
  }
  const exm = p.match(/^\/api\/ext\/(skills|agents|mcp|personas|import)(?:\/([\w.-]{1,100}))?$/);
  if (exm) {
    const [, kind, name] = exm;
    if (req.method === 'GET' && !name && kind !== 'import') return json(res, 200, ext.list(kind)); // e.g. the persona chip's list
    try {
      let item;
      if (kind === 'import' && name === 'upload' && req.method === 'POST') return json(res, 200, { preview: await ext.previewSkill({ zip: await readRaw(req, 25 << 20) }) });
      if (kind === 'import' && !name && req.method === 'POST') {
        const b = await readBody(req);
        if (b.preview) return json(res, 200, { preview: await ext.previewSkill({ url: b.url }) });
        item = b.id ? ext.installSkill(b) : await ext.importSkill(b);
      }
      else if (kind !== 'import' && !name && req.method === 'POST') {
        item = ({ skills: ext.saveSkill, agents: ext.saveAgent, mcp: ext.saveMcp, personas: ext.savePersona })[kind](await readBody(req));
      } else if (kind === 'mcp' && name && req.method === 'PATCH') item = ext.setMcpEnabled(name, (await readBody(req)).enabled);
      else if (kind !== 'import' && name && req.method === 'DELETE') {
        ({ skills: ext.removeSkill, agents: ext.removeAgent, mcp: ext.removeMcp, personas: ext.removePersona })[kind](name);
        if (kind === 'personas') { // chats that used it go back to no persona
          const using = convos.filter((c) => c.persona === name);
          for (const c of using) c.persona = null;
          if (using.length) { saveConvos(); broadcastConvos(); }
        }
      } else return json(res, 405, { error: 'Method not allowed' });
      if (kind === 'mcp' && item?.type === 'http' && item.enabled) connectors.check(item.name).catch(() => {}); // its row says whether it answers or wants a sign-in
      return json(res, 200, { item: item ?? null, ...ext.list() });
    } catch (e) {
      if (e instanceof HttpError) throw e;
      return json(res, 400, { error: e.message, ...(e.exists && { exists: e.exists }) });
    }
  }
  // A user gets their own GitHub's status ({own: true}; linked: false = their projects go to the admin's GitHub).
  if (p === '/api/github' && req.method === 'GET') {
    if (!isAdmin(me)) return json(res, 200, { ...ghUsers.status(me.id), own: true });
    const s = Date.now() - gh.status().checkedAt > 15000 ? await gh.refresh() : gh.status();
    return json(res, 200, s);
  }
  // Import needs the user's own GitHub: the admin's would clone (and push) with the admin's account.
  const importGh = () => (isAdmin(me) ? gh : ghUsers.gh(me.id));
  const NO_OWN_GH = 'Connect your GitHub first: Settings → Account → GitHub';
  // New project → Import from GitHub: the account's repos to pick from (the owner can also type any owner/name or URL).
  if (p === '/api/github/repos' && req.method === 'GET') {
    const g = importGh();
    if (!g) return json(res, 409, { error: NO_OWN_GH, github: false });
    try { return json(res, 200, { repos: await g.listRepos() }); } catch (e) { return json(res, 400, { error: e.message, github: g.status().linked }); }
  }
  // {repo: owner/name | url} → cloned into a new ~/workspace folder, returned as {path, name, repo}; the UI then picks that
  // folder for the next chat. A repo a project already has returns that project ({existing: true}) instead of a second copy.
  if (p === '/api/projects/import' && req.method === 'POST') {
    const body = await readBody(req);
    const spec = parseRepoSpec(body.repo);
    if (!spec) return json(res, 400, { error: 'Give a GitHub repo as owner/name or its URL' });
    const g = importGh();
    if (!g) return json(res, 409, { error: NO_OWN_GH, github: false });
    if (!g.status().linked && !(await g.refresh()).linked) return json(res, 409, { error: 'Link GitHub first: every project gets its own GitHub repo.', github: false });
    const key = (spec.full || spec.url).toLowerCase();
    const have = spec.full && convos.find((c) => c.repo?.full?.toLowerCase() === key && fs.existsSync(c.cwd) && ownsConvo(me, c));
    if (have) return json(res, 200, { path: have.cwd, name: path.basename(have.cwd), repo: have.repo, existing: true });
    const job = `${me.id}\0${key}`; // each user clones with their own GitHub
    if (!importing.has(job)) {
      const name = (spec.full || spec.url).split(/[/:]/).pop().replace(/\.git$/, '');
      const dir = uniqueProjectDir(slugify(name) || 'project');
      importing.set(job, g.clone(spec.full || spec.url, dir).then((repo) => ({ path: dir, name: path.basename(dir), repo })).finally(() => importing.delete(job)));
    }
    try { return json(res, 200, await importing.get(job)); } catch (e) { return json(res, 400, { error: e.message }); }
  }
  // Opens a terminal with GitHub's sign-in already started; the owner finishes it in their browser.
  if (p === '/api/github/link' && req.method === 'POST') {
    await tmux(['kill-session', '-t', '=github']);
    await tmux(['new-session', '-d', '-s', 'github', '-c', WORKSPACE, 'bash -l']);
    await tmux(['send-keys', '-t', '=github:', 'gh auth login --hostname github.com --git-protocol https --web && gh auth setup-git && echo && echo "GitHub is linked. You can close this terminal."', 'Enter']);
    return json(res, 200, { terminal: 'github' });
  }
  if (p === '/api/away' && req.method === 'GET') {
    const since = Number(url.searchParams.get('since')) || 0;
    return json(res, 200, { tasks: orch.finishedSince(since / 1000).filter((t) => ownsPath(me, t.path) && fs.existsSync(t.path)),
      repos: Object.fromEntries(convos.filter((c) => c.repo && ownsConvo(me, c)).map((c) => [c.cwd, c.repo.url])) });
  }
  // Terminals: each is a tmux session running bash; ttyd attaches a browser tab to one by name.
  if (p === '/api/terminals' && req.method === 'GET') return json(res, 200, { terminals: await listTerminals() });
  if (p === '/api/terminals' && req.method === 'POST') {
    const names = new Set((await listTerminals()).map((t) => t.name));
    let n = 1;
    while (names.has(`term-${n}`)) n++;
    const name = `term-${n}`;
    await tmux(['new-session', '-d', '-s', name, '-c', WORKSPACE, 'bash -l']);
    return json(res, 200, { name });
  }
  const tm = p.match(/^\/api\/terminals\/([A-Za-z0-9_-]{1,32})$/);
  if (tm && req.method === 'DELETE') {
    await tmux(['kill-session', '-t', `=${tm[1]}`]);
    return json(res, 200, { ok: true });
  }
  const ot = p.match(/^\/api\/orch\/task\/(\d+)(\/action)?$/);
  if (ot) {
    const id = Number(ot[1]);
    if (ot[2] && req.method === 'POST') {
      const body = await readBody(req);
      const r = orch.taskAction(id, String(body.action || ''), body.value);
      return json(res, r.error ? 400 : 200, r);
    }
    const d = orch.taskDetail(id);
    return d ? json(res, 200, d) : json(res, 404, { error: 'No such task' });
  }
  // The project's latest screenshots from all its tasks (top bar → Screenshots), newest first.
  const osh = p.match(/^\/api\/orch\/projects\/(\d+)\/shots$/);
  if (osh && req.method === 'GET') return json(res, 200, { shots: orch.projectShots(Number(osh[1])) });
  // Manual delegation: GET lists the options (every connected model + usage status), POST {agent, model} reassigns a queued task.
  const od = p.match(/^\/api\/orch\/tasks\/(\d+)\/delegate$/);
  if (od) {
    const id = Number(od[1]);
    if (req.method === 'GET') {
      const v = orch.delegateOptions(id);
      return v ? json(res, 200, v) : json(res, 404, { error: 'No such task' });
    }
    if (req.method === 'POST') {
      const body = await readBody(req);
      const r = orch.delegateTask(id, { agent: String(body.agent || ''), model: body.model || null });
      return json(res, r.error ? r.status || 400 : 200, r.error ? { error: r.error } : r);
    }
  }
  // Owner controls on a running task: pause (stop the session, keep worktree + session; the scheduler skips 'paused'),
  // resume (same session, same agent) and handoff {agent, model, account?} (a fresh session on another agent in the same
  // worktree). Pause and handoff answer once the run has stopped (pending: true if it hasn't yet; it still applies).
  const octl = p.match(/^\/api\/orch\/tasks\/(\d+)\/(pause|resume|handoff)$/);
  if (octl && req.method === 'POST') {
    const id = Number(octl[1]), body = octl[2] === 'handoff' ? await readBody(req) : null;
    const r = octl[2] === 'pause' ? await orch.pauseTask(id) : octl[2] === 'resume' ? orch.resumeTask(id)
      : await orch.handoffTask(id, { agent: String(body.agent || ''), model: body.model || null, account: body.account || null });
    return json(res, r.error ? r.status || 400 : 200, r.error ? { error: r.error } : r);
  }
  // Queue reorder: POST {before: id|null, after: id|null} moves a queued task with its dependent subtree (409 if it
  // would go ahead of a prerequisite, or the task isn't queued).
  const omv = p.match(/^\/api\/orch\/tasks\/(\d+)\/move$/);
  if (omv && req.method === 'POST') {
    const body = await readBody(req);
    const r = orch.moveTask(Number(omv[1]), { before: body.before ?? null, after: body.after ?? null });
    return json(res, r.error ? r.status : 200, r.error ? { error: r.error } : r);
  }
  // Review checkpoints: POST checkpoint inserts one after task :id (its dependents wait for it), approve releases what
  // waits for an awaiting checkpoint, request-changes {note} queues a fix task first and re-arms the checkpoint after it.
  const ock = p.match(/^\/api\/orch\/tasks\/(\d+)\/(checkpoint|approve|request-changes)$/);
  if (ock && req.method === 'POST') {
    const id = Number(ock[1]), body = await readBody(req);
    const r = ock[2] === 'checkpoint' ? orch.insertCheckpoint(id) : ock[2] === 'approve' ? orch.approveCheckpoint(id) : await orch.requestChanges(id, body.note);
    return json(res, r.error ? r.status || 400 : 200, r.error ? { error: r.error } : r);
  }
  // A saved chat message (orchestrator deferMessage): PATCH {text} edits it, DELETE retracts it; 409 once a plan task took it.
  const om = p.match(/^\/api\/orch\/messages\/(\d+)$/);
  if (om && (req.method === 'PATCH' || req.method === 'DELETE')) {
    const body = req.method === 'PATCH' ? await readBody(req) : null;
    if (body && typeof body.text !== 'string') return json(res, 400, { error: 'text is required' });
    const r = orch.changeMessage(Number(om[1]), body ? body.text : null);
    return json(res, r.error ? r.status : 200, r.error ? { error: r.error } : r);
  }
  // Rigor levels 1-5 (#778) the owner picks per project ({rigor} in the project fields below), each with an example
  // task for the same sample request.
  if (p === '/api/orch/rigor-levels' && req.method === 'GET') return json(res, 200, rigorLevelsView());
  // Schedules (orchestrator saveSchedule, cron.mjs): GET lists a project's (?tz= records the owner's browser zone, used
  // for schedules the planner makes), POST {title, command | prompt, cron, tz, done_when?, enabled?, agent?, model?} adds one,
  // PATCH/DELETE /api/orch/schedules/:id edit or remove one, POST …/:id/run runs it now (409 while the last one runs),
  // GET …/:id/runs lists a command schedule's latest runs with their output.
  if (p === '/api/orch/schedules' && req.method === 'GET') {
    if (isAdmin(me)) orch.noteOwnerTz(url.searchParams.get('tz'));
    const all = orch.allSchedules(), projects = all.projects.filter((x) => ownsPath(me, x.path)), ids = new Set(projects.map((x) => x.id));
    return json(res, 200, { ...all, projects, schedules: all.schedules.filter((x) => ids.has(x.project_id)) });
  }
  // ?cron=&tz= → {when, next: [epoch s × 3]} or {error}: the editor's live check of what the owner typed.
  if (p === '/api/orch/cron-preview' && req.method === 'GET') {
    const cron = url.searchParams.get('cron') || '', tz = validTz(url.searchParams.get('tz')) || orch.ownerTz(), next = [];
    try {
      for (let at = Date.now(), n; next.length < 3 && (n = nextRun(cron, at, tz)) != null; at = n) next.push(n / 1000);
    } catch (e) { return json(res, 200, { error: e.message }); }
    return json(res, 200, next.length ? { when: describeCron(cron), next, tz } : { error: 'That never comes round: check the day and month' });
  }
  const osch = p.match(/^\/api\/orch\/projects\/(\d+)\/schedules$/);
  if (osch && req.method === 'GET') {
    orch.noteOwnerTz(url.searchParams.get('tz'));
    return json(res, 200, { schedules: orch.listSchedules(osch[1]), tz: orch.ownerTz() });
  }
  if (osch && req.method === 'POST') {
    const body = await readBody(req);
    orch.noteOwnerTz(body.tz);
    const r = orch.saveSchedule(Number(osch[1]), body);
    return json(res, r.error ? r.status : 200, r);
  }
  const oscr = p.match(/^\/api\/orch\/schedules\/(\d+)\/runs$/);
  if (oscr && req.method === 'GET') {
    const r = orch.scheduleRuns(Number(oscr[1]));
    return json(res, r.error ? r.status : 200, r);
  }
  const osc = p.match(/^\/api\/orch\/schedules\/(\d+)(\/run)?$/);
  if (osc && (req.method === 'PATCH' || req.method === 'DELETE' || (osc[2] && req.method === 'POST'))) {
    const id = Number(osc[1]);
    let r;
    if (osc[2]) r = orch.runScheduleNow(id);
    else if (req.method === 'DELETE') r = orch.deleteSchedule(id);
    else r = orch.editSchedule(id, await readBody(req));
    return json(res, r.error ? r.status : 200, r);
  }
  // The project's fields (perpetual, autonomous, priority, mode, status, rigor, reflectDirection, removeRoute).
  const op = p.match(/^\/api\/orch\/project\/(\d+)$/);
  if (op && (req.method === 'POST' || req.method === 'PATCH')) {
    const r = orch.projectAction(Number(op[1]), await readBody(req));
    return json(res, r.error ? 400 : 200, r);
  }
  // ?node=<id>: a worker machine's rows (remote-login.mjs), from its inventory; sign-ins are proxied over the hub.
  const rnode = url.searchParams.get('node');
  if (rnode && rnode !== 'controller' && p.startsWith('/api/connections')) {
    if (!remoteLogins) return json(res, 503, { error: 'cluster unavailable' });
    let r;
    const rc = p.match(/^\/api\/connections\/([\w-]+)\/(start|code|cancel|logout)$/);
    if (p === '/api/connections' && req.method === 'GET') {
      const list = remoteLogins.list(rnode);
      r = list ? { status: 200, connections: list } : { status: 404, error: 'No such machine' };
    } else if (p === '/api/connections/refresh' && req.method === 'POST') r = remoteLogins.refresh(rnode);
    else if (rc && req.method === 'POST') {
      const [, id, action] = rc, body = await readBody(req);
      r = action === 'start' ? remoteLogins.start(rnode, id) : action === 'code' ? remoteLogins.submitCode(rnode, id, body.code)
        : action === 'cancel' ? remoteLogins.cancel(rnode, id) : await remoteLogins.logout(rnode, id, body);
    } else r = { status: 404, error: 'Not found' };
    const { status, ...body } = r;
    return json(res, status, body);
  }
  if (p === '/api/connections' && req.method === 'GET') {
    if (Date.now() - gh.status().checkedAt > 15000) await gh.refresh();
    return json(res, 200, { connections: connList() });
  }
  // The Connections modal's Refresh: re-checks every sign-in and version, then answers with the rows. Model lists refresh
  // once a day (models.mjs) and limits from the usage card, so neither is fetched here.
  if (p === '/api/connections/refresh' && req.method === 'POST') {
    clearLoginCache();
    await Promise.all([gh.refresh(), ...Object.keys(AGENTS).map(readVersion)].map((x) => x.catch(() => {})));
    return json(res, 200, { connections: connList() });
  }
  // The usage card's refresh for one agent: its only limit check (at most one per agent per minute).
  const lr = p.match(/^\/api\/limits\/([\w-]+)\/refresh$/);
  if (lr && req.method === 'POST') {
    if (!isAgent(lr[1])) return json(res, 404, { error: 'No such agent' });
    await limitStore.refresh([lr[1]]).catch(() => {});
    return json(res, 200, { limits: limitStore.get(lr[1]) });
  }
  const cn = p.match(/^\/api\/connections\/([\w-]+)\/(start|code|cancel|logout)$/);
  if (cn && req.method === 'POST') {
    const [, id, action] = cn;
    const r = action === 'start' ? await connections.start(id, await readBody(req))
      : action === 'code' ? await connections.submitCode(id, (await readBody(req)).code)
      : action === 'cancel' ? await connections.cancel(id) : await connections.logout(id, await readBody(req));
    const { status, ...body } = r;
    return json(res, status, body);
  }
  // Starred screenshots are kept past the 3-day cleanup (retention.mjs): {ids}; POST {id, on} stars or unstars one.
  if (p === '/api/media/stars') {
    if (req.method === 'GET') return json(res, 200, { ids: [...readStars(DATA)] });
    if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' });
    const { id, on } = await readBody(req);
    if (!MEDIA_ID_RE.test(id || '')) return json(res, 400, { error: 'Bad media id' });
    if (on && !fs.existsSync(path.join(DATA, 'media', id))) return json(res, 404, { error: 'That screenshot was already deleted' });
    const ids = [...setStar(DATA, id, !!on)];
    for (const ws of allClients) send(ws, { t: 'media_stars', ids });
    return json(res, 200, { ids });
  }
  if (p.startsWith('/api/media/') && req.method === 'GET') {
    const id = p.slice('/api/media/'.length);
    if (!MEDIA_ID_RE.test(id)) return json(res, 400, { error: 'Bad media id' });
    return fs.readFile(path.join(DATA, 'media', id), (err, buf) => {
      if (err) return json(res, 404, { error: 'Not found' });
      res.writeHead(200, { 'Content-Type': MEDIA_TYPES[id.split('.')[1]], 'Content-Length': buf.length,
        'Cache-Control': 'private, max-age=31536000, immutable', 'Content-Security-Policy': "default-src 'none'; sandbox" });
      res.end(buf);
    });
  }
  if (p === '/api/agents') {
    // models: [{id, label, description?, default?}] from the CLI; empty with modelsError ('not signed in', 'loading', or why discovery failed).
    return json(res, 200, { agents: Object.values(AGENTS).map((a) => {
      const { models, error, at } = modelCatalog(a.id);
      return { id: a.id, label: a.label, efforts: agentEfforts(a.id), available: !!a.available(), loggedIn: !!a.available() && a.loggedIn(), models, modelsError: error || null, modelsAt: at, login: a.login };
    }) });
  }
  if (p === '/api/projects') {
    const list = listFolders(WORKSPACE).filter((f) => ownsPath(me, f.path)).map((f) => {
      const chats = convos.filter((c) => c.cwd === f.path);
      return { ...f, chats: chats.length, lastUsed: Math.max(f.mtime, ...chats.map((c) => c.updatedAt)) };
    });
    list.sort((a, b) => b.lastUsed - a.lastUsed);
    return json(res, 200, { root: WORKSPACE, projects: list });
  }
  if (p === '/api/folders') {
    try {
      const dir = safeCwd(url.searchParams.get('path') || WORKSPACE);
      // A user browses only the workspace's top level (their own projects) and inside those.
      const top = isAdmin(me) ? null : convos.filter((c) => ownsConvo(me, c)).map((c) => c.cwd);
      // By real path, so a link inside a project never lists a folder outside it.
      const real = (d) => { try { return fs.realpathSync(d); } catch { return null; } }, at = top && real(dir);
      if (top && dir !== WORKSPACE && !top.map(real).some((d) => d && (at === d || at?.startsWith(d + path.sep)))) return json(res, 403, { error: NOT_YOURS });
      const crumbs = [];
      for (let d = dir; ; d = path.dirname(d)) {
        crumbs.unshift({ name: d === HOME ? '~' : path.basename(d), path: d });
        if (d === HOME) break;
      }
      const folders = listFolders(dir).filter((f) => !top || dir !== WORKSPACE || top.includes(f.path));
      return json(res, 200, { path: dir, home: HOME, workspace: WORKSPACE, crumbs: top ? crumbs.filter((c) => c.path.startsWith(WORKSPACE)) : crumbs, folders });
    } catch (e) { return json(res, 400, { error: e.message }); }
  }

  res.writeHead(404); res.end('Not found');
}
// Uploads (POST /api/files/upload, /api/uploads) outlast node's 5-minute whole-request limit; headersTimeout still applies.
server.requestTimeout = 0;

// ---------- WebSocket ----------
// Big frames go compressed (owner, 2026-10-12: switching projects on the phone was slow): a chat's history is 100–700 KB
// of JSON, ~5× smaller deflated for ~5 ms of CPU. Ticks, deltas and other small frames skip it.
const wss = new WebSocketServer({ noServer: true, perMessageDeflate: { threshold: 16 * 1024, zlibDeflateOptions: { level: 1 } } });
server.on('upgrade', (req, socket, head) => {
  try { handleUpgrade(req, socket, head); } catch (e) {
    console.error('upgrade error', req.url, e);
    socket.destroy();
  }
});
function handleUpgrade(req, socket, head) {
  const p = new URL(req.url, 'http://x').pathname;
  // Caddy's forward_auth copies the terminal's WebSocket upgrade headers onto its auth check,
  // so the check arrives here instead of the normal request handler.
  if (p === '/auth/check') {
    const ok = isAdmin(sessionUser(req)) && sameOrigin(req);
    socket.end(`HTTP/1.1 ${ok ? '200 OK' : '401 Unauthorized'}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
    return;
  }
  if (p === WS_PATH) { if (cluster) return cluster.handleUpgrade(req, socket, head); socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n'); return socket.destroy(); }
  if (p !== '/ws' || !isAuthed(req) || chatOnly(sessionUser(req)) || !sameOrigin(req)) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    return socket.destroy();
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
}

wss.on('connection', (ws, req) => {
  ws.user = sessionUser(req); // forClient filters every message by it
  allClients.add(ws);
  ws.orchSent = new Set(); // sendHistory
  // Without a listener a bad frame crashes the server: Caddy 2.6 sends an unmasked close frame on every reload.
  ws.on('error', (e) => console.error('[ws] client socket error:', e.message));
  let current = null;
  const token = sessionToken(req);
  const alive = setInterval(() => {
    syncSessions();
    const s = sessions[token];
    ws.user = s && users.get(s.user || ADMIN_ID);
    if (!s || s.exp < Date.now() || !ws.user || chatOnly(ws.user)) ws.close(4001, 'signed out');
    else if (ws.readyState === 1) ws.ping();
  }, Number(process.env.CW_WS_KEEPALIVE_MS) || 30e3);

  send(ws, { t: 'convos', convos: convos.map(publicConvo) });
  if (history.length) send(ws, { t: 'mtick', s: history[history.length - 1], sampleMs: SAMPLE_MS });
  send(ws, { t: 'usage', usage });
  version.ready.then(() => send(ws, { t: 'version', running: version.running(), maxAttachments: MAX_ATTACHMENTS }));

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
    // A sync throw in a 'message' listener is uncaught and would exit the process.
    try { handleMessage(msg); } catch (e) {
      console.error('[ws] message handler failed', e);
      send(ws, { t: 'error', text: 'bad request' });
    }
  });

  function handleMessage(msg) {
    const admin = isAdmin(ws.user);
    if (admin && browserViews.handle(ws, msg)) return;
    if (msg.t === 'metrics_sub') {
      ws.metricsSub = !!msg.on;
      if (ws.metricsSub) metrics(Infinity).then((d) => send(ws, { t: 'mdetail', d })).catch(() => {});
      return;
    }
    if (msg.t === 'usage_refresh') {
      if (!admin) return;
      refreshUsage().catch((e) => console.error('[usage] refresh failed', e));
      return;
    }
    const convo = msg.cid && ownsConvo(ws.user, findConvo(msg.cid)) ? findConvo(msg.cid) : null;
    if (msg.t === 'open') {
      if (current) subscribers.get(current)?.delete(ws);
      current = convo ? convo.id : null;
      if (!convo) return;
      if (!subscribers.has(convo.id)) subscribers.set(convo.id, new Set());
      subscribers.get(convo.id).add(ws);
      sendHistory(ws, convo, typeof msg.since === 'string' ? msg.since : null);
      const pulling = freshening.get(convo.cwd);
      if (pulling) send(ws, { t: 'gitpull', cid: convo.id, state: pulling.state, pulled: pulling.pulled });
      else freshen(convo);
      return;
    }
    if (msg.t === 'older') { // "Show earlier messages": the window ending at byte msg.before (chat-log.mjs logWindow)
      if (!convo || !(msg.before > 0)) return;
      send(ws, { t: 'older', cid: convo.id, before: msg.before, ...logWindow(logPath(convo.id), msg.before) });
      return;
    }
    if (msg.t === 'owatch') {
      if (msg.on && !admin && !ownsPath(ws.user, orch.pathOf('task', msg.taskId))) return;
      orch.watchTask(ws, Number(msg.taskId) || null, !!msg.on);
      return;
    }
    if (!convo) return;
    switch (msg.t) {
      case 'send': {
        // attachments: upload ids (POST /api/uploads), copied into the project before the turn; a message may be only files.
        const text = typeof msg.text === 'string' ? msg.text : '';
        const ids = Array.isArray(msg.attachments) ? msg.attachments.filter((x) => typeof x === 'string').slice(0, MAX_ATTACHMENTS) : [];
        if (!text.trim() && !ids.length) break;
        // A user at an admin-set cap for this chat's model gets no turn (users.mjs); the admin is never capped.
        const capped = capRefusal(convo);
        if (capped) { emit(convo.id, { t: 'error', text: capped }); break; }
        if (convo.mode === 'orchestrator' && !canOrchestrate(ws.user)) { send(ws, { t: 'error', cid: convo.id, text: `${NO_ORCH_MODE}. Switch this chat to another mode to keep working.` }); break; }
        let files = [];
        try { files = ids.length ? placeUploads(DATA, ids, convo.cwd) : []; }
        catch (e) { emit(convo.id, { t: 'error', text: `Couldn't attach the files: ${e?.message || e}` }); break; }
        if (!text.trim() && !files.length) break;
        // now: Cmd/Ctrl+Enter mid-reply, straight past the queue.
        freshen(convo).then(async () => { // on the latest version only
          if (!chatBusy(convo)) sendHeld(convo);
          const it = await sendUserMessage(convo, text, files, { hold: !!msg.now });
          if (msg.now && it?.id) await sendQueuedNow(convo, it.id);
        })
          .catch((e) => emit(convo.id, { t: 'error', text: String(e?.message || e) }));
        break;
      }
      case 'perm_reply':
        answerPermission(convo, msg);
        break;
      case 'interrupt':
        stopReply(convo, ws).catch((e) => console.error('[chat] stop failed', convo.id, e));
        break;
      case 'queue_now': // a queued message's Send now, Edit and Remove
        sendQueuedNow(convo, msg.id).catch((e) => emit(convo.id, { t: 'error', text: String(e?.message || e) }));
        break;
      case 'queue_edit':
      case 'queue_remove':
        unqueue(convo, msg.id).then((it) => {
          if (!it) send(ws, { t: 'queue_gone', cid: convo.id });
          else if (msg.t === 'queue_edit') send(ws, { t: 'unqueued', cid: convo.id, edit: true, items: [{ text: it.text, attachments: it.files.map(attachmentView) }] });
        }).catch((e) => console.error('[chat] unqueue failed', convo.id, e));
        break;
      case 'set_mode':
        if (msg.mode === 'orchestrator' && !canOrchestrate(ws.user)) { send(ws, { t: 'error', text: NO_ORCH_MODE }); send(ws, { t: 'mode', cid: convo.id, mode: convo.mode }); break; }
        if (MODES.includes(msg.mode)) {
          const was = convo.mode;
          convo.mode = msg.mode;
          saveConvos();
          runtimes.get(convo.id)?.q.setPermissionMode(sdkMode(msg.mode)).catch(() => {});
          broadcast(convo.id, { t: 'mode', mode: msg.mode });
          if (msg.mode === 'orchestrator' && was !== 'orchestrator') {
            orch.setConvoMode(convo, 'orchestrator');
            broadcast(convo.id, { t: 'osnapshot', orch: orch.convoSnapshot(convo) });
          } else if (was === 'orchestrator' && msg.mode !== 'orchestrator') {
            orch.setConvoMode(convo, msg.mode);
            emit(convo.id, { t: 'notice', text: 'Orchestrator Mode off: queued tasks keep running; no new tasks will be added. Switch back to plan new work.' });
          }
        }
        break;
      case 'set_model': {
        // No agent = Claude; an unknown one is refused and the chat keeps its agent.
        if (msg.agent != null && !isAgent(msg.agent)) { send(ws, { cid: convo.id, t: 'error', text: `Unknown agent: ${String(msg.agent)}` }); break; }
        const agent = msg.agent ?? 'claude';
        convo.model = typeof msg.model === 'string' ? msg.model : '';
        convo.agent = agent;
        // A new chat's draft effort rides along (one message, so it is checked against the agent it was picked for);
        // otherwise switching agents clamps the chat's effort to the nearest level the new one takes.
        const was = convo.effort ?? null;
        if (msg.effort === null || agentEfforts(agent).includes(msg.effort)) convo.effort = msg.effort;
        else if (convo.effort && agentEfforts(agent).length) convo.effort = clampEffort(agent, convo.effort);
        saveConvos();
        orch?.syncConvoModel(convo);
        if ((convo.effort ?? null) !== was) broadcastConvos();
        // The Claude runtime is only kept while the chat is on Claude.
        if (agent === 'claude') runtimes.get(convo.id)?.q.setModel(convo.model || undefined).then(() => applyChatEffort(convo), () => {});
        else if (runtimes.has(convo.id)) { // what was waiting goes to the new agent
          retireRuntime(runtimes, convo.id);
          broadcast(convo.id, { t: 'busy', busy: false });
          broadcastConvos();
          releaseQueue(convo.id);
          if (!chatBusy(convo)) sendHeld(convo);
        }
        broadcast(convo.id, { t: 'model', agent, model: convo.model });
        break;
      }
    }
  }

  ws.on('close', () => {
    clearInterval(alive);
    allClients.delete(ws);
    orch?.unwatch(ws);
    browserViews.drop(ws);
    if (current) subscribers.get(current)?.delete(ws);
  });
});

if (process.argv[2] === 'set-password') {
  const pw = process.argv[3];
  if (!pw || pw.length < 8) { console.error('Usage: node server.mjs set-password <new password, 8+ chars>'); process.exit(1); }
  users.setAdminPassword(pw);
  writeJSON('sessions.json', {});
  console.log("The admin's password is updated. Everyone has been signed out.");
  process.exit(0);
} else {
  // Repo links are refreshed from each folder's git origin before serving, so the API never returns a stale one.
  refreshAllRepos().catch((e) => console.error('[github] repo refresh failed', e))
    .finally(() => server.listen(PORT, '127.0.0.1', () => {
      console.log(`agent-orch on 127.0.0.1:${PORT}`);
      try { fs.writeFileSync(path.join(DATA, 'agent-api.json'), JSON.stringify({ url: `http://127.0.0.1:${PORT}`, key: AGENT_KEY }), { mode: 0o600 }); fs.chmodSync(path.join(DATA, 'agent-api.json'), 0o600); }
      catch (e) { console.error('[previews] agent-api.json not written', e.message); }
    }));
  // Live previews: Caddy gets every saved one and each restarts (an earlier run's processes are stopped first).
  if (!NO_ORCH) previews.startAll().catch((e) => console.error('[previews] start failed', e));
  // Keys already in projects' .env files (and their schedules.json) show up without waiting for each project's next commit.
  setTimeout(() => { for (const dir of new Set(convos.map((c) => c.cwd))) if (dir && fs.existsSync(dir)) { saveProjectKeys(dir, { quiet: true }); saveProjectSchedules(dir, { quiet: true }); } }, 5000).unref();
  // Browser runs start only the pinned local @playwright/mcp (never npx at run time): installed here when it's missing.
  ensurePlaywrightMcp().then((r) => (r.ok ? r.installed && console.log(`[browser] installed ${r.cli}`) : console.error(`[browser] ${r.error}`)), () => {});
}
