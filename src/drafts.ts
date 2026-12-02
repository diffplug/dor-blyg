// Drafts live on this computer first: every edit is on disk before anything
// else happens, then pushed to Studio on a pause. Studio's item revision
// guards the push, so an edit made in Studio is never silently replaced.
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { HttpError } from '@dor-tools/scaffold/shared';
import { Queue } from './queue.ts';
import { brokenQuotes, quotableText, quoteLines, quotes } from './quotes.ts';
import { StudioError, type Item, type Studio } from './studio.ts';

export interface ChatLine { role: 'you' | 'agent' | 'note'; text: string }
interface Source { id: string; title: string; text: string; quotable: boolean }

interface Meta {
  id: string; kind: Item['kind']; status: Item['status']; version: number;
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
}

type PushFailure = 'offline' | 'auth' | 'error';
export interface DraftView {
  id: string; text: string; rev: number; status: Item['status']; version: number;
  sync: 'saved' | 'pending' | 'conflict' | PushFailure; syncError: string | null; conflictText: string | null;
  chat: ChatLine[]; running: boolean; canUndo: boolean; hasSources: boolean; broken: { line: number }[];
}

const PUSH_DELAY = 4_000;
const RETRY = 30_000;
const SOURCE_RETRY = 60_000;
const UNDO_LIMIT = 20;
const ID = /^[0-9a-z]{26}$/;

export class Draft {
  rev = 1;
  /** An agent turn holds draft.md; nothing here writes it until the turn ends. */
  running = false;
  failure: { kind: PushFailure; message: string } | null = null;
  timer: NodeJS.Timeout | undefined;
  /** Separate, so a slow Studio never delays an edit reaching the disk. */
  readonly disk = new Queue();
  readonly remote = new Queue();
  /** Source lookups in flight or failed, with when they began. */
  readonly lookups = new Map<string, { at: number; done: Promise<void> }>();
  text: string;
  readonly meta: Meta;
  readonly dir: string;
  constructor(dir: string, meta: Meta, text: string) { this.dir = dir; this.meta = meta; this.text = text; }
  get work() { return join(this.dir, 'work'); }
  get draftFile() { return join(this.work, 'draft.md'); }
  /** Only a thread may quote, and the kind is fixed by the first publication. */
  get kind(): Item['kind'] { return this.meta.version === 0 && quotes(this.text).length ? 'thread' : this.meta.kind; }
  pushUndo() {
    this.meta.undo.push(this.text);
    this.meta.undo.splice(0, this.meta.undo.length - UNDO_LIMIT);
  }
}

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
    return items.filter(i => i.status === 'draft' || (i.status === 'public' && i.dirty))
      .map(i => ({ id: i.id, status: i.status, updated: i.updated, excerpt: excerpt(this.open.get(i.id)?.text ?? i.contentMd) }));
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
    if (selection && draft.meta.sources.some(s => s.quotable && s.id === entry.id && s.text.includes(selection))) {
      await this.setText(draft, `![[${entry.id}]]\n${quoteLines(selection)}\n\n`);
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

  /** A draft the agent is not holding. */
  private async idle(id: string): Promise<Draft> {
    const draft = await this.get(id);
    if (draft.running) throw new HttpError(409, 'The agent is still editing.');
    return draft;
  }

  private async load(id: string): Promise<Draft> {
    const dir = join(this.root, id);
    try {
      const meta = JSON.parse(await readFile(join(dir, 'meta.json'), 'utf8')) as Meta;
      const draft = new Draft(dir, meta, await readFile(join(dir, 'work', 'draft.md'), 'utf8'));
      this.open.set(id, draft);
      if (draft.text !== meta.synced) this.schedule(draft, 0);
      return draft;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return this.adopt(await this.studio.item(id), []);
    }
  }

  private async adopt(item: Item, sources: Source[], title?: string): Promise<Draft> {
    const draft = new Draft(join(this.root, item.id), {
      id: item.id, kind: item.kind, status: item.status, version: item.version, revision: item.revision, synced: item.contentMd,
      conflict: null, sources, chat: [], session: null, undo: [],
    }, item.contentMd);
    await mkdir(draft.work, { recursive: true, mode: 0o700 });
    await writeAtomic(draft.draftFile, draft.text);
    await this.storeMeta(draft);
    this.open.set(item.id, draft);
    if (item.stubOf?.id) await this.addSource(draft, item.stubOf.id, title);
    await this.resolveSources(draft);
    return draft;
  }

  private storeMeta(draft: Draft) {
    return draft.disk.run(() => writeAtomic(join(draft.dir, 'meta.json'), JSON.stringify(draft.meta)));
  }

  /** The one place draft.md is written outside an agent turn. */
  private writeText(draft: Draft, text: string): Promise<void> {
    if (draft.running) throw new HttpError(409, 'The agent is still editing.');
    draft.text = text;
    draft.rev++;
    return draft.disk.run(() => writeAtomic(draft.draftFile, text));
  }

  /** Takes Studio's copy when it moved and nothing local would be lost. */
  async refresh(draft: Draft) {
    const moved = await draft.remote.run(async () => {
      const item = await this.studio.item(draft.meta.id);
      if (item.revision === draft.meta.revision) return false;
      await this.reconcile(draft, item);
      return true;
    });
    if (moved) this.changed(draft.meta.id);
  }

  private async reconcile(draft: Draft, item: Item) {
    const m = draft.meta;
    m.status = item.status; m.version = item.version;
    if (item.contentMd !== m.synced && item.contentMd !== draft.text && (draft.text !== m.synced || draft.running)) {
      m.conflict = { text: item.contentMd, revision: item.revision };
    } else {
      const untouched = draft.text === m.synced;
      Object.assign(m, { synced: item.contentMd, revision: item.revision, conflict: null });
      if (untouched && draft.text !== item.contentMd) await this.writeText(draft, item.contentMd);
    }
    await this.storeMeta(draft);
  }

  /** A Studio write at the revision we hold. When Studio has moved on, it is
   * retried only if Studio's text is still the one we knew. */
  private async guarded<T>(draft: Draft, write: (revision: number) => Promise<T>): Promise<T> {
    const m = draft.meta;
    const known = m.synced;
    try { return await write(m.revision); }
    catch (error) {
      if (!(error instanceof StudioError) || error.code !== 'revision-conflict') throw error;
      await this.reconcile(draft, await this.studio.item(m.id));
      if (m.conflict) throw new HttpError(409, 'Studio has a different copy. Choose one first.');
      if (m.synced !== known) throw new HttpError(409, 'This changed in Studio. Look again first.');
      return write(m.revision);
    }
  }

  /** A page's edit. A `stale` answer took nothing: the agent or another page moved the draft. */
  async save(id: string, text: string, rev: number): Promise<{ stale: boolean; draft: DraftView }> {
    const draft = await this.get(id);
    const stale = draft.running || (rev !== draft.rev && text !== draft.text);
    if (!stale) await this.setText(draft, text);
    return { stale, draft: this.view(draft) };
  }

  private async setText(draft: Draft, text: string) {
    if (text === draft.text) return;
    await this.writeText(draft, text);
    this.schedule(draft, PUSH_DELAY);
    this.resolveSources(draft);
    this.changed(draft.meta.id);
  }

  private schedule(draft: Draft, delay: number) {
    clearTimeout(draft.timer);
    draft.timer = setTimeout(() => { this.push(draft).catch(() => {}); }, delay);
  }

  /** Sends what Studio lacks, after a new token. */
  retry() { for (const draft of this.open.values()) if (draft.text !== draft.meta.synced) this.schedule(draft, 0); }

  /** Sends the local text to Studio, recording why it could not. */
  async push(draft: Draft): Promise<void> {
    clearTimeout(draft.timer);
    await draft.remote.run(async () => {
      const m = draft.meta;
      const { text, kind } = draft;
      if (text === m.synced || m.conflict || draft.running) return;
      try {
        const item = await this.guarded(draft, revision => this.studio.update(m.id, text, kind === m.kind ? undefined : kind, revision));
        Object.assign(m, { kind: item.kind, synced: text, revision: item.revision, status: item.status, version: item.version });
        draft.failure = null;
      } catch (error) {
        // A conflict is recorded in `meta` and shown as one.
        if (!(error instanceof HttpError)) {
          const kind = error instanceof StudioError ? error.kind : 'error';
          draft.failure = { kind, message: (error as Error).message };
          if (kind === 'offline') this.schedule(draft, RETRY);
        }
      }
      await this.storeMeta(draft);
    });
    this.changed(draft.meta.id);
  }

  async resolveConflict(id: string, keep: 'mine' | 'studio') {
    const draft = await this.idle(id);
    const { conflict } = draft.meta;
    if (!conflict) throw new HttpError(409, 'Nothing to resolve.');
    Object.assign(draft.meta, { synced: conflict.text, revision: conflict.revision, conflict: null });
    if (keep === 'studio') { draft.pushUndo(); await this.writeText(draft, conflict.text); }
    await this.storeMeta(draft);
    await this.push(draft);
  }

  async publish(id: string, text: string) {
    const draft = await this.idle(id);
    if (text !== draft.text) throw new HttpError(409, 'The draft changed since you reviewed it.');
    await this.push(draft);
    const m = draft.meta;
    if (m.conflict) throw new HttpError(409, 'Studio has a different copy. Choose one first.');
    if (m.synced !== text) throw new HttpError(502, draft.failure?.message ?? 'Studio does not have this text yet.');
    try {
      const result = await draft.remote.run(async () => {
        const r = await this.guarded(draft, revision => this.studio.publish(id, revision));
        Object.assign(m, { revision: r.revision, version: r.version, status: 'public' });
        await this.storeMeta(draft);
        return r;
      });
      return { version: result.version, warning: result.warning ?? null };
    } finally { this.changed(id); }
  }

  async discard(id: string) {
    const draft = await this.idle(id);
    if (draft.meta.status !== 'draft') throw new HttpError(409, 'Only an unpublished draft can be deleted.');
    clearTimeout(draft.timer);
    try {
      await draft.remote.run(async () => {
        await this.guarded(draft, revision => this.studio.remove(id, revision));
        this.open.delete(id);
        await draft.disk.run(() => rm(draft.dir, { recursive: true, force: true }));
      });
    } finally { this.changed(id); }
  }

  /** One agent turn: the agent alone holds the draft file until `endTurn`. */
  async beginTurn(draft: Draft, message: string) {
    if (draft.running) throw new HttpError(409, 'The agent is already working.');
    draft.running = true;
    draft.meta.chat.push({ role: 'you', text: message });
    draft.pushUndo();
    this.changed(draft.meta.id);
    await this.resolveSources(draft);
    await draft.disk.run(() => writeAtomic(join(draft.work, 'sources.md'), sourcesFile(draft.meta.sources)));
    await this.storeMeta(draft);
  }

  /** Picks up what the agent has written so far. */
  async readBack(draft: Draft) {
    const text = await readFile(draft.draftFile, 'utf8').catch(() => draft.text);
    if (text === draft.text) return;
    draft.text = text;
    draft.rev++;
    this.changed(draft.meta.id);
  }

  async endTurn(draft: Draft, reply: ChatLine) {
    await this.readBack(draft);
    const m = draft.meta;
    if (m.undo.at(-1) === draft.text) m.undo.pop();
    m.chat.push(reply);
    draft.running = false;
    await this.storeMeta(draft);
    if (draft.text !== m.synced) this.schedule(draft, 0);
    this.resolveSources(draft);
    this.changed(m.id);
  }

  async undo(id: string) {
    const draft = await this.idle(id);
    const text = draft.meta.undo.pop();
    if (text === undefined) return;
    await this.setText(draft, text);
    await this.storeMeta(draft);
    this.changed(id);
  }

  /** Looks a source up once; one that failed is tried again after a while. */
  private addSource(draft: Draft, id: string, title = 'Quoted post'): Promise<void> {
    const { sources } = draft.meta;
    if (sources.some(s => s.id === id)) return Promise.resolve();
    const last = draft.lookups.get(id);
    if (last && Date.now() - last.at < SOURCE_RETRY) return last.done;
    const done = this.studio.sourceHtml(id).then(async html => {
      if (!html) return;
      sources.push({ id, title, text: quotableText(html), quotable: true });
      await this.storeMeta(draft);
      this.changed(draft.meta.id);
    }).catch(() => {});
    draft.lookups.set(id, { at: Date.now(), done });
    return done;
  }

  private async resolveSources(draft: Draft) {
    await Promise.all(quotes(draft.text).map(q => this.addSource(draft, q.id)));
  }

  view(draft: Draft): DraftView {
    const m = draft.meta;
    const text = (id: string) => m.sources.find(s => s.id === id && s.quotable)?.text;
    return {
      id: m.id, text: draft.text, rev: draft.rev, status: m.status, version: m.version,
      sync: m.conflict ? 'conflict' : draft.text === m.synced ? 'saved' : draft.failure?.kind ?? 'pending',
      syncError: draft.failure?.message ?? null, conflictText: m.conflict?.text ?? null,
      chat: m.chat, running: draft.running, canUndo: m.undo.length > 0 && !draft.running,
      hasSources: m.sources.length > 0, broken: brokenQuotes(draft.text, text).map(({ line }) => ({ line })),
    };
  }
}

const excerpt = (md: string) => md.split('\n').filter(l => l.trim() && !/^\s*(!\[\[|>)/.test(l)).join(' ').replace(/\s+/g, ' ').slice(0, 140);

const sourcesFile = (sources: Source[]) => sources.length ? sources.map(s =>
  `## ${s.title}\n${s.quotable ? `Directive: ![[${s.id}]]` : 'Not a blyg post: it has no directive. Quote it with a plain > blockquote.'}\n\n${s.text.split('\n').join('\n\n')}\n`).join('\n---\n\n')
  : 'This draft quotes nothing.\n';
