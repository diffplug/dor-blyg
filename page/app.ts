import type { FeedEntry as Entry } from '../src/feed.ts';
import type { DraftView as Draft } from '../src/drafts.ts';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const feedEl = $('feed'), dock = $('dock'), compose = $('compose'), textEl = $<HTMLTextAreaElement>('text'), previewEl = $('preview');
const logEl = $('log'), messageEl = $<HTMLTextAreaElement>('message'), dialog = $<HTMLDialogElement>('dialog');

class Failure extends Error { status: number; constructor(status: number, message: string) { super(message); this.status = status; } }
async function api<T = any>(name: string, body: object = {}): Promise<T> {
  let res: Response;
  try { res = await fetch(`api/${name}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); }
  catch { throw new Failure(0, 'The laptop did not answer.'); }
  if (!res.ok) {
    const failure = new Failure(res.status, (await res.text().catch(() => '')) || `Failed (${res.status}).`);
    if (res.status === 401) connect();
    throw failure;
  }
  return res.json();
}

let toastTimer = 0;
function toast(message: string) {
  const t = $('toast');
  t.textContent = message; t.hidden = false;
  clearTimeout(toastTimer); toastTimer = window.setTimeout(() => { t.hidden = true; }, 4000);
}
/** Runs an action, showing its failure. */
const attempt = (run: () => Promise<unknown>) => run().catch(error => { if (!(error instanceof Failure && error.status === 401)) toast(error.message); });

function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: object = {}, ...children: (Node | string)[]): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  Object.assign(node, props);
  node.append(...children);
  return node;
}

// Studio sanitizes feed HTML. This is the second lock: the page can publish, and
// the host's shim needs inline script, so nothing scriptable is ever inserted.
const TAGS = new Set('a abbr article aside audio b blockquote br caption cite code dd del details div dl dt em figcaption figure h1 h2 h3 h4 h5 h6 hr i img ins kbd li mark ol p picture pre q s small source span strong sub summary sup table tbody td tfoot th thead tr u ul video math mrow mi mn mo msup msub mfrac msqrt mtext semantics annotation'.split(' '));
const ATTRS = new Set(['alt', 'title', 'class', 'colspan', 'rowspan', 'start', 'controls', 'lang', 'dir', 'width', 'height', 'display']);
function clean(html: string): DocumentFragment {
  const source = new DOMParser().parseFromString(html, 'text/html').body;
  const out = document.createDocumentFragment();
  const copy = (from: Node, to: Node) => {
    for (const node of from.childNodes) {
      if (node.nodeType === Node.TEXT_NODE) { to.appendChild(document.createTextNode(node.nodeValue ?? '')); continue; }
      if (!(node instanceof Element)) continue;
      const tag = node.localName;
      if (['script', 'style', 'iframe', 'object', 'template', 'noscript'].includes(tag)) continue;
      if (!TAGS.has(tag)) { copy(node, to); continue; }
      const made = node.namespaceURI === 'http://www.w3.org/1998/Math/MathML' ? document.createElementNS(node.namespaceURI, tag) : document.createElement(tag);
      for (const { name, value } of node.attributes) {
        if (ATTRS.has(name)) made.setAttribute(name, value);
        else if (name === 'href' && tag === 'a' && /^https?:/i.test(value)) { made.setAttribute('href', value); made.setAttribute('target', '_blank'); made.setAttribute('rel', 'noopener noreferrer'); }
        else if (name === 'src' && /^https:/i.test(value)) { made.setAttribute('src', value); if (tag === 'img') made.setAttribute('loading', 'lazy'); }
      }
      copy(node, made);
      to.appendChild(made);
    }
  };
  copy(source, out);
  return out;
}

// ---- Feed

const entries = new Map<string, Entry>();
let count = 0, done = false, loading = false, unreadOnly = false;
/** Scrolling loads nothing before this, so it does not retry a Studio that is refusing. */
let loadAfter = 0;

const age = (iso: string) => {
  const s = (Date.now() - Date.parse(iso)) / 1000;
  return s < 3600 ? `${Math.max(1, Math.round(s / 60))}m` : s < 86400 ? `${Math.round(s / 3600)}h` : s < 86400 * 30 ? `${Math.round(s / 86400)}d` : new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
};

function article(e: Entry): HTMLElement {
  const body = el('div', { className: 'prose' }, e.withdrawn ? 'Withdrawn.' : clean(e.html));
  const node = el('article', {}, el('div', { className: 'by' }, el('b', { textContent: e.title }), el('span', { textContent: age(e.at) })), body);
  node.dataset.key = e.key;
  node.classList.toggle('unread', e.unread);
  node.addEventListener('click', event => {
    if ((event.target as Element).closest('a,button,summary,video,audio') || !getSelection()?.isCollapsed) return;
    const open = node.querySelector('.acts');
    if (open) { open.remove(); return; }
    const acts = el('div', { className: 'acts' });
    if (!e.withdrawn) acts.append(...(e.own ? [button('Edit', () => openDraft(e.id))] : []), button('Respond', () => respond(e.key)));
    if (e.url) acts.append(el('a', { href: e.url, target: '_blank', rel: 'noopener noreferrer', textContent: 'Open ↗' }));
    node.append(acts);
  });
  return node;
}

const show = (e: Entry) => !unreadOnly || e.unread;

/** Adds entries to the feed, folding the long ones: every height is read before anything moves. */
function append(list: Entry[]) {
  const nodes = list.filter(show).map(article);
  feedEl.append(...nodes);
  const long = nodes.map(n => n.querySelector<HTMLElement>('.prose')!).filter(b => b.scrollHeight > innerHeight * 1.1);
  for (const body of long) {
    const more = button('More', () => { body.classList.remove('clip'); more.remove(); }, 'more');
    body.classList.add('clip');
    body.after(more);
  }
  feedEl.querySelector('.empty')?.remove();
  if (!done && unreadOnly && short()) feedEl.append(el('p', { className: 'empty' }, button('Look further back', () => attempt(() => load()), 'more')));
  else if (!feedEl.children.length && done) feedEl.append(el('p', { className: 'empty', textContent: unreadOnly ? 'Nothing unread.' : 'Nothing here yet.' }));
}
const short = () => feedEl.scrollHeight < feedEl.clientHeight * 2;

async function load(refresh = false) {
  if (loading || (done && !refresh)) return;
  loading = true;
  try {
    const page = await api<{ entries: Entry[]; done: boolean }>('feed', { from: refresh ? 0 : count, refresh });
    if (refresh) { entries.clear(); count = 0; feedEl.replaceChildren(); feedEl.scrollTop = 0; }
    for (const e of page.entries) entries.set(e.key, e);
    count += page.entries.length;
    done = page.done;
    append(page.entries);
  } catch (error) {
    loadAfter = Date.now() + 5000;
    throw error;
  } finally { loading = false; }
  if (!done && !unreadOnly && short()) await load();
}

function redraw() {
  feedEl.replaceChildren();
  feedEl.scrollTop = 0;
  append([...entries.values()]);
  if (!unreadOnly && short()) attempt(() => load());
}

let lastTop = 0, readTimer = 0;
feedEl.addEventListener('scroll', () => {
  const top = feedEl.scrollTop;
  if (Math.abs(top - lastTop) > 8) { dock.classList.toggle('away', top > lastTop && top > 80); lastTop = top; }
  if (Date.now() > loadAfter && top + feedEl.clientHeight * 2.5 > feedEl.scrollHeight) attempt(() => load());
  clearTimeout(readTimer);
  readTimer = window.setTimeout(markPassed, 400);
}, { passive: true });

/** An entry is read once its end has been on the screen and moved past the middle. */
function markPassed() {
  const keys: string[] = [];
  const middle = feedEl.clientHeight / 2;
  for (const node of feedEl.querySelectorAll<HTMLElement>('article.unread')) {
    const box = node.getBoundingClientRect();
    if (box.top > feedEl.clientHeight) break;
    if (box.bottom < middle) { node.classList.remove('unread'); const e = entries.get(node.dataset.key!); if (e) { e.unread = false; keys.push(e.key); } }
  }
  if (keys.length) attempt(() => api('read', { keys }));
}

$('refresh').onclick = () => attempt(() => load(true));
$('filter').onclick = () => { unreadOnly = !unreadOnly; $('filter').setAttribute('aria-pressed', String(unreadOnly)); redraw(); };
$('new').onclick = () => attempt(async () => openDraft((await api('create')).id));
$('drafts').onclick = () => attempt(async () => {
  const list = await api<{ id: string; status: string; updated: string; excerpt: string }[]>('drafts');
  const rows = el('div', { className: 'list' }, ...list.map(d => el('button', { onclick: () => { dialog.close(); openDraft(d.id); } },
    d.excerpt || 'Empty draft', el('small', { textContent: `${d.status === 'public' ? 'Unpublished changes' : 'Draft'} · ${age(d.updated)}` }))));
  sheet([el('div', { className: 'body' }, el('h2', { textContent: list.length ? 'Drafts' : 'No drafts' })), rows], [button('Close', () => dialog.close())]);
});

// ---- Quoting a selection

let selected: { key: string; text: string } | null = null;
document.addEventListener('selectionchange', () => {
  const s = getSelection();
  const at = s && !s.isCollapsed ? s.anchorNode?.parentElement?.closest<HTMLElement>('#feed article') : null;
  selected = at && s!.focusNode && at.contains(s!.focusNode) ? { key: at.dataset.key!, text: s!.toString() } : null;
  const e = selected && entries.get(selected.key);
  $('quote').hidden = !selected || !selected.text.trim() || !e || e.withdrawn;
});
$('quote').onpointerdown = event => event.preventDefault();
$('quote').onclick = () => { const s = selected; if (s) { getSelection()?.removeAllRanges(); respond(s.key, s.text); } };
const respond = (key: string, selection?: string) => attempt(async () => openDraft((await api('create', { key, selection })).id));

// ---- Writing

let draft: Draft | null = null;
/** The text the page last had from, or gave to, the laptop. */
let base = '';
/** Text typed here that the laptop's newer copy replaced. */
let rescued: string | null = null;
let saveTimer = 0, saving: Promise<void> | null = null, previewing = false, previewed: string | null = null, live = '', opening = 0;

async function openDraft(id: string) {
  const turn = ++opening;
  await attempt(async () => {
    await flush();
    const next = await api<Draft>('open', { id });
    if (turn !== opening) return;
    live = ''; previewed = null; rescued = null; textEl.value = base = ''; setPreview(false);
    compose.hidden = false; document.body.classList.add('writing');
    logEl.replaceChildren();
    take(next);
    if (!next.text) textEl.focus();
  });
}

async function closeDraft() {
  await flush();
  opening++;
  draft = null;
  compose.hidden = true; document.body.classList.remove('writing');
}
$('back').onclick = () => attempt(closeDraft);

const CHIPS: [string, string][] = [
  ['Pick the quotes', 'Read what I have written and cut the quotes down to the parts I am actually answering. Tell me what you left out.'],
  ['What should I quote?', 'Do not edit. Which passages in the source are most worth responding to, and why?'],
  ['Proofread', 'Fix typos and grammar in my own words only. Keep my voice, and leave the quotes alone.'],
];

function render() {
  if (!draft) return;
  const d = draft;
  textEl.readOnly = d.running;
  $('sync').textContent = d.running ? 'Agent is editing…' : { saved: 'In Studio', pending: 'On laptop', offline: 'On laptop · Studio unreachable', auth: 'On laptop · Studio needs a token', conflict: 'Changed in Studio', error: d.syncError ?? 'Not synced' }[d.sync];
  $('undo').hidden = !d.canUndo;
  $<HTMLButtonElement>('publish').disabled = d.running;
  const notice = $('notice');
  notice.replaceChildren();
  if (d.conflictText !== null) notice.append('This post was also edited in Studio. ', button('Keep this one', () => attempt(() => api('resolve', { id: d.id, keep: 'mine' }))), button('Use Studio’s', () => attempt(() => api('resolve', { id: d.id, keep: 'studio' }))));
  else if (rescued !== null && !d.running) notice.append('This draft changed on another screen. ', button('Use what I typed here', () => { textEl.value = rescued!; rescued = null; queueSave(0); render(); }), button('Dismiss', () => { rescued = null; render(); }));
  else if (d.sync === 'error') notice.append(`Studio did not take this: ${d.syncError}`);
  else if (d.broken.length && !d.running) notice.append(`${d.broken.length === 1 ? 'A quote does' : `${d.broken.length} quotes do`} not match the source (line ${d.broken.map(b => b.line).join(', ')}). `, button('Ask agent to fix', () => ask('Some quoted passages do not match sources.md exactly. Make each one an exact copy of the passage it was meant to be.')));
  notice.hidden = !notice.childNodes.length;
  const wasEnd = logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight < 40;
  const lines = [...d.chat, ...(d.running ? [{ role: 'agent', text: live || '…' }] : [])];
  logEl.replaceChildren(...lines.map(l => el('p', { className: l.role, textContent: l.text })));
  if (wasEnd || d.running) logEl.scrollTop = logEl.scrollHeight;
  $('chips').replaceChildren(...(d.chat.length ? [] : CHIPS.filter(c => d.hasSources || c[0] === 'Proofread').map(([label, text]) => button(label, () => ask(text)))));
  const send = $('send');
  send.textContent = d.running ? '■' : '↑';
  send.setAttribute('aria-label', d.running ? 'Stop the agent' : 'Send');
}

/** Takes the laptop's draft. Text typed here and not yet saved stays, unless
 * the draft itself moved: then it is kept one tap away. */
function take(next: Draft) {
  const typed = textEl.value !== base;
  if (typed && (next.text !== base || next.running) && textEl.value !== next.text) { rescued = textEl.value; textEl.value = next.text; }
  else if (!typed && textEl.value !== next.text) {
    const { selectionStart, selectionEnd, scrollTop } = textEl;
    textEl.value = next.text; textEl.setSelectionRange(selectionStart, selectionEnd); textEl.scrollTop = scrollTop;
  }
  draft = next; base = next.text;
  if (!next.running) live = '';
  render();
  if (next.sync === 'auth') connect();
  if (previewing && !next.running && next.text !== previewed) attempt(refreshPreview);
}

async function sync() {
  const id = draft?.id;
  if (!id) return;
  const next = await api<Draft>('draft', { id });
  if (draft?.id === id && next.rev >= draft.rev) take(next);
}

async function save() {
  if (!draft || draft.running || textEl.value === base) return;
  const id = draft.id, text = textEl.value;
  const result = await api<{ stale: boolean; draft: Draft }>('save', { id, text, rev: draft.rev });
  if (draft?.id !== id) return;
  if (!result.stale) base = text;
  take(result.draft);
}
function queueSave(delay = 500) { clearTimeout(saveTimer); saveTimer = window.setTimeout(() => { attempt(flush); }, delay); }
async function flush(): Promise<void> {
  clearTimeout(saveTimer);
  while (saving) await saving.catch(() => {});
  if (!draft || textEl.value === base) return;
  saving = save().finally(() => { saving = null; });
  await saving;
}
textEl.addEventListener('input', () => queueSave());
addEventListener('pagehide', () => { flush().catch(() => {}); });
document.addEventListener('visibilitychange', () => { if (document.hidden) flush().catch(() => {}); });

const ask = (message: string) => attempt(async () => {
  const d = draft;
  if (!d || d.running || !message.trim()) return;
  await flush();
  await api('chat', { id: d.id, message: message.trim() });
  if (draft?.id === d.id && messageEl.value.trim() === message.trim()) messageEl.value = '';
});
$('ask').addEventListener('submit', event => { event.preventDefault(); if (draft?.running) attempt(() => api('stop', { id: draft!.id })); else ask(messageEl.value); });
messageEl.addEventListener('keydown', event => { if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && matchMedia('(pointer:fine)').matches) { event.preventDefault(); if (!draft?.running) ask(messageEl.value); } });
$('undo').onclick = () => attempt(async () => { const d = draft; if (!d) return; await flush(); await api('undo', { id: d.id }); });

async function refreshPreview() {
  if (!draft) return null;
  const id = draft.id;
  await flush();
  const result = await api<{ html: string; text: string; errors: string[] }>('preview', { id });
  if (draft?.id === id) { previewed = result.text; previewEl.replaceChildren(clean(result.html)); }
  return result;
}
function setPreview(on: boolean) {
  previewing = on;
  previewEl.hidden = !on; textEl.hidden = on;
  $('mode').setAttribute('aria-pressed', String(on));
  $('mode').textContent = on ? 'Edit' : 'Preview';
}
$('mode').onclick = () => attempt(async () => { if (previewing) return setPreview(false); await refreshPreview(); setPreview(true); });

$('publish').onclick = () => attempt(async () => {
  const d = draft;
  if (!d) return;
  const result = await refreshPreview();
  if (!result) return;
  const body = el('div', { className: 'body' }, el('h2', { textContent: d.version ? `Publish version ${d.version + 1}?` : 'Publish this?' }),
    ...result.errors.map(e => el('p', { className: 'err', textContent: e })), el('div', { className: 'prose' }, clean(result.html)));
  const go = button(d.version ? 'Publish update' : 'Publish publicly', () => {
    go.disabled = true;
    attempt(async () => {
      try {
        const p = await api<{ version: number; warning: string | null }>('publish', { id: d.id, text: result.text });
        dialog.close();
        if (draft?.id === d.id) await closeDraft();
        toast(p.warning ?? `Published v${p.version}.`);
        attempt(() => load(true));
      } finally { go.disabled = false; }
    });
  }, 'primary');
  go.disabled = result.errors.length > 0 || !result.text.trim();
  const row = [button('Cancel', () => dialog.close()), go];
  if (d.status === 'draft') row.unshift(button('Delete draft', () => {
    sheet([el('div', { className: 'body' }, el('h2', { textContent: 'Delete this draft?' }), 'It is removed here and in Studio, with its conversation.')], [button('Keep', () => dialog.close()), button('Delete', () => attempt(async () => {
      await api('discard', { id: d.id });
      dialog.close(); base = textEl.value; await closeDraft(); toast('Draft deleted.');
    }), 'primary')]);
  }));
  sheet([body], row);
});

// ---- Dialogs

function button(label: string, onclick: () => void, className = '') { return el('button', { textContent: label, onclick, className, type: 'button' }); }
function sheet(content: Node[], actions: HTMLButtonElement[]) {
  dialog.replaceChildren(...content, el('div', { className: 'row' }, ...actions));
  if (!dialog.open) dialog.showModal();
}

let connecting = false;
async function connect() {
  if (connecting) return;
  connecting = true;
  const { origin } = await api<{ origin: string }>('status');
  const input = el('input', { type: 'password', autocomplete: 'off', placeholder: 'Paste the token' });
  input.setAttribute('aria-label', 'Studio token');
  const error = el('p', { className: 'err' });
  const go = button('Connect', () => attempt(async () => {
    error.textContent = '';
    try { await api('token', { token: input.value }); }
    catch (e) { error.textContent = (e as Error).message; return; }
    dialog.close(); connecting = false;
    await load(true);
  }), 'primary');
  sheet([el('div', { className: 'body' }, el('h2', { textContent: 'Connect to Studio' }),
    el('p', {}, 'In ', el('a', { href: `${origin}studio`, target: '_blank', rel: 'noopener noreferrer', textContent: 'Studio' }), ', open More → Client access. Create a REST API token with owner:read, owner:draft, owner:publish and reading:state. It lasts 30 days.'),
    error, input)], [go]);
}
dialog.addEventListener('cancel', event => { if (connecting) event.preventDefault(); });

// ---- What changed on the laptop

async function listen() {
  let boot = 0, since = 0, wait = 500;
  for (;;) {
    try {
      const r = await api<{ boot: number; seq: number; reset: boolean; events: { type: string; id: string; text?: string }[] }>('poll', { from: boot, since });
      boot = r.boot; since = r.seq; wait = 500;
      const mine = r.events.filter(e => e.id === draft?.id);
      const spoken = mine.find(e => e.type === 'live');
      if (spoken && draft?.running) { live = spoken.text ?? ''; render(); }
      if (r.reset || mine.some(e => e.type === 'draft')) await sync();
    } catch { await new Promise(next => setTimeout(next, wait)); wait = Math.min(wait * 2, 8000); }
  }
}

listen();
attempt(() => load());
attempt(async () => {
  const { expires } = await api<{ expires?: number | null }>('status');
  const days = expires ? Math.floor((expires * 1000 - Date.now()) / 86400_000) : null;
  if (days !== null && days <= 3) toast(`The Studio token expires in ${Math.max(0, days)} days.`);
});
