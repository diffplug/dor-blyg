// One feed snapshot for every open page. Studio expires a reading cursor on any
// read mark or draft, and each uncached page is a costly D1 query, so nothing
// here polls: it loads on request and walks again when a cursor has expired.
import { StudioError, type ReadingEntry, type Studio } from './studio.ts';

export interface FeedEntry {
  key: string; sub: string; id: string; title: string; html: string; at: string; own: boolean; l0: boolean;
  withdrawn: boolean; kind: string; url: string | null; version: number; unread: boolean;
}

const PAGE = 50;
const MAX_WALK = 10;

export class Feed {
  private entries = new Map<string, FeedEntry>();
  private cursor: string | null | undefined;
  private work: Promise<unknown> = Promise.resolve();
  private marks = new Map<string, { sub: string; remoteId: string; version: number; readAt: string }>();
  private flushTimer: NodeJS.Timeout | undefined;
  readonly studio: Studio;
  loadedAt = 0;

  constructor(studio: Studio) { this.studio = studio; }

  get(key: string) { return this.entries.get(key); }
  reset() { this.entries.clear(); this.cursor = undefined; this.loadedAt = 0; }

  /** Entries from `from`, loading another page when the snapshot is short. */
  slice(from: number, refresh: boolean): Promise<{ entries: FeedEntry[]; done: boolean }> {
    const run = async () => {
      if (refresh) { await this.flush(); this.reset(); }
      for (let i = 0; i < MAX_WALK && this.entries.size <= from && this.cursor !== null; i++) await this.more();
      return { entries: [...this.entries.values()].slice(from), done: this.cursor === null };
    };
    const next = this.work.then(run, run);
    this.work = next.catch(() => {});
    return next;
  }

  private async more() {
    try { this.add(await this.studio.reading(PAGE, this.cursor ?? undefined)); }
    catch (error) {
      if (!(error instanceof StudioError) || error.code !== 'cursor-expired') throw error;
      // Walk from the top until something new turns up.
      const known = this.entries.size;
      this.cursor = undefined;
      for (let i = 0; i < MAX_WALK && this.entries.size === known && this.cursor !== null; i++) {
        this.add(await this.studio.reading(PAGE, this.cursor ?? undefined));
      }
    }
  }

  private add({ items, page }: { items: ReadingEntry[]; page: { nextCursor: string | null } }) {
    for (const entry of items) if (!this.entries.has(entry.key)) this.entries.set(entry.key, feedEntry(entry));
    this.cursor = page.nextCursor;
    this.loadedAt = Date.now();
  }

  markRead(keys: string[]) {
    const readAt = new Date().toISOString();
    for (const key of keys) {
      const entry = this.entries.get(key);
      if (!entry || entry.own || !entry.unread) continue;
      entry.unread = false;
      this.marks.set(key, { sub: entry.sub, remoteId: entry.id, version: entry.version, readAt });
    }
    // Batched: one Studio write for a whole scroll.
    if (this.marks.size) this.flushTimer ??= setTimeout(() => { this.flush().catch(() => {}); }, 15_000);
  }

  async flush() {
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    const batch = [...this.marks].slice(0, 500);
    if (!batch.length) return;
    for (const [key] of batch) this.marks.delete(key);
    try { await this.studio.markRead(batch.map(([, mark]) => mark)); }
    catch (error) { for (const [key, mark] of batch) if (!this.marks.has(key)) this.marks.set(key, mark); throw error; }
  }
}

function feedEntry(e: ReadingEntry): FeedEntry {
  const i = e.imported;
  return {
    key: e.key, sub: i?.subscriptionId ?? '~own', id: i?.remoteId ?? e.own?.id ?? '', title: i?.subscriptionTitle ?? 'You',
    html: e.contentHtml, at: e.displayAt, own: !i, l0: e.l0, withdrawn: e.withdrawn, kind: e.kind,
    url: i?.sourceUrl ?? null, version: i?.version ?? 0, unread: !!i && (i.readVersion ?? 0) < i.version,
  };
}
