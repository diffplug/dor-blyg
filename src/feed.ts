// One feed snapshot for every open page. Studio expires a reading cursor on any
// read mark or draft, and each uncached page is a costly D1 query, so nothing
// here polls: it loads on request and walks again when a cursor has expired.
import { Queue } from './queue.ts';
import { StudioError, type ReadingEntry, type Studio } from './studio.ts';

export interface FeedEntry {
  key: string; sub: string; id: string; title: string; html: string; at: string; own: boolean; l0: boolean;
  withdrawn: boolean; url: string | null; version: number; unread: boolean;
}

const PAGE = 50;
const MAX_WALK = 11;
/** Marks wait for a pause in reading: sending them expires the feed's cursor. */
const MARK_PAUSE = 120_000;

export class Feed {
  private entries = new Map<string, FeedEntry>();
  private cursor: string | null | undefined;
  private queue = new Queue();
  private marks = new Map<string, { sub: string; remoteId: string; version: number; readAt: string }>();
  private flushTimer: NodeJS.Timeout | undefined;
  private studio: Studio;

  constructor(studio: Studio) { this.studio = studio; }

  get(key: string) { return this.entries.get(key); }
  reset() { this.entries.clear(); this.cursor = undefined; }

  /** A page of entries from `from`, loading more when the snapshot is short. */
  slice(from: number, refresh: boolean): Promise<{ entries: FeedEntry[]; done: boolean }> {
    return this.queue.run(async () => {
      if (refresh) { await this.flush(); this.reset(); }
      for (let i = 0; i < MAX_WALK && this.entries.size <= from && this.cursor !== null; i++) await this.more();
      return { entries: [...this.entries.values()].slice(from, from + PAGE), done: this.cursor === null && this.entries.size <= from + PAGE };
    });
  }

  private async more() {
    try {
      const { items, page } = await this.studio.reading(PAGE, this.cursor ?? undefined);
      for (const entry of items) if (!this.entries.has(entry.key)) this.entries.set(entry.key, feedEntry(entry));
      this.cursor = page.nextCursor;
    } catch (error) {
      if (!(error instanceof StudioError) || error.code !== 'cursor-expired') throw error;
      this.cursor = undefined;
    }
  }

  markRead(keys: string[]) {
    const readAt = new Date().toISOString();
    for (const key of keys) {
      const entry = this.entries.get(key);
      if (!entry || entry.own || !entry.unread) continue;
      entry.unread = false;
      this.marks.set(key, { sub: entry.sub, remoteId: entry.id, version: entry.version, readAt });
    }
    if (!this.marks.size) return;
    clearTimeout(this.flushTimer);
    this.flushTimer = setTimeout(() => { this.flush().catch(() => {}); }, MARK_PAUSE);
  }

  async flush() {
    clearTimeout(this.flushTimer);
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
    html: e.contentHtml, at: e.displayAt, own: !i, l0: e.l0, withdrawn: e.withdrawn,
    url: i?.sourceUrl ?? null, version: i?.version ?? 0, unread: !!i && (i.readVersion ?? 0) < i.version,
  };
}
