import { EventEmitter, once } from 'node:events';
import { mkdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { stripTypeScriptTypes } from 'node:module';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { announceTool, readJsonBody, reply, startToolServer } from '@dor-tools/scaffold/server';
import { HttpError } from '@dor-tools/scaffold/shared';
import { Agent } from './agent.ts';
import { Drafts } from './drafts.ts';
import { Feed } from './feed.ts';
import { readToken, storeToken } from './keychain.ts';
import { normalizeSelection } from './quotes.ts';
import { Studio, StudioError } from './studio.ts';

const studio = new Studio(process.argv[2] ?? 'https://blyg.nedshed.dev');
// DOR_BLYG_TOKEN is for a disposable test Studio; the real token is in the keychain.
studio.token = process.env.DOR_BLYG_TOKEN ?? await readToken(studio.origin);
const home = process.env.DOR_BLYG_HOME ?? join(homedir(), '.local/share/dor-blyg');
const root = join(home, new URL(studio.origin).host.replace(/[^\w.-]/g, '_'));
await mkdir(root, { recursive: true, mode: 0o700 });

// Pages long-poll for what changed, held inside the iframe proxy's 30 s idle limit.
const HOLD = 20_000;
const boot = Date.now();
let seq = 0;
let events: { seq: number; type: 'draft' | 'live'; id: string; text?: string }[] = [];
const moved = new EventEmitter().setMaxListeners(0);
const emit = (type: 'draft' | 'live', id: string, text?: string) => {
  // Only the newest of each matters: a page re-reads the draft, and live text is whole.
  events = events.filter(e => !(e.type === type && e.id === id));
  events.push({ seq: ++seq, type, id, text });
  moved.emit('event');
};

const drafts = new Drafts(root, studio, id => emit('draft', id));
const agent = new Agent(drafts, (id, text) => emit('live', id, text));
const feed = new Feed(studio);

const page = new URL('../page/', import.meta.url);
const CSP = "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; media-src https:; font-src 'self'; connect-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";

const str = (v: unknown, limit = 4096): string => {
  if (typeof v !== 'string' || v.length > limit) throw new HttpError(400);
  return v;
};
const TEXT_LIMIT = 500_000;

async function status() {
  if (!studio.token) return { connected: false, origin: studio.origin };
  let expires: number | null = null;
  try { expires = JSON.parse(Buffer.from(studio.token.split('.')[1], 'base64url').toString()).exp ?? null; } catch { /* not a JWT */ }
  return { connected: true, origin: studio.origin, expires };
}

const actions: Record<string, (body: any, closed: AbortSignal) => Promise<unknown>> = {
  status,
  async token({ token }) {
    const value = str(token).trim();
    const before = studio.token;
    studio.token = value;
    try {
      const { scopes } = await studio.capabilities();
      const missing = ['owner:read', 'owner:draft', 'owner:publish', 'reading:state'].filter(s => scopes && !scopes.includes(s));
      if (missing.length) throw new HttpError(400, `This token is missing: ${missing.join(', ')}`);
      if (!process.env.DOR_BLYG_TOKEN) await storeToken(studio.origin, value);
    } catch (error) {
      studio.token = before;
      if (error instanceof StudioError && error.kind === 'auth') throw new HttpError(400, 'Studio refused that token.');
      if (!(error instanceof HttpError) && !(error instanceof StudioError)) throw new HttpError(400, (error as Error).message);
      throw error;
    }
    feed.reset();
    drafts.retry();
    return status();
  },
  feed: ({ from, refresh }) => feed.slice(Number.isInteger(from) && from >= 0 ? from : 0, refresh === true),
  async read({ keys }) {
    if (!Array.isArray(keys) || keys.length > 500) throw new HttpError(400);
    feed.markRead(keys.map(k => str(k)));
  },
  drafts: () => drafts.list(),
  async create({ key, selection }) {
    if (key === undefined) return { id: await drafts.createBlank() };
    const entry = feed.get(str(key));
    if (!entry) throw new HttpError(404, 'Refresh the feed and try again.');
    return { id: await drafts.createResponse(entry, selection === undefined ? null : normalizeSelection(str(selection, TEXT_LIMIT)) || null) };
  },
  async open({ id }) {
    const draft = await drafts.get(str(id));
    // The copy here shows at once; Studio's arrives as a change if it moved.
    drafts.refresh(draft).catch(() => {});
    return drafts.view(draft);
  },
  draft: async ({ id }) => drafts.view(await drafts.get(str(id))),
  save: ({ id, text, rev }) => drafts.save(str(id), str(text, TEXT_LIMIT), rev),
  async preview({ id }) {
    const draft = await drafts.get(str(id));
    const { text } = draft;
    const { html, errors = [], linkErrors = [] } = await studio.preview(text, draft.kind, draft.meta.id);
    return { html, text, errors: [...errors, ...linkErrors].map(e => e.reason) };
  },
  publish: ({ id, text }) => drafts.publish(str(id), str(text, TEXT_LIMIT)),
  discard: ({ id }) => drafts.discard(str(id)),
  undo: ({ id }) => drafts.undo(str(id)),
  resolve: ({ id, keep }) => drafts.resolveConflict(str(id), keep === 'studio' ? 'studio' : 'mine'),
  chat: async ({ id, message }) => agent.send(await drafts.get(str(id)), str(message, 20_000)),
  stop: async ({ id }) => agent.stop(str(id)),
  poll: async ({ since, from }, closed) => {
    const fresh = from === boot && Number.isInteger(since) && since <= seq;
    if (!fresh) return { boot, seq, events: [], reset: true };
    if (seq === since) await once(moved, 'event', { signal: AbortSignal.any([closed, AbortSignal.timeout(HOLD)]) }).catch(() => {});
    return { boot, seq, events: events.filter(e => e.seq > since), reset: false };
  },
};

async function route(req: IncomingMessage, res: ServerResponse, prefix: string) {
  const path = req.url!.slice(prefix.length).split('?')[0];
  if (req.method !== 'POST') {
    if (path === '') return reply(res, 200, await readFile(new URL('index.html', page)), 'text/html; charset=utf-8');
    if (path === 'app.css') return reply(res, 200, await readFile(new URL('app.css', page)), 'text/css; charset=utf-8');
    if (path === 'app.js') return reply(res, 200, stripTypeScriptTypes(await readFile(new URL('app.ts', page), 'utf8')), 'text/javascript; charset=utf-8');
    throw new HttpError(404);
  }
  const name = path.startsWith('api/') ? path.slice(4) : '';
  if (!Object.hasOwn(actions, name)) throw new HttpError(404);
  const body = await readJsonBody(req, 1_000_000);
  const closed = new AbortController();
  res.on('close', () => closed.abort());
  try {
    const result = await actions[name](body ?? {}, closed.signal);
    if (!res.destroyed) reply(res, 200, JSON.stringify(result ?? null), 'application/json');
  } catch (error) {
    if (error instanceof StudioError) {
      // A dead token reads differently from a failure, so the page can ask for a new one.
      throw new HttpError(error.kind === 'auth' ? 401 : 502, error.message);
    }
    if (!(error instanceof HttpError)) console.error(`${name}:`, error);
    throw error;
  }
}

const tool = await startToolServer({ csp: CSP, post: true, unavailable: 'Something went wrong. The terminal has the details.', route,
  release: async () => { agent.stopAll(); await feed.flush().catch(() => {}); process.exit(0); } });
// No `dehydrate`: a Tool the phone is reading must not be stopped for being out of sight on the desktop.
process.stdout.write(announceTool({ ...tool, path: tool.prefix }, 'blyg'));
console.log(`blyg: reading and writing ${studio.origin}\ndrafts are kept in ${root}`);
