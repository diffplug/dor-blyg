// Drafts live on this computer first: every edit is on disk before anything
// else happens, then pushed to Studio on a pause. Studio's item revision
// guards the push, so an edit made in Studio is never silently replaced.
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { HttpError } from '@dor-tools/scaffold/shared';
import { brokenQuotes, quotableText, quoteLines, quotes } from './quotes.ts';
import { StudioError, type Item, type Studio } from './studio.ts';

export interface ChatLine { role: 'you' | 'agent' | 'note'; text: string }
export interface Source { id: string; title: string; text: string; quotable: boolean }

interface Meta {
  id: string; kind: 'fragment' | 'thread'; status: Item['status']; version: number;
  revision: number;
  /** The text Studio holds at `revision`. */
  synced: string;
  /** Studio's text, when it changed under local edits. */
  conflict: { text: string; revision: number } | null;
  sources: Source[];
  chat: ChatLine[];
  session: string | null;
  /** The draft before each agent turn, newest last. */
  undo: string[];
  updated: string;
  remoteUpdated: string;
}

export interface DraftView {
  id: string; text: string; rev: number; kind: string; status: string; version: number;
  sync: 'saved' | 'pending' | 'offline' | 'conflict' | 'error'; syncError: string | null; conflictText: string | null;
  chat: ChatLine[]; running: boolean; canUndo: boolean; sources: { id: string; title: string }[]; broken: { id: string; line: number }[];
}

const PUSH_DELAY = 4_000;
const RETRY = 30_000;
const UNDO_LIMIT = 20;
const ID = /^[0-9a-z]{26}$/;

class Draft {
  rev = 1;
  running = false;
  error: { kind: 'offline' | 'error'; message: string } | null = null;
  timer: NodeJS.Timeout | undefined;
  /** Serializes this draft's disk writes and Studio calls. */
  queue: Promise<unknown> = Promise.resolve();
  text: string;
  meta: Meta;
  dir: string;
  constructor(dir: string, meta: Meta, text: string) { this.dir = dir; this.meta = meta; this.text = text; }
  get work() { return join(this.dir, 'work'); }
  get draftFile() { return join(this.work, 'draft.md'); }
  serial<T>(run: () => Promise<T>): Promise<T> {
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => {});
    return next;
  }
}
export type { Draft };

async function writeAtomic(path: string, text: string) {
  await writeFile(`${path}.tmp`, text, { mode: 0o600 });
  await rename(`${path}.tmp`, path);
}

export class Drafts {
  private open = new Map<string, Draft>();
  private loading = new Map<string, Promise<Draft>>();
  private root: string;
  private studio: Studio;
  private changed: (id: string) => void;

  constructor(root: string, studio: Studio, changed: (id: string) => void) {
    this.root = root; this.studio = studio; this.changed = changed;
  }

  async list() {
    const { items } = await this.studio.items();
    const local = new Set(await readdir(this.root).catch(() => [] as string[]));
    return items
      .filter(i => (i.status === 'draft' || (i.status === 'public' && i.dirty)))
      .map(i => ({ id: i.id, kind: i.kind, status: i.status, updated: i.updated, local: local.has(i.id), excerpt: excerpt(this.open.get(i.id)?.text ?? i.contentMd) }));
  }

  async createBlank(): Promise<string> {
    const item = await this.studio.createBlank();
    await this.adopt(item, []);
    return item.id;
  }

  /** A response to a feed entry, quoting `selection` when it is one the source holds. */
  async createResponse(entry: { sub: string; id: string; title: string; l0: boolean; html: string }, selection: string | null): Promise<string> {
    const item = await this.studio.createResponse(entry.sub, entry.id);
    // A plain-RSS source has no directive to resolve, so its text is kept now.
    const reference: Source[] = entry.l0 ? [{ id: entry.id, title: entry.title, text: quotableText(entry.html), quotable: false }] : [];
    const draft = await this.adopt(item, reference, entry.title);
    if (selection && !entry.l0) {
      const source = draft.meta.sources.find(s => s.id === entry.id);
      if (source?.text.includes(selection)) {
        await this.setText(draft, `![[${entry.id}]]\n${quoteLines(selection)}\n\n`);
      }
    }
    return item.id;
  }

  async get(id: string): Promise<Draft> {
    if (!ID.test(id)) throw new HttpError(404);
    const held = this.open.get(id);
    if (held) return held;
    let pending = this.loading.get(id);
    if (!pending) {
      pending = this.load(id).finally(() => this.loading.delete(id));
      this.loading.set(id, pending);
    }
    return pending;
  }

  private async load(id: string): Promise<Draft> {
    const dir = join(this.root, id);
    try {
      const meta = JSON.parse(await readFile(join(dir, 'meta.json'), 'utf8')) as Meta;
      const draft = new Draft(dir, meta, await readFile(join(dir, 'work', 'draft.md'), 'utf8'));
      this.open.set(id, draft);
      await this.refresh(draft).catch(() => {});
      if (draft.text !== draft.meta.synced) this.schedule(draft, 0);
      return draft;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return this.adopt(await this.studio.item(id), []);
    }
  }

  private async adopt(item: Item, sources: Source[], title?: string): Promise<Draft> {
    const dir = join(this.root, item.id);
    const draft = new Draft(dir, {
      id: item.id, kind: item.kind, status: item.status, version: item.version, revision: item.revision, synced: item.contentMd,
      conflict: null, sources, chat: [], session: null, undo: [], updated: new Date().toISOString(), remoteUpdated: item.updated,
    }, item.contentMd);
    await mkdir(draft.work, { recursive: true, mode: 0o700 });
    await this.store(draft);
    this.open.set(item.id, draft);
    if (item.stubOf?.id) await this.addSource(draft, item.stubOf.id, title).catch(() => {});
    await this.resolveSources(draft).catch(() => {});
    return draft;
  }

  /** Takes Studio's copy when it moved and nothing local would be lost. */
  async refresh(draft: Draft) {
    await draft.serial(async () => {
      const item = await this.studio.item(draft.meta.id);
      const m = draft.meta;
      m.status = item.status; m.version = item.version; m.remoteUpdated = item.updated;
      if (item.revision === m.revision) return;
      this.reconcile(draft, item);
      await this.store(draft);
    });
    this.changed(draft.meta.id);
  }

  private reconcile(draft: Draft, item: Item) {
    const m = draft.meta;
    if (item.contentMd === m.synced || item.contentMd === draft.text) { m.synced = item.contentMd; m.revision = item.revision; m.conflict = null; }
    else if (draft.text === m.synced && !draft.running) { m.synced = item.contentMd; m.revision = item.revision; m.conflict = null; draft.text = item.contentMd; draft.rev++; }
    else m.conflict = { text: item.contentMd, revision: item.revision };
  }

  private async store(draft: Draft) {
    draft.meta.updated = new Date().toISOString();
    await writeAtomic(draft.draftFile, draft.text);
    await writeAtomic(join(draft.dir, 'meta.json'), JSON.stringify(draft.meta));
  }

  /** A page's edit, refused when another page or the agent moved the draft. */
  async save(id: string, text: string, rev: number): Promise<DraftView> {
    const draft = await this.get(id);
    if (draft.running || (rev !== draft.rev && text !== draft.text)) throw new HttpError(409, 'The draft changed elsewhere.');
    await this.setText(draft, text);
    return this.view(draft);
  }

  async setText(draft: Draft, text: string) {
    if (text !== draft.text) {
      draft.text = text;
      draft.rev++;
      await draft.serial(() => this.store(draft));
      this.schedule(draft, PUSH_DELAY);
      this.resolveSources(draft).catch(() => {});
    }
    this.changed(draft.meta.id);
  }

  private schedule(draft: Draft, delay: number) {
    clearTimeout(draft.timer);
    draft.timer = setTimeout(() => { this.push(draft).catch(() => {}); }, delay);
  }

  /** Sends the local text to Studio; resolves once Studio holds it. */
  async push(draft: Draft): Promise<void> {
    clearTimeout(draft.timer);
    await draft.serial(async () => {
      const m = draft.meta;
      const text = draft.text;
      if (text === m.synced || m.conflict || draft.running) return;
      try {
        // Only a thread may quote, and the kind is fixed by the first publication.
        const kind = m.kind === 'fragment' && m.version === 0 && quotes(text).length ? 'thread' as const : undefined;
        const item = await this.studio.update(m.id, text, kind, m.revision);
        Object.assign(m, { kind: item.kind, synced: text, revision: item.revision, status: item.status, version: item.version, remoteUpdated: item.updated });
        draft.error = null;
      } catch (error) {
        if (error instanceof StudioError && error.code === 'revision-conflict') {
          this.reconcile(draft, await this.studio.item(m.id));
          if (!m.conflict) this.schedule(draft, 0);
        } else {
          const offline = error instanceof StudioError && (error.status === 0 || error.status === 429 || error.status >= 500);
          draft.error = { kind: offline ? 'offline' : 'error', message: (error as Error).message };
          if (offline) this.schedule(draft, RETRY);
        }
      }
      await this.store(draft);
    });
    this.changed(draft.meta.id);
  }

  async resolveConflict(id: string, keep: 'mine' | 'studio') {
    const draft = await this.get(id);
    const conflict = draft.meta.conflict;
    if (!conflict || draft.running) throw new HttpError(409, 'Nothing to resolve.');
    if (keep === 'studio') { draft.meta.undo.push(draft.text); draft.text = conflict.text; draft.rev++; }
    Object.assign(draft.meta, { synced: conflict.text, revision: conflict.revision, conflict: null });
    await draft.serial(() => this.store(draft));
    await this.push(draft);
  }

  async publish(id: string, text: string) {
    const draft = await this.get(id);
    if (draft.running) throw new HttpError(409, 'The agent is still editing.');
    if (text !== draft.text) throw new HttpError(409, 'The draft changed since you reviewed it.');
    await this.push(draft);
    const m = draft.meta;
    if (m.conflict) throw new HttpError(409, 'Studio has a different copy. Choose one first.');
    if (m.synced !== text) throw new HttpError(502, draft.error?.message ?? 'Studio does not have this text yet.');
    const result = await draft.serial(async () => {
      const r = await this.studio.publish(id, m.revision);
      Object.assign(m, { revision: r.revision, version: r.version, status: 'public' as const });
      await this.store(draft);
      return r;
    });
    this.changed(id);
    return { version: result.version, warning: result.warning ?? null, url: `${this.studio.origin}${m.kind === 'thread' ? 't' : 'f'}/${id}/` };
  }

  async discard(id: string) {
    const draft = await this.get(id);
    if (draft.running) throw new HttpError(409, 'The agent is still editing.');
    if (draft.meta.status !== 'draft') throw new HttpError(409, 'Only an unpublished draft can be deleted.');
    clearTimeout(draft.timer);
    await draft.serial(async () => {
      await this.studio.remove(id, (await this.studio.item(id)).revision);
      this.open.delete(id);
      await rm(draft.dir, { recursive: true, force: true });
    });
  }

  /** One agent turn: the agent alone holds the draft file until `finish`. */
  async beginTurn(draft: Draft, message: string) {
    if (draft.running) throw new HttpError(409, 'The agent is already working.');
    draft.running = true;
    const m = draft.meta;
    m.chat.push({ role: 'you', text: message });
    m.undo.push(draft.text);
    m.undo.splice(0, Math.max(0, m.undo.length - UNDO_LIMIT));
    await this.resolveSources(draft).catch(() => {});
    await draft.serial(async () => {
      await this.store(draft);
      await writeAtomic(join(draft.work, 'sources.md'), sourcesFile(m.sources));
    });
    this.changed(m.id);
  }

  /** Picks up what the agent has written so far. */
  async readBack(draft: Draft) {
    const text = await readFile(draft.draftFile, 'utf8').catch(() => draft.text);
    if (text === draft.text) return;
    draft.text = text;
    draft.rev++;
    this.changed(draft.meta.id);
  }

  async endTurn(draft: Draft, reply: ChatLine | null) {
    await this.readBack(draft);
    const m = draft.meta;
    if (m.undo.at(-1) === draft.text) m.undo.pop();
    if (reply) m.chat.push(reply);
    draft.running = false;
    await draft.serial(() => this.store(draft));
    await this.resolveSources(draft).catch(() => {});
    if (draft.text !== m.synced) this.schedule(draft, 0);
    this.changed(m.id);
  }

  async undo(id: string) {
    const draft = await this.get(id);
    if (draft.running) throw new HttpError(409, 'The agent is still editing.');
    const text = draft.meta.undo.pop();
    if (text !== undefined) await this.setText(draft, text);
  }

  private async addSource(draft: Draft, id: string, title = 'Quoted post') {
    if (draft.meta.sources.some(s => s.id === id)) return;
    const html = await this.studio.sourceHtml(id);
    if (html && !draft.meta.sources.some(s => s.id === id)) draft.meta.sources.push({ id, title, text: quotableText(html), quotable: true });
  }

  private async resolveSources(draft: Draft) {
    const before = draft.meta.sources.length;
    for (const id of new Set(quotes(draft.text).map(q => q.id))) await this.addSource(draft, id);
    if (draft.meta.sources.length === before) return;
    await draft.serial(() => this.store(draft));
    this.changed(draft.meta.id);
  }

  view(draft: Draft): DraftView {
    const m = draft.meta;
    const text = (id: string) => m.sources.find(s => s.id === id && s.quotable)?.text;
    return {
      id: m.id, text: draft.text, rev: draft.rev, kind: m.kind, status: m.status, version: m.version,
      sync: m.conflict ? 'conflict' : draft.text === m.synced ? 'saved' : draft.error?.kind ?? 'pending',
      syncError: draft.error?.message ?? null, conflictText: m.conflict?.text ?? null,
      chat: m.chat, running: draft.running, canUndo: m.undo.length > 0 && !draft.running,
      sources: m.sources.map(({ id, title }) => ({ id, title })), broken: brokenQuotes(draft.text, text).map(({ id, line }) => ({ id, line })),
    };
  }
}

const excerpt = (md: string) => md.split('\n').filter(l => l.trim() && !/^\s*(!\[\[|>)/.test(l)).join(' ').replace(/\s+/g, ' ').slice(0, 140);

const sourcesFile = (sources: Source[]) => sources.length ? sources.map(s =>
  `## ${s.title}\n${s.quotable ? `Directive: ![[${s.id}]]` : 'Not a blyg post: it has no directive. Quote it with a plain > blockquote.'}\n\n${s.text.split('\n').join('\n\n')}\n`).join('\n---\n\n')
  : 'This draft quotes nothing.\n';
