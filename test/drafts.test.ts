import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { Drafts } from '../src/drafts.ts';
import { Feed } from '../src/feed.ts';
import { StudioError, type Item, type Studio } from '../src/studio.ts';

const ID = '4xk9v7x07hg38zwkpteq0h6yy4';
const SOURCE = '6jdkex3bg0gkcnnfn8030rzqyd';
const dirs: string[] = [];
after(() => Promise.all(dirs.map(d => rm(d, { recursive: true }))));

async function setup(contentMd = 'hello') {
  const root = await mkdtemp(join(tmpdir(), 'dor-blyg-'));
  dirs.push(root);
  const item: Item = { id: ID, revision: 1, kind: 'fragment', status: 'draft', updated: '', version: 0, contentMd, dirty: true, stubOf: null };
  const fake = {
    offline: false,
    async item() { return { ...item }; },
    async createBlank() { return { ...item }; },
    async update(_id: string, text: string, kind: Item['kind'] | undefined, revision: number) {
      if (fake.offline) throw new StudioError(0, 'offline', 'Studio did not answer.');
      if (revision !== item.revision) throw new StudioError(409, 'revision-conflict', 'stale');
      item.contentMd = text; item.revision++; if (kind) item.kind = kind;
      return { ...item };
    },
    async publish(_id: string, revision: number) { assert.equal(revision, item.revision); item.revision++; item.version++; return { revision: item.revision, version: item.version }; },
    async remove(_id: string, revision: number) { if (revision !== item.revision) throw new StudioError(409, 'revision-conflict', 'stale'); },
    async sourceHtml() { return '<p>First one.</p><p>Second one.</p>'; },
  };
  const studio = fake as unknown as Studio & typeof fake;
  const drafts = new Drafts(root, studio, () => {});
  await drafts.createBlank();
  return { root, item, fake, drafts, draft: await drafts.get(ID), studio };
}

test('an edit is on disk at once, and an unreachable Studio loses nothing', async () => {
  const { root, fake, drafts, draft, item } = await setup();
  fake.offline = true;
  const saved = await drafts.save(ID, 'edited', draft.rev);
  assert.equal(await readFile(join(root, ID, 'work', 'draft.md'), 'utf8'), 'edited');
  assert.equal(saved.draft.sync, 'pending');
  await drafts.push(draft);
  assert.equal(drafts.view(draft).sync, 'offline');
  fake.offline = false;
  await drafts.push(draft);
  assert.equal(item.contentMd, 'edited');
  assert.equal(drafts.view(draft).sync, 'saved');
});

test('a save from a stale page is refused', async () => {
  const { drafts, draft } = await setup();
  const rev = draft.rev;
  await drafts.save(ID, 'from the phone', rev);
  assert.equal((await drafts.save(ID, 'from the desktop', rev)).stale, true);
  assert.equal(draft.text, 'from the phone');
  await drafts.push(draft);
});

test('an edit in Studio is never replaced without being asked', async () => {
  const { drafts, draft, item } = await setup();
  item.contentMd = 'from Studio'; item.revision++;
  await drafts.save(ID, 'mine', draft.rev);
  await drafts.push(draft);
  assert.equal(item.contentMd, 'from Studio');
  assert.equal(drafts.view(draft).conflictText, 'from Studio');
  await assert.rejects(drafts.publish(ID, 'mine'), { status: 409 });
  await drafts.resolveConflict(ID, 'mine');
  assert.equal(item.contentMd, 'mine');
});

test('an unedited draft takes Studio’s newer copy', async () => {
  const { drafts, draft, item } = await setup();
  item.contentMd = 'from Studio'; item.revision++;
  await drafts.refresh(draft);
  assert.equal(draft.text, 'from Studio');
  assert.equal(drafts.view(draft).sync, 'saved');
});

test('publishing sends exactly the reviewed text', async () => {
  const { drafts, draft, item } = await setup();
  await drafts.save(ID, 'final', draft.rev);
  await assert.rejects(drafts.publish(ID, 'hello'), { status: 409 });
  assert.equal((await drafts.publish(ID, 'final')).version, 1);
  assert.equal(item.contentMd, 'final');
});

test('an agent turn can be undone, and locks the draft while it runs', async () => {
  const { drafts, draft, item } = await setup();
  await drafts.beginTurn(draft, 'shorten it');
  assert.equal((await drafts.save(ID, 'typed meanwhile', draft.rev)).stale, true);
  // A metadata save mid-turn must not put the old text back.
  item.revision++;
  await drafts.refresh(draft);
  await writeFile(draft.draftFile, 'h');
  await drafts.endTurn(draft, { role: 'agent', text: 'Done.' });
  assert.equal(draft.text, 'h');
  await drafts.undo(ID);
  assert.equal(draft.text, 'hello');
  await drafts.push(draft);
});

test('a slow Studio does not delay an edit reaching the disk', async () => {
  const { root, drafts, draft, fake } = await setup();
  let release!: () => void;
  const update = fake.update;
  fake.update = async (...args) => { await new Promise<void>(done => { release = done; }); return update(...args); };
  await drafts.save(ID, 'one', draft.rev);
  const pushing = drafts.push(draft);
  await new Promise(done => setTimeout(done, 10));
  await drafts.save(ID, 'two', draft.rev);
  assert.equal(await readFile(join(root, ID, 'work', 'draft.md'), 'utf8'), 'two');
  release();
  await pushing;
  fake.update = update;
  await drafts.push(draft);
});

test('deleting a draft that was edited in Studio is refused', async () => {
  const { drafts, draft, item } = await setup();
  item.contentMd = 'from Studio'; item.revision++;
  await assert.rejects(drafts.discard(ID), { status: 409 });
  assert.equal(draft.text, 'from Studio');
});

test('a push refused for its token is sent again after a new one', async () => {
  const { drafts, draft, item, fake } = await setup();
  const update = fake.update;
  fake.update = async () => { throw new StudioError(401, 'unauthorized', 'no'); };
  await drafts.save(ID, 'edited', draft.rev);
  await drafts.push(draft);
  assert.equal(drafts.view(draft).sync, 'auth');
  fake.update = update;
  drafts.retry();
  await new Promise(done => setTimeout(done, 20));
  assert.equal(item.contentMd, 'edited');
});

test('a quoting fragment becomes a thread, and a wrong quote is reported', async () => {
  const { drafts, draft, item } = await setup();
  await drafts.save(ID, `![[${SOURCE}]]\n> First two.\n\nMine.`, draft.rev);
  await drafts.push(draft);
  assert.equal(item.kind, 'thread');
  await new Promise(done => setTimeout(done, 20));
  assert.deepEqual(drafts.view(draft).broken, [{ line: 1 }]);
});

test('the feed walks past an expired cursor without repeating entries', async () => {
  const entry = (n: number) => ({ key: `k${n}`, source: 'imported', kind: 'fragment', withdrawn: false, l0: false, contentHtml: '', displayAt: '', imported: { subscriptionId: 's', subscriptionTitle: 'S', remoteId: `r${n}`, sourceUrl: null, version: 1, readVersion: null } });
  let expired = true;
  const studio = { async reading(_limit: number, cursor?: string) {
    if (cursor === 'a' && expired) { expired = false; throw new StudioError(409, 'cursor-expired', 'expired'); }
    return cursor === undefined ? { items: [entry(1), entry(2)], page: { nextCursor: 'a' } } : { items: [entry(2), entry(3)], page: { nextCursor: null } };
  } } as unknown as Studio;
  const feed = new Feed(studio);
  assert.deepEqual((await feed.slice(0, false)).entries.map(e => e.key), ['k1', 'k2']);
  const rest = await feed.slice(2, false);
  assert.deepEqual(rest, { entries: rest.entries, done: true });
  assert.deepEqual(rest.entries.map(e => e.key), ['k3']);
});
