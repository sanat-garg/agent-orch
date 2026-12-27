'use strict';
// ---------- Skills & connectors: skills, connectors (MCP servers), subagents and personas (server: extensions.mjs, connectors.mjs, /api/ext*) ----------
// The composer's #toolsBtn, the phone's '+' sheet, the palette or Settings opens the sheet (#extModal) on one kind's tab: its list, and an editor that takes the list's
// place (Back, Cancel or Esc returns, asking first when something was typed). The composer's persona chip (#personaChip)
// picks the open chat's persona, or the next new chat's. Loaded after app.js and uses its helpers ($, el, api, toast,
// store, state, currentConvo, menuOpt, bindMenu, openSettings, closeSettings, CM).
const EX = { data: null, err: '', tab: 'skills', edit: null, dirty: false, saving: false, lastFocus: null, fromSettings: false, seq: 0, personas: null, draft: store.get('cw.persona') || null, q: {}, src: 'all' };
const EX_KINDS = {
  skills: { label: 'Skills', one: 'skill', many: 'skills', key: (s) => s.folder,
    sub: 'Instructions, and any files they need, that an agent loads when a task calls for them. Saved in ~/.claude/skills and ~/.codex/skills, so chats, tasks and the Terminal all use them. Skills synced from your Claude account show here too.',
    empty: 'No skills yet. Add one from GitHub or a .zip file (drop it here), or write your own.' },
  mcp: { label: 'Connectors', one: 'connector', many: 'connectors', key: (s) => s.name,
    sub: 'Connect your apps, such as Notion or Linear, so chats and Orchestrator tasks can use them. The ones switched on are available in every project.',
    empty: 'No connectors yet.' },
  agents: { label: 'Subagents', one: 'subagent', many: 'subagents', key: (a) => a.file,
    sub: 'Specialists Claude Code can hand part of a task to, each with its own instructions, tools and model. Saved in ~/.claude/agents. Claude Code only: Codex has no subagents.',
    empty: 'No subagents yet.' },
  personas: { label: 'Personas', one: 'persona', many: 'personas', key: (p) => p.id,
    sub: "How a chat's agents work and talk. Pick one per chat with the persona button next to the model; the chat's planner and tasks follow it too.",
    empty: 'No personas yet. Start from a suggestion or write your own.' },
};
const EX_AGENT_NAMES = { claude: 'Claude', codex: 'Codex' };
const EX_SOURCES = [['all', 'All'], ['local', 'Local'], ['synced', 'Synced']]; // the skills search's source filter
const EX_MCP_TYPES = [['http', 'URL'], ['stdio', 'Command'], ['sse', 'SSE (older)']];
const EX_MODELS = [['', 'Default'], ['inherit', 'Same as the chat'], ['fable', 'Fable'], ['opus', 'Opus'], ['sonnet', 'Sonnet'], ['haiku', 'Haiku']];
// Hosted servers that let agent-orch register itself, so connecting is one sign-in (checked 2026-12-27: each one's OAuth
// metadata has a registration_endpoint; Hugging Face answers without a sign-in).
const EX_CONNECTORS = [
  ['Notion', 'Pages and databases', 'https://mcp.notion.com/mcp'],
  ['Linear', 'Issues and projects', 'https://mcp.linear.app/mcp'],
  ['Canva', 'Designs', 'https://mcp.canva.com/mcp'],
  ['Atlassian', 'Jira and Confluence', 'https://mcp.atlassian.com/v1/mcp'],
  ['Airtable', 'Bases and records', 'https://mcp.airtable.com/mcp'],
  ['Stripe', 'Payments and customers', 'https://mcp.stripe.com'],
  ['Intercom', 'Conversations and contacts', 'https://mcp.intercom.com/mcp'],
  ['Zapier', 'Actions in thousands of apps', 'https://mcp.zapier.com/api/mcp/mcp'],
  ['Sentry', 'Errors and releases', 'https://mcp.sentry.dev/mcp'],
  ['Supabase', 'Databases', 'https://mcp.supabase.com/mcp'],
  ['Vercel', 'Deployments and logs', 'https://mcp.vercel.com'],
  ['Cloudflare', 'Workers, DNS and analytics', 'https://mcp.cloudflare.com/mcp'],
  ['Hugging Face', 'Models, datasets and papers', 'https://huggingface.co/mcp'],
];
const EX_ACCOUNT_URL = 'https://claude.ai/settings/connectors';
const EX_MCP_EXAMPLES = [
  { label: 'Playwright (browser)', name: 'playwright', type: 'stdio', commandLine: 'npx -y @playwright/mcp@latest --headless' },
  { label: 'Context7 (library docs)', name: 'context7', type: 'http', url: 'https://mcp.context7.com/mcp' },
];
const EX_PERSONA_STARTERS = [
  { name: 'Staff engineer', description: 'Pragmatic, simple designs, tested', prompt: 'You are a pragmatic staff engineer. Prefer the simplest design that works and fits the existing code. Explain trade-offs in a sentence or two, push back on scope creep, add tests for what you change, and leave the code cleaner than you found it.' },
  { name: 'Product designer', description: 'Hierarchy, spacing, accessibility', prompt: 'You are a senior product designer who writes code. Care about visual hierarchy, spacing, typography, dark mode, accessibility and small-screen layouts, and follow platform conventions. Check UI changes with screenshots before calling them done.' },
  { name: 'Security reviewer', description: 'Finds and fixes security gaps', prompt: 'You are a security engineer. Look for injection, broken authentication and permissions, secrets in code or logs, unsafe defaults and missing input validation. Fix what you find, and add a test that proves each fix.' },
  { name: 'Teacher', description: 'Explains what and why, plainly', prompt: 'You are a patient teacher. Explain what you are doing and why in plain language, define jargon the first time it comes up, keep answers short, and end with one thing worth learning next.' },
];

// ----- data
async function exLoad() {
  try { exApply(await api('/api/ext')); EX.err = ''; } catch (e) { EX.err = e.message; }
  exRender();
}
async function exLoadPersonas() {
  try { EX.personas = (await api('/api/ext/personas')).personas || []; } catch { return; }
  if (EX.data) EX.data.personas = EX.personas;
  exRenderChip();
}
function exApply(r) {
  EX.data = { ...EX.data };
  for (const k of Object.keys(EX_KINDS)) if (Array.isArray(r[k])) EX.data[k] = r[k];
  if (r.paths) EX.data.paths = r.paths;
  EX.personas = EX.data.personas || EX.personas;
  exCounts();
  exRenderChip();
}
// Settings → Agents → Skills & connectors: one line summing up what is set up ("2 skills · 1 connector"), connectors that are on only.
function exCounts() {
  if (!EX.data) return;
  const names = { skills: ['skill', 'skills'], mcp: ['connector', 'connectors'], agents: ['subagent', 'subagents'], personas: ['persona', 'personas'] };
  const parts = Object.entries(names).map(([k, [one, many]]) => {
    const list = EX.data[k] || [], n = k === 'mcp' ? list.filter((s) => s.enabled !== false).length : list.length;
    return n ? `${n} ${n === 1 ? one : many}` : null;
  }).filter(Boolean);
  $('stExtSummary').textContent = parts.length ? parts.join(' · ') : 'Skills, connectors, subagents and personas';
}

// ----- sheet
// fromSettings: opened from a Settings row, so closing returns to Settings and the header shows "‹ Settings".
function exOpen(tab = EX.tab, { fromSettings = false } = {}) {
  const m = $('extModal');
  if (m.hidden) { EX.lastFocus = document.activeElement; EX.fromSettings = fromSettings; EX.q = {}; EX.src = 'all'; $('extBody').replaceChildren(); }
  $('extBackSettings').hidden = !EX.fromSettings;
  EX.tab = EX_KINDS[tab] ? tab : 'skills';
  EX.edit = null;
  EX.dirty = false;
  m.hidden = false;
  exTabs();
  exRender();
  exLoad(); // skills and subagents can change on disk, so every open reads them again
  $(`extTab-${EX.tab}`).focus();
}
function exClose() {
  if (!exDiscardOk()) return;
  $('extModal').hidden = true;
  EX.edit = null;
  EX.dirty = false;
  (EX.lastFocus?.isConnected ? EX.lastFocus : $('settingsBtn')).focus?.();
  if (EX.fromSettings) { EX.fromSettings = false; openSettings(); }
}
const exDiscardOk = () => !EX.dirty || confirm('Discard your changes?');
function exTabs() {
  for (const b of $('extTabs').querySelectorAll('[role="tab"]')) {
    const on = b.dataset.tab === EX.tab;
    b.setAttribute('aria-selected', String(on));
    b.tabIndex = on ? 0 : -1;
  }
  $('extBody').setAttribute('aria-labelledby', `extTab-${EX.tab}`);
}
function exSelectTab(tab) {
  if (tab === EX.tab && !EX.edit) return;
  if (!exDiscardOk()) return;
  EX.tab = tab;
  EX.edit = null;
  EX.dirty = false;
  exTabs();
  exRender();
}
$('extTabs').addEventListener('click', (e) => { const b = e.target.closest('[role="tab"]'); if (b) exSelectTab(b.dataset.tab); });
$('extTabs').addEventListener('keydown', (e) => {
  const tabs = [...$('extTabs').querySelectorAll('[role="tab"]')], i = tabs.indexOf(document.activeElement);
  const j = e.key === 'ArrowRight' ? i + 1 : e.key === 'ArrowLeft' ? i - 1 : e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : null;
  if (j == null || i < 0) return;
  e.preventDefault();
  const t = tabs[(j + tabs.length) % tabs.length];
  t.focus();
  exSelectTab(t.dataset.tab);
});
$('extModal').addEventListener('click', (e) => { if (e.target.closest('[data-close]')) exClose(); });
{ // "‹ Settings", above the title; shown only when the sheet was opened from Settings (closing goes back there too)
  const back = exBtn('', 'link-btn ext-back ext-back-settings', () => exClose());
  back.id = 'extBackSettings';
  back.hidden = true;
  back.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path d="M15 6l-6 6 6 6" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>';
  back.append(el('span', null, 'Settings'));
  back.setAttribute('aria-label', 'Back to Settings');
  $('extTitle').before(back);
}
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || $('extModal').hidden || CM.open) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  if (EX.edit) exBack();
  else if (e.target.closest?.('.ext-q') && e.target.value) exClearSearch(); // Esc in a search clears it first
  else exClose();
}, true);
// Settings → Skills & connectors rows (their counts load with the sheet).
for (const b of document.querySelectorAll('[data-ext-open]')) b.addEventListener('click', () => { closeSettings(); exOpen(b.dataset.extOpen, { fromSettings: true }); });
$('settingsBtn').addEventListener('click', () => exLoad());

// ----- list
// The list view is a stable top (blurb, actions, search) over a results area. Typing, a reload or an MCP toggle only
// rebuilds the results, so the search field and its focus survive; the top is rebuilt on a tab change or after an editor.
// The search (per tab, plus All/Local/Synced for skills) only hides rows: EX.data stays whole and nothing is fetched.
function exRender() {
  if ($('extModal').hidden || EX.edit) return; // an open editor is never rebuilt under the owner's typing
  const body = $('extBody');
  let top = body.querySelector(':scope > .ext-top'), res = body.querySelector(':scope > .ext-results');
  if (!top || !res || top.dataset.tab !== EX.tab) {
    top = exTop();
    res = el('div', 'ext-results');
    body.replaceChildren(top, res);
    body.scrollTop = 0;
  }
  exResults(top, res);
}
function exTop() {
  const k = EX_KINDS[EX.tab], top = el('div', 'ext-top');
  top.dataset.tab = EX.tab;
  top.append(el('p', 'ext-sub', k.sub));
  const acts = el('div', 'ext-acts');
  acts.append(EX.tab === 'skills' || EX.tab === 'mcp' ? exBtn(`Add ${k.one}`, 'btn small primary', () => exEdit(null, 'add')) : exBtn(`New ${k.one}`, 'btn small primary', () => exEdit(null)));
  top.append(acts);
  const bar = el('div', 'ext-search');
  bar.setAttribute('role', 'search');
  const field = el('div', 'ext-search-field');
  field.insertAdjacentHTML('beforeend', '<svg class="ext-search-ico" viewBox="0 0 24 24" width="15" height="15" aria-hidden="true"><circle cx="11" cy="11" r="6.5" fill="none" stroke="currentColor" stroke-width="2"/><path d="M16 16l4.5 4.5" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>');
  const q = exInput('q', EX.q[EX.tab] || '', { placeholder: `Search ${k.label.toLowerCase()}`, type: 'search' });
  q.className = 'ext-q';
  q.setAttribute('aria-label', `Search ${k.label}`);
  q.setAttribute('enterkeyhint', 'search');
  q.addEventListener('input', () => { EX.q[EX.tab] = q.value; exRender(); });
  const clear = exBtn('', 'ext-q-clear', () => exClearSearch());
  clear.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path d="M7 7l10 10M17 7L7 17" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>';
  clear.setAttribute('aria-label', 'Clear search');
  field.append(q, clear);
  bar.append(field);
  if (EX.tab === 'skills') {
    const src = el('div', 'ext-src');
    src.setAttribute('role', 'group');
    src.setAttribute('aria-label', 'Source');
    for (const [v, label] of EX_SOURCES) {
      const b = exBtn(label, null, () => { EX.src = v; exRender(); });
      b.dataset.src = v;
      src.append(b);
    }
    bar.append(src);
  }
  const count = el('p', 'ext-count');
  count.setAttribute('aria-live', 'polite');
  bar.append(count);
  top.append(bar);
  return top;
}
// The line under a row's name, which the search also matches.
const exSummary = (it) => (EX.tab === 'mcp' ? it.commandLine || it.url : EX.tab === 'personas' ? it.description || it.prompt : it.description) || '';
// Rows of the open tab that match its search (every word, in the name or the summary) and, for skills, the source.
function exMatches(items) {
  const words = (EX.q[EX.tab] || '').toLowerCase().split(/\s+/).filter(Boolean), src = EX.tab === 'skills' ? EX.src : 'all';
  return items.filter((it) => (src === 'all' || (it.source || 'local') === src)
    && words.every((w) => `${it.name}\n${exSummary(it)}`.toLowerCase().includes(w)));
}
function exResults(top, res) {
  const k = EX_KINDS[EX.tab], items = EX.data?.[EX.tab];
  const query = (EX.q[EX.tab] || '').trim(), src = EX.tab === 'skills' ? EX.src : 'all', filtering = !!query || src !== 'all';
  const bar = top.querySelector('.ext-search');
  bar.hidden = !items?.length && !filtering; // nothing to search yet; kept while a search is on so focus never drops
  bar.querySelector('.ext-q-clear').hidden = !query;
  for (const b of bar.querySelectorAll('.ext-src button')) b.setAttribute('aria-pressed', String(b.dataset.src === src));
  const count = bar.querySelector('.ext-count'), frag = document.createDocumentFragment();
  const noun = (n) => (n === 1 ? k.one : k.many);
  if (!items) { count.textContent = ''; frag.append(el('p', 'ext-empty', EX.err ? `Couldn't load: ${EX.err}` : 'Loading…')); }
  else if (!items.length) { count.textContent = ''; frag.append(el('p', 'ext-empty', k.empty)); }
  else {
    const shown = exMatches(items);
    count.textContent = filtering ? `${shown.length} of ${items.length} ${noun(items.length)}` : `${items.length} ${noun(items.length)}`;
    if (!shown.length) {
      const where = src === 'all' ? '' : ` ${EX_SOURCES.find(([v]) => v === src)[1].toLowerCase()}`;
      const p = el('p', 'ext-empty ext-nomatch', query ? `No${where} ${k.many} match “${query}”.` : `No${where} ${k.many}.`);
      p.append(' ', exBtn('Clear search', 'link-btn', () => exClearSearch()));
      frag.append(p);
    } else {
      const ul = el('ul', 'ext-list');
      ul.setAttribute('aria-label', k.label);
      for (const it of shown) ul.append(exRow(it));
      frag.append(ul);
    }
  }
  if (EX.tab === 'mcp') frag.append(exAccount());
  // A reload (the server's change notice after a save) rebuilds the rows: keep focus on the same row's button.
  const had = res.contains(document.activeElement) ? document.activeElement : null, key = had?.closest('.ext-item')?.querySelector('.ext-open')?.dataset.key;
  res.replaceChildren(frag);
  const row = key != null && res.querySelector(`.ext-open[data-key="${CSS.escape(key)}"]`)?.parentElement;
  if (row) ([...row.children].find((c) => c.className === had.className) || row.firstChild).focus();
}
// Clear: the open tab's words and the skills source, then back to the search field.
function exClearSearch() {
  EX.q[EX.tab] = '';
  if (EX.tab === 'skills') EX.src = 'all';
  const q = $('extBody').querySelector('.ext-q');
  if (q) q.value = '';
  exRender();
  q?.focus();
}
function exBtn(label, cls, onclick) {
  const b = el('button', cls, label);
  b.type = 'button';
  b.onclick = onclick;
  return b;
}
function exRow(it) {
  const li = el('li', 'ext-item'), open = el('button', 'ext-open');
  open.type = 'button';
  open.dataset.key = EX_KINDS[EX.tab].key(it);
  const main = el('span', 'ext-main');
  main.append(el('strong', null, it.name));
  const sum = exSummary(it);
  if (sum) main.append(el('small', EX.tab === 'mcp' ? 'mono' : null, sum));
  const tags = el('span', 'ext-tags');
  for (const t of exTags(it)) tags.append(el('span', 'ext-tag', t));
  if (EX.tab === 'mcp' && it.ungatedOutbound) {
    const warn = el('span', 'ext-tag ext-tag-warn', 'not gated');
    warn.title = "Outbound tools can't be held for your approval over SSE; this server stays out of task runs until you add it as http or a stdio command";
    tags.append(warn);
  }
  open.append(main, tags);
  open.insertAdjacentHTML('beforeend', '<svg class="ext-chev" viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path d="M9 6l6 6-6 6" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>');
  open.onclick = () => exEdit(it);
  li.append(open);
  if (EX.tab === 'mcp') {
    if (it.enabled !== false && it.status?.state === 'signin') {
      const go = exBtn('Sign in', 'btn small ext-copy', () => exConnect(it.name, go));
      go.setAttribute('aria-label', `Sign in to ${it.name}`);
      li.append(go);
    }
    const sw = el('input', 'st-switch');
    sw.type = 'checkbox';
    sw.setAttribute('role', 'switch');
    sw.checked = it.enabled !== false;
    sw.setAttribute('aria-label', `Use ${it.name}`);
    sw.title = sw.checked ? 'On: started for chats and tasks' : 'Off';
    sw.onchange = async () => {
      sw.disabled = true;
      try { exApply(await api(`/api/ext/mcp/${encodeURIComponent(it.name)}`, 'PATCH', { enabled: sw.checked })); }
      catch (e) { sw.checked = !sw.checked; toast(`Couldn't switch ${it.name}: ${e.message}`, { kind: 'error' }); }
      sw.disabled = false;
      exRender();
      $('extBody').querySelector(`.ext-open[data-key="${CSS.escape(it.name)}"]`)?.parentElement.querySelector('.st-switch')?.focus();
    };
    li.append(sw);
  } else if (EX.tab === 'personas') {
    const copy = exBtn('Copy', 'btn small ext-copy', () => exEdit(it, 'copy'));
    copy.setAttribute('aria-label', `Copy ${it.name}`);
    copy.title = 'Start a new persona from this one';
    li.append(copy);
  } else if (EX.tab === 'skills') {
    const use = exBtn('Use', 'btn small ext-copy', () => exUseSkill(it));
    use.setAttribute('aria-label', `Use ${it.name} in this chat`);
    use.title = 'Add it to your message';
    li.append(use);
  } else li.classList.add('no-switch');
  return li;
}
function exTags(it) {
  const agents = (list) => (list || []).map((a) => EX_AGENT_NAMES[a] || a);
  if (EX.tab === 'skills') return [...(it.source === 'synced' ? ['Synced'] : []), ...agents(it.agents), ...(it.files > 1 ? [`${it.files} files`] : [])];
  if (EX.tab === 'agents') return it.model ? [EX_MODELS.find(([v]) => v === it.model)?.[1] || it.model] : [];
  if (EX.tab === 'mcp') return [...exStatusTag(it), ...((it.agents || []).length === 1 ? [`${agents(it.agents)[0]} only`] : [])];
  const n = state.convos.filter((c) => c.persona === it.id).length;
  return n ? [`${n} chat${n > 1 ? 's' : ''}`] : [];
}

// ----- connectors: sign-in, state, and the ones the Claude account brings
const exTools = (n) => `${n} tool${n === 1 ? '' : 's'}`;
const exStatusTag = (it) => {
  if (it.enabled === false) return ['Off'];
  const s = it.status;
  if (it.type !== 'http') return [it.type === 'stdio' ? 'Runs on this server' : 'SSE'];
  return s?.state === 'ok' ? [`Connected · ${exTools(s.tools)}`] : s?.state === 'error' ? ["Couldn't connect"] : s?.state === 'signin' ? [] : it.signedIn ? ['Signed in'] : [];
};
// Checks a connector and, when it wants one, sends the owner to its sign-in in a new tab, opened during the tap because
// browsers block later ones. In the phone app, or with the tab blocked, this page goes there; the callback page leads back.
const exStandalone = () => navigator.standalone || matchMedia('(display-mode: standalone)').matches;
const exTab = () => { const w = exStandalone() ? null : window.open('', '_blank'); if (w) w.opener = null; return w; };
async function exConnect(name, btn, { tab = exTab(), ...opts } = {}) {
  const label = btn?.textContent;
  if (btn) { btn.disabled = true; btn.textContent = 'Connecting…'; }
  try {
    const r = await api(`/api/ext/connect/${encodeURIComponent(name)}`, 'POST', opts);
    if (r.authorize) { if (tab && !tab.closed) tab.location.replace(r.authorize); else location.href = r.authorize; }
    else { tab?.close(); toast(`${name} is connected: ${exTools(r.tools)}`, { kind: 'success' }); }
    exApply(r);
    exRender();
    return true;
  } catch (e) {
    tab?.close();
    toast(e.message, { kind: 'error', duration: 12000 });
    return false;
  } finally { if (btn?.isConnected) { btn.disabled = false; btn.textContent = label; } }
}
async function exAddConnector([label, , url], btn) {
  const mine = (EX.data?.mcp || []).find((s) => s.url === url);
  const tab = exTab();
  let name = mine?.name;
  if (!mine) {
    const base = label.replace(/\W+/g, ''), taken = new Set((EX.data?.mcp || []).map((s) => s.name));
    name = base;
    for (let i = 2; taken.has(name); i++) name = `${base}${i}`;
    try { exApply(await api('/api/ext/mcp', 'POST', { name, type: 'http', url, enabled: true, agents: ['claude', 'codex'] })); }
    catch (e) { tab?.close(); return toast(`Couldn't add ${label}: ${e.message}`, { kind: 'error' }); }
  }
  await exConnect(name, btn, { tab });
  if (EX.edit?.mode === 'add') { EX.edit = null; EX.dirty = false; exRender(); }
}
// "From your Claude account": Claude Code loads these by itself in every chat and task it runs. Read when the tab shows.
const EXA = { data: null, busy: false };
async function exLoadAccount(refresh = false) {
  if (EXA.busy) return;
  EXA.busy = true;
  if (refresh) exRender();
  try { EXA.data = await api(`/api/ext/account${refresh ? '?refresh=1' : ''}`); } catch (e) { EXA.data = { list: EXA.data?.list || [], error: e.message }; }
  EXA.busy = false;
  exRender();
}
function exAccount() {
  if (!EXA.data && !EXA.busy) exLoadAccount();
  const sec = el('section', 'ext-account'), head = el('div', 'ext-account-head'), d = EXA.data;
  const again = exBtn(EXA.busy ? 'Checking…' : 'Refresh', 'link-btn', () => exLoadAccount(true));
  again.disabled = EXA.busy;
  head.append(el('h3', null, 'From your Claude account'), again);
  const p = el('p', 'ext-sub', 'Claude uses these in every chat and task already. Codex can’t. Add Gmail, Google Drive and others on ');
  const a = el('a', null, 'claude.ai');
  Object.assign(a, { href: EX_ACCOUNT_URL, target: '_blank', rel: 'noopener' });
  p.append(a, ', then press Refresh.');
  sec.append(head, p);
  const words = (EX.q.mcp || '').toLowerCase().split(/\s+/).filter(Boolean);
  const list = (d?.list || []).filter((c) => words.every((w) => `${c.name}\n${c.url}`.toLowerCase().includes(w)));
  if (list.length) {
    const ul = el('ul', 'ext-list');
    ul.setAttribute('aria-label', 'Connectors from your Claude account');
    for (const c of list) {
      const li = el('li', 'ext-item ext-fixed'), main = el('span', 'ext-main'), name = el('strong', null, c.name);
      name.title = c.name;
      main.append(name);
      li.append(main, el('span', 'ext-tag', { ok: 'Connected', signin: 'Sign in on claude.ai' }[c.state] || "Couldn't connect"));
      ul.append(li);
    }
    sec.append(ul);
  } else sec.append(el('p', 'ext-empty', !d ? 'Checking your Claude account…' : d.error ? `Couldn't check: ${d.error}` : words.length ? 'None match.' : 'None yet.'));
  return sec;
}
// Puts the skill in the message box, before what is already typed; in Orchestrator Mode the planner passes it to its tasks.
function exUseSkill(s) {
  EX.fromSettings = false;
  exClose();
  if (typeof setView === 'function' && !$('input').offsetParent) setView('chat');
  const i = $('input');
  i.value = `Use the ${s.name} skill: ${i.value}`;
  i.dispatchEvent(new Event('input', { bubbles: true }));
  i.focus();
  i.setSelectionRange(i.value.length, i.value.length);
}
$('toolsBtn').addEventListener('click', () => exOpen());

// ----- editor
function exField(label, input, hint) {
  const wrap = el('div', 'ext-field'), id = `exf-${++EX.seq}`;
  input.id = id;
  const l = el('label', null, label);
  l.htmlFor = id;
  wrap.append(l, input);
  if (hint) {
    const h = el('small', null, hint);
    h.id = `${id}-h`;
    input.setAttribute('aria-describedby', h.id);
    wrap.append(h);
  }
  return wrap;
}
function exInput(name, value = '', { placeholder = '', mono = false, type = 'text', maxLength } = {}) {
  const i = el('input', mono ? 'mono' : null);
  Object.assign(i, { type, name, value: value ?? '', placeholder, autocomplete: 'off', spellcheck: false });
  i.setAttribute('autocapitalize', 'off');
  if (maxLength) i.maxLength = maxLength;
  return i;
}
function exArea(name, value = '', { rows = 4, placeholder = '', mono = false, maxLength } = {}) {
  const t = el('textarea', mono ? 'mono' : null);
  Object.assign(t, { name, value: value ?? '', rows, placeholder, spellcheck: !mono });
  if (mono) t.setAttribute('autocapitalize', 'off');
  if (maxLength) t.maxLength = maxLength;
  return t;
}
function exAgentsBox(selected, { codex = true, note = '' } = {}) {
  const fs = el('fieldset', 'ext-agents');
  fs.append(el('legend', null, 'Use with'));
  for (const [id, label] of [['claude', 'Claude Code'], ['codex', 'Codex']]) {
    const l = el('label', 'ext-check'), c = el('input');
    Object.assign(c, { type: 'checkbox', name: 'agents', value: id, checked: selected.includes(id) });
    if (id === 'codex' && !codex) { c.disabled = true; c.checked = false; }
    l.append(c, el('span', null, label));
    fs.append(l);
  }
  if (note) fs.append(el('small', null, note));
  return fs;
}
function exChips(label, items, onpick) {
  const row = el('div', 'ext-starters');
  row.setAttribute('role', 'group');
  row.setAttribute('aria-label', label);
  row.append(el('span', 'ext-starters-k', label));
  for (const it of items) row.append(exBtn(it.label || it.name, 'chip', () => onpick(it)));
  return row;
}
// One entry's editor (item null = new), in place of the list. Skills also have modes: 'add' (GitHub link, upload or
// from scratch), 'import' (the GitHub link), 'preview' (item = a staged skill to install); a synced skill is read-only.
// A persona's 'copy' (item = the original) is a new persona's editor prefilled from it: saving adds one, never edits item.
function exEdit(item, mode = null) {
  EX.edit = { item, mode, tab: EX.tab };
  EX.dirty = false;
  const k = EX_KINDS[EX.tab], body = $('extBody');
  const form = el('form', 'ext-form');
  form.noValidate = true;
  const head = el('div', 'ext-edit-head');
  const back = exBtn('', 'link-btn ext-back', () => exBack());
  back.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path d="M15 6l-6 6 6 6" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>';
  back.append(el('span', null, k.label));
  back.setAttribute('aria-label', `Back to ${k.label}`);
  const title = { add: `Add a ${k.one}`, import: 'Add a skill from GitHub', preview: `Install ${item?.name}`, copy: `Copy of ${item?.name}` }[mode] || (item ? item.name : `New ${k.one}`);
  const readOnly = !!item?.readOnly || mode === 'add';
  head.append(back, el('h3', null, title));
  form.append(head);
  const fields = el('div', 'ext-fields');
  form.append(fields);
  ({ skills: exSkillFields, mcp: exMcpFields, agents: exAgentFields, personas: exPersonaFields })[EX.tab](fields, item, mode, form);
  const err = el('p', 'ext-err');
  err.setAttribute('role', 'alert');
  err.hidden = true;
  const acts = el('div', 'ext-form-acts');
  if (item && !mode && !readOnly) acts.append(exBtn('Delete', 'btn small danger', () => exDelete(item)));
  acts.append(el('span', 'ext-gap'));
  acts.append(exBtn(readOnly && mode !== 'add' ? 'Done' : 'Cancel', 'btn small', () => exBack()));
  const save = el('button', 'btn small primary', { import: 'Preview', preview: 'Install', copy: 'Add' }[mode] || (item ? 'Save' : 'Add'));
  save.type = 'submit';
  if (!readOnly && !(mode === 'preview' && item.exists === 'synced')) acts.append(save);
  form.append(err, acts);
  form.addEventListener('input', () => { EX.dirty = true; });
  form.addEventListener('submit', (e) => { e.preventDefault(); if (save.isConnected) exSubmit(form, item, mode, save, err); });
  body.replaceChildren(form);
  body.scrollTop = 0;
  form.querySelector(readOnly ? '.ext-choice, .ext-back' : 'input:not([type="checkbox"]):not([type="radio"]), textarea')?.focus({ preventScroll: true });
}
function exBack() {
  if (!exDiscardOk()) return;
  const key = EX.edit?.item && EX_KINDS[EX.tab].key(EX.edit.item);
  EX.edit = null;
  EX.dirty = false;
  exRender();
  const row = key != null && $('extBody').querySelector(`.ext-open[data-key="${CSS.escape(key)}"]`);
  (row || $('extBody').querySelector('.ext-acts button'))?.focus();
}
// A list of choices; choice(label, hint, onclick(button), tag?) adds a row.
function exChoices(f, label) {
  const ul = el('ul', 'ext-list ext-choices');
  ul.setAttribute('aria-label', label);
  f.append(ul);
  return (name, hint, onclick, tag) => {
    const li = el('li', 'ext-item no-switch'), b = exBtn('', 'ext-open ext-choice', () => onclick(b)), main = el('span', 'ext-main');
    main.append(el('strong', null, name), el('small', null, hint));
    b.append(main);
    if (tag) b.append(el('span', 'ext-tag', tag));
    b.insertAdjacentHTML('beforeend', '<svg class="ext-chev" viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path d="M9 6l6 6-6 6" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>');
    li.append(b);
    ul.append(li);
  };
}
function exSkillFields(f, s, mode) {
  if (mode === 'add') {
    const choice = exChoices(f, 'Ways to add a skill');
    choice('From a GitHub link', 'A repository, a folder in one, or a SKILL.md. For example from github.com/anthropics/skills.', () => exEdit(null, 'import'));
    choice('Upload a .zip or .skill file', 'A folder with a SKILL.md, zipped. You can also drop the file onto the skills list.', () => exPickFile());
    choice('Create from scratch', 'Write the instructions yourself.', () => exEdit(null));
    return;
  }
  if (mode === 'import') {
    f.append(exField('GitHub link', exInput('url', '', { placeholder: 'https://github.com/anthropics/skills/tree/main/skills/pdf', type: 'url' }),
      'A repository, a folder with a SKILL.md, or the SKILL.md itself (public, or private ones your GitHub sign-in can read). Its other files come along. You see what it holds before anything is installed.'));
    return;
  }
  if (mode === 'preview') {
    const dl = el('dl', 'ext-preview');
    const files = s.files.length > 30 ? [...s.files.slice(0, 30), `…and ${s.files.length - 30} more`] : s.files;
    for (const [k, v] of [['Name', s.name], ['When to use it', s.description], [`Files (${s.files.length})`, files.join('\n')]]) dl.append(el('dt', null, k), el('dd', k.startsWith('Files') ? 'mono' : null, v));
    f.append(dl);
    if (s.exists === 'synced') f.append(el('p', 'ext-note ext-warn', `A skill named ${s.folder} is already synced from your Claude account, so this one can't be installed next to it.`));
    else if (s.exists) f.append(el('p', 'ext-note ext-warn', `A skill named ${s.folder} is already installed. Installing replaces it.`));
    f.append(exAgentsBox(['claude', 'codex']));
    return;
  }
  if (s?.readOnly) {
    f.append(el('p', 'ext-note', 'Synced from your Claude account. agent-orch can read it but not change or delete it: the next sync would undo that. Change it in Claude and it syncs back. Used by Claude Code on this machine only (workers get it from their own Claude sign-in).'));
    const desc = exArea('description', s.description, { rows: 2 }), body = exArea('body', s.body, { rows: 12, mono: true });
    desc.readOnly = body.readOnly = true;
    f.append(exField('When to use it', desc), exField('Instructions', body));
    if (s.files > 1) f.append(el('p', 'ext-note', `Plus ${s.files - 1} more file${s.files > 2 ? 's' : ''} in ~/.claude/skills/${s.path}.`));
    return;
  }
  f.append(exField('Name', exInput('name', s?.name ?? s?.folder, { placeholder: 'e.g. release-notes', maxLength: 64 }), 'Lowercase letters, numbers and hyphens. Also the folder name.'));
  f.append(exField('When to use it', exArea('description', s?.description, { rows: 2, maxLength: 1024, placeholder: 'e.g. Use when writing release notes or a changelog entry.' }),
    'The agent reads this to decide when to load the skill, so name the situations.'));
  f.append(exField('Instructions', exArea('body', s?.body, { rows: 12, mono: true, placeholder: '# Release notes\n\n1. Read the commits since the last tag…' }), 'Markdown. Loaded only when the skill is used.'));
  if (s?.files > 1) f.append(el('p', 'ext-note', `This skill has ${s.files - 1} more file${s.files > 2 ? 's' : ''} (scripts or references). Saving keeps them.`));
  f.append(exAgentsBox(s?.agents || ['claude', 'codex']));
}
function exMcpFields(f, s, mode, form) {
  if (mode === 'add') {
    const app = exChoices(f, 'Apps to connect');
    for (const c of EX_CONNECTORS) {
      const mine = (EX.data?.mcp || []).find((x) => x.url === c[2]);
      app(c[0], c[1], (b) => { if (!b.disabled) { b.disabled = true; exAddConnector(c, null).finally(() => { b.disabled = false; }); } }, mine ? (mine.status?.state === 'signin' ? 'Not signed in' : 'Added') : '');
    }
    const other = exChoices(f, 'Other ways to add a connector');
    other('Another connector', 'Any MCP server: paste its URL, or a command to run on this server.', () => exEdit(null));
    other('Gmail, Google Drive, Slack and more', 'Add them to your Claude account on claude.ai. They appear here by themselves, for Claude.', () => window.open(EX_ACCOUNT_URL, '_blank', 'noopener'));
    return;
  }
  if (!s) f.append(exChips('Examples', EX_MCP_EXAMPLES, (x) => {
    form.elements.name.value = x.name;
    form.querySelector(`input[name="type"][value="${x.type}"]`).checked = true;
    form.elements.commandLine.value = x.commandLine || '';
    form.elements.url.value = x.url || '';
    EX.dirty = true;
    sync();
  }));
  f.append(exField('Name', exInput('name', s?.name, { placeholder: 'e.g. notion', maxLength: 64 }), 'Letters, numbers, - and _. Its tools show up as mcp__<name>__<tool>.'));
  const type = el('fieldset', 'ext-seg');
  type.append(el('legend', null, 'Connects with'));
  for (const [v, label] of EX_MCP_TYPES) {
    const l = el('label'), r = el('input');
    Object.assign(r, { type: 'radio', name: 'type', value: v, checked: (s?.type || 'http') === v });
    l.append(r, el('span', null, label));
    type.append(l);
  }
  f.append(type);
  const cmd = exField('Command', exInput('commandLine', s?.commandLine, { mono: true, placeholder: 'npx -y @playwright/mcp@latest' }), 'Started on this server, as your user, when a chat or task starts.');
  const env = exField('Environment variables', exArea('env', exPairs(s?.env, '='), { rows: 3, mono: true, placeholder: 'API_KEY=…' }),
    'One KEY=value per line. Saved values show as ••••••; leave those as they are to keep them.');
  // A connector (gate.mjs): the tools named here are held for the owner's approval in task runs, and every call is logged.
  const outbound = exField('Outbound tools', exInput('outbound', (s?.outbound || []).join(', '), { mono: true, placeholder: 'e.g. send_email, create_payment, delete_*' }),
    "Optional. Makes it a connector: in task runs these tools wait for your approval (tools named like send, pay, delete, publish or share do too), and every call shows in the task's Actions.");
  const sseNote = el('p', 'ext-note', "Outbound tools can't be held for your approval over SSE; this server stays out of task runs until you add it as http or a stdio command");
  outbound.append(sseNote);
  const url = exField('URL', exInput('url', s?.url, { mono: true, type: 'url', placeholder: 'https://example.com/mcp' }));
  const headers = exField('Headers', exArea('headers', exPairs(s?.headers, ': '), { rows: 3, mono: true, placeholder: 'Authorization: Bearer …' }),
    'One Name: value per line. Saved values show as ••••••; leave those as they are to keep them.');
  const agents = exAgentsBox(s?.agents || ['claude', 'codex']);
  const on = el('label', 'ext-on');
  const sw = el('input', 'st-switch');
  Object.assign(sw, { type: 'checkbox', name: 'enabled', checked: s ? s.enabled !== false : true });
  sw.setAttribute('role', 'switch');
  on.append(el('span', null, 'On'), sw);
  // Sign-in: a saved URL connector's state, and the client id for a service that doesn't let apps register themselves.
  const signIn = el('div', 'ext-field ext-signin');
  if (s?.type === 'http') {
    const st = s.status?.state, id = exInput('clientId', '', { mono: true, placeholder: s.ownClient ? 'Saved' : 'Client ID' }), secret = exInput('clientSecret', '', { mono: true, type: 'password', placeholder: 'Client secret (if it has one)' });
    for (const [i, label] of [[id, 'Client ID'], [secret, 'Client secret']]) { i.setAttribute('aria-label', label); i.autocomplete = 'off'; }
    const acts = el('div', 'ext-acts');
    acts.append(exBtn(s.signedIn ? 'Sign in again' : 'Sign in', 'btn small', (e) => exConnect(s.name, e.currentTarget, { signIn: true, clientId: id.value.trim(), clientSecret: secret.value.trim() })));
    if (s.signedIn) acts.append(exBtn('Sign out', 'btn small', async () => {
      try { exApply(await api(`/api/ext/connect/${encodeURIComponent(s.name)}`, 'DELETE')); EX.edit = null; EX.dirty = false; exRender(); toast(`Signed out of ${s.name}`); } catch (e) { toast(e.message, { kind: 'error' }); }
    }));
    const own = el('details', 'ext-own');
    own.append(el('summary', null, 'Use my own client ID'), el('small', null, `Only for services that don't let apps register themselves, such as Google and GitHub. Create one in its developer settings with this redirect URL: ${location.origin}/oauth/connector`), id, secret);
    own.open = !!s.ownClient;
    signIn.append(el('strong', null, 'Sign-in'), el('small', null, st === 'ok' ? `Connected, with ${exTools(s.status.tools)}.` : st === 'error' ? s.status.error : s.signedIn ? 'Signed in.' : 'Not signed in. Some connectors need no sign-in, or take a key under Headers.'), acts, own);
  }
  f.append(url, signIn, cmd, env, headers, outbound, agents, on);
  const sync = () => {
    const t = form.querySelector('input[name="type"]:checked')?.value || 'http';
    cmd.hidden = env.hidden = t !== 'stdio';
    url.hidden = headers.hidden = t === 'stdio';
    signIn.hidden = t !== 'http' || !s || s.type !== 'http';
    sseNote.hidden = t !== 'sse';
    const codex = agents.querySelector('input[value="codex"]');
    codex.disabled = t === 'sse';
    if (t === 'sse') codex.checked = false;
    agents.querySelector('small')?.remove();
    if (t === 'sse') agents.append(el('small', null, "Codex can't use SSE servers."));
  };
  type.addEventListener('change', sync);
  sync();
}
const exPairs = (o, sep) => Object.entries(o || {}).map(([k, v]) => `${k}${sep}${v}`).join('\n');
function exAgentFields(f, a) {
  f.append(exField('Name', exInput('name', a?.name ?? a?.file, { placeholder: 'e.g. code-reviewer', maxLength: 64 }), 'Lowercase letters, numbers and hyphens.'));
  f.append(exField('When to use it', exArea('description', a?.description, { rows: 2, maxLength: 1024, placeholder: 'e.g. Reviews a diff for bugs and missing tests. Use after finishing a change.' }),
    'Claude reads this to decide when to hand work to it.'));
  f.append(exField('Instructions', exArea('prompt', a?.prompt, { rows: 10, mono: true, placeholder: 'You are a careful code reviewer…' }), 'Its system prompt.'));
  f.append(exField('Tools', exInput('tools', a?.tools, { placeholder: 'All tools', mono: true }), 'Optional. Comma-separated, e.g. Read, Grep, Glob, Bash. Blank = the same tools as the chat.'));
  const sel = el('select');
  sel.name = 'model';
  const opts = [...EX_MODELS];
  if (a?.model && !opts.some(([v]) => v === a.model)) opts.push([a.model, a.model]);
  for (const [v, label] of opts) sel.append(new Option(label, v, false, (a?.model || '') === v));
  f.append(exField('Model', sel, 'Default: the subagent model Claude Code is set to use, else the chat’s.'));
}
function exPersonaFields(f, p, mode, form) {
  const copy = mode === 'copy';
  if (!p) f.append(exChips('Start from', EX_PERSONA_STARTERS, (x) => {
    form.elements.name.value = x.name;
    form.elements.description.value = x.description;
    form.elements.prompt.value = x.prompt;
    EX.dirty = true;
  }));
  if (copy) f.append(el('p', 'ext-note', `A new persona, prefilled from ${p.name}. ${p.name} and the chats using it stay as they are.`));
  f.append(exField('Name', exInput('name', copy ? exCopyName(p.name) : p?.name, { placeholder: 'e.g. Staff engineer', maxLength: 60 })));
  f.append(exField('Summary', exInput('description', p?.description, { placeholder: 'Optional. Shown in the persona menu', maxLength: 200 })));
  f.append(exField('Instructions', exArea('prompt', p?.prompt, { rows: 9, maxLength: 20000, placeholder: 'You are… Focus on… When you reply…' }),
    "Added to the system prompt of every chat that uses it and of that chat's planner and tasks."));
  const n = p && !copy ? state.convos.filter((c) => c.persona === p.id).length : 0;
  if (n) f.append(el('p', 'ext-note', `Used by ${n} chat${n > 1 ? 's' : ''}. Changes apply from their next message.`));
}
// "Teacher (copy)", then "Teacher (copy 2)"…: a name no persona has yet (the server rejects duplicates), within 60 chars.
function exCopyName(name) {
  const taken = new Set((EX.personas || []).map((p) => p.name.toLowerCase()));
  const base = name.replace(/ \(copy(?: \d+)?\)$/, '');
  for (let i = 1; ; i++) {
    const tag = i === 1 ? ' (copy)' : ` (copy ${i})`, n = `${base.slice(0, 60 - tag.length).trimEnd()}${tag}`;
    if (!taken.has(n.toLowerCase())) return n;
  }
}
async function exSubmit(form, item, mode, save, err) {
  if (EX.saving) return;
  const fd = new FormData(form), body = {};
  for (const [k, v] of fd.entries()) if (!['agents', 'enabled', 'clientId', 'clientSecret'].includes(k)) body[k] = v;
  if (form.querySelector('fieldset.ext-agents')) body.agents = fd.getAll('agents');
  if (EX.tab === 'mcp') body.enabled = !!form.elements.enabled?.checked;
  if (mode === 'import') body.preview = true;
  else if (mode === 'preview') { body.id = item.id; if (item.exists === 'local') body.replace = true; }
  else if (item && mode !== 'copy') { if (EX.tab === 'personas') body.id = item.id; else body.prev = EX_KINDS[EX.tab].key(item); }
  const tab = EX.tab, url = mode === 'import' || mode === 'preview' ? '/api/ext/import' : `/api/ext/${tab}`, label = save.textContent;
  EX.saving = true;
  save.disabled = true;
  save.textContent = { import: 'Fetching…', preview: 'Installing…' }[mode] || 'Saving…';
  err.hidden = true;
  try {
    let r;
    if (mode === 'import') {
      r = await api(url, 'POST', body);
      if (EX.edit?.tab === tab) { EX.dirty = false; exEdit(r.preview, 'preview'); }
      return;
    }
    try { r = await api(url, 'POST', body); }
    catch (e) {
      const m = mode === 'preview' && /^A skill named (\S+) already exists$/.exec(e.message);
      if (!m || !confirm(`${m[1]} is already installed. Replace it with this one?`)) throw e;
      r = await api(url, 'POST', { ...body, replace: true });
    }
    exApply(r);
    if (EX.edit?.tab !== tab) return;
    EX.edit = null;
    EX.dirty = false;
    exRender();
    const name = r.item?.name || body.name || '';
    toast(mode === 'preview' ? `Installed ${name}` : item && mode !== 'copy' ? `Saved ${name}` : `Added ${name}`, { kind: 'success' });
    const key = r.item && EX_KINDS[tab].key(r.item);
    (key != null && $('extBody').querySelector(`.ext-open[data-key="${CSS.escape(key)}"]`))?.focus();
  } catch (e) {
    err.textContent = e.message;
    err.hidden = false;
    err.scrollIntoView({ block: 'nearest' });
  } finally {
    EX.saving = false;
    if (save.isConnected) { save.disabled = false; save.textContent = label; }
  }
}
// ----- skill uploads: a .zip or .skill file (the picker, or dropped onto the skills list) is staged and previewed.
function exPickFile() {
  const i = el('input');
  Object.assign(i, { type: 'file', accept: '.zip,.skill,application/zip' });
  i.onchange = () => { if (i.files[0]) exUpload(i.files[0]); };
  i.click();
}
async function exUpload(file) {
  if (!/\.(zip|skill)$/i.test(file.name)) return toast('Upload a .zip or .skill file', { kind: 'error' });
  if (file.size > 25 << 20) return toast('That file is too big (max 25 MB)', { kind: 'error' });
  toast(`Reading ${file.name}…`);
  try {
    const r = await fetch('/api/ext/import/upload', { method: 'POST', headers: { 'Content-Type': 'application/zip' }, body: file });
    if (r.status === 401) { location.href = '/login'; return; }
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || `Request failed (${r.status})`);
    if ($('extModal').hidden || !exDiscardOk()) return;
    EX.tab = 'skills';
    exTabs();
    exEdit(data.preview, 'preview');
  } catch (e) { toast(`Couldn't read ${file.name}: ${e.message}`, { kind: 'error' }); }
}
{
  const body = $('extBody'), files = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  const on = (e) => EX.tab === 'skills' && !EX.edit && files(e);
  body.addEventListener('dragover', (e) => { if (!on(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; body.classList.add('ext-drop'); });
  body.addEventListener('dragleave', (e) => { if (!body.contains(e.relatedTarget)) body.classList.remove('ext-drop'); });
  body.addEventListener('drop', (e) => {
    body.classList.remove('ext-drop');
    if (!on(e)) return;
    e.preventDefault();
    const f = e.dataTransfer.files[0];
    if (f) exUpload(f);
  });
}
async function exDelete(item) {
  const tab = EX.tab, name = item.name;
  const n = tab === 'personas' ? state.convos.filter((c) => c.persona === item.id).length : 0;
  const ask = {
    skills: `Delete the skill ${name}? Its folder is removed for ${(item.agents || []).map((a) => EX_AGENT_NAMES[a]).join(' and ')}.`,
    mcp: `Remove ${name}? Chats and tasks can't use it any more${item.signedIn ? ', and its sign-in is forgotten' : ''}.`,
    agents: `Delete the subagent ${name}?`,
    personas: `Delete the persona ${name}?${n ? ` ${n} chat${n > 1 ? 's' : ''} using it go back to no persona.` : ''}`,
  }[tab];
  if (!confirm(ask)) return;
  try {
    exApply(await api(`/api/ext/${tab}/${encodeURIComponent(EX_KINDS[tab].key(item))}`, 'DELETE'));
    EX.edit = null;
    EX.dirty = false;
    exRender();
    toast(`Deleted ${name}`, { kind: 'success' });
    $('extBody').querySelector('.ext-acts button')?.focus();
  } catch (e) { toast(`Couldn't delete ${name}: ${e.message}`, { kind: 'error' }); }
}

// ----- composer persona chip: the open chat's persona (PUT /api/convos/:id/persona), or the next new chat's (stored)
const exCurrentPersona = () => { const c = currentConvo(); return c ? c.persona ?? null : EX.draft; };
function exRenderChip() {
  const chip = $('personaChip'), list = EX.personas || [], p = list.find((x) => x.id === exCurrentPersona());
  chip.hidden = !list.length && !p;
  chip.classList.toggle('on', !!p);
  $('personaLabel').textContent = p ? p.name : 'Persona';
  const t = p ? `Persona: ${p.name}` : 'Persona: none';
  chip.title = t;
  chip.setAttribute('aria-label', t);
}
bindMenu($('personaChip'), $('personaPop'), (menu) => {
  const cur = exCurrentPersona();
  menu.append(menuOpt('No persona', { value: '', selected: !cur, hint: 'Agents work in their own style' }));
  for (const p of EX.personas || []) menu.append(menuOpt(p.name, { value: p.id, selected: p.id === cur, hint: p.description || '', title: p.prompt.slice(0, 400) }));
  menu.append(el('div', 'cm-sep'));
  menu.append(menuOpt('Manage personas…', { value: '__manage' }));
}, (v) => exPickPersona(v));
async function exPickPersona(v) {
  if (v === '__manage') return exOpen('personas');
  const persona = v || null, c = currentConvo();
  if (!c) {
    EX.draft = persona;
    if (persona) store.set('cw.persona', persona); else store.del('cw.persona');
    return exRenderChip();
  }
  const was = c.persona ?? null;
  c.persona = persona;
  exRenderChip();
  try { c.persona = (await api(`/api/convos/${c.id}/persona`, 'PUT', { persona })).persona ?? null; }
  catch (e) { c.persona = was; toast(`Couldn't change the persona: ${e.message}`, { kind: 'error' }); }
  exRenderChip();
}

window.Ext = {
  open: exOpen,
  renderChip: exRenderChip,
  // The next new chat's persona, if it still exists.
  draftPersona: () => ((EX.personas || []).some((p) => p.id === EX.draft) ? EX.draft : null),
  // Another tab (or this one) changed something: refresh what is on screen, never an open editor.
  changed(kind) {
    if (kind === 'personas') exLoadPersonas();
    if (!$('extModal').hidden || !$('settingsModal').hidden) exLoad();
  },
};
exLoadPersonas();
