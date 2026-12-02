// The few owner API calls this Tool makes (blygger-studio docs/api.md).

export class StudioError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) { super(message); this.status = status; this.code = code; }
}

export interface StubOf { origin?: string; id?: string; version?: number; url?: string }
export interface Item {
  id: string; revision: number; kind: 'fragment' | 'thread'; status: 'draft' | 'public' | 'private' | 'withdrawn';
  updated: string; version: number; contentMd: string; dirty: boolean; stubOf: StubOf | null;
}
export interface ReadingEntry {
  key: string; source: 'own' | 'imported'; kind: 'fragment' | 'thread'; withdrawn: boolean; l0: boolean;
  contentHtml: string; displayAt: string;
  own?: { id: string; private?: boolean; draft?: boolean };
  imported?: {
    subscriptionId: string; subscriptionTitle: string; remoteId: string; sourceUrl: string | null;
    version: number; readVersion: number | null;
  };
}
export interface Preview { html: string; errors?: { directive?: string; reason: string }[]; linkErrors?: { directive?: string; reason: string }[] }
interface Page<T> { items: T[]; page: { nextCursor: string | null } }

export class Studio {
  readonly origin: string;
  private readonly api: string;
  token: string | null = null;

  constructor(base: string) {
    const url = new URL(base);
    if (url.protocol !== 'https:' && !['127.0.0.1', 'localhost'].includes(url.hostname)) throw new Error('The blyg address must be https.');
    this.origin = url.href.endsWith('/') ? url.href : `${url.href}/`;
    this.api = `${this.origin}api`;
  }

  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    if (!this.token) throw new StudioError(401, 'no-token', 'Connect to Studio first.');
    let res: Response;
    try {
      res = await fetch(this.api + path, {
        method, redirect: 'error', signal: AbortSignal.timeout(30_000),
        headers: { authorization: `Bearer ${this.token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch { throw new StudioError(0, 'offline', 'Studio did not answer.'); }
    const data = await res.json().catch(() => null) as { code?: string; message?: string } | null;
    if (!res.ok) throw new StudioError(res.status, data?.code ?? 'failed', data?.message ?? `Studio answered ${res.status}.`);
    return data as T;
  }

  capabilities = () => this.call<{ contractVersion: string; scopes?: string[] }>('GET', '/capabilities');
  reading = (limit: number, cursor?: string) =>
    this.call<Page<ReadingEntry>>('GET', `/reading?limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
  markRead = (items: { sub: string; remoteId: string; version: number; readAt: string }[]) => this.call('POST', '/reading/read', { items });
  items = () => this.call<Page<Item>>('GET', '/items?limit=100');
  item = (id: string) => this.call<Item>('GET', `/items/${id}`);
  createBlank = () => this.call<Item>('POST', '/items', { mode: 'blank', kind: 'fragment', contentMd: '' });
  createResponse = (subscriptionId: string, remoteId: string) =>
    this.call<Item>('POST', '/items', { mode: 'response', source: { subscriptionId, remoteId } });
  update = (id: string, contentMd: string, kind: Item['kind'] | undefined, expectedRevision: number) =>
    this.call<Item>('PATCH', `/items/${id}`, { contentMd, ...(kind ? { kind } : {}), expectedRevision });
  remove = (id: string, expectedRevision: number) => this.call('DELETE', `/items/${id}`, { expectedRevision });
  publish = (id: string, expectedRevision: number) =>
    this.call<{ revision: number; version: number; warning?: string }>('POST', `/items/${id}/publish`, { expectedRevision, visibility: 'public' });
  preview = (contentMd: string, kind: string, itemId?: string) =>
    this.call<Preview>('POST', '/preview', { contentMd, kind, ...(itemId ? { itemId } : {}) });

  /** The held text of any item a directive can name, as publish would quote it. */
  async sourceHtml(id: string): Promise<string | null> {
    const { html, errors } = await this.preview(`![[${id}]]`, 'thread');
    return errors?.length ? null : html.replace(/<p class="provenance">[\s\S]*?<\/p>/g, '');
  }
}
