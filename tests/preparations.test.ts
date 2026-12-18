import { listeners, createPlaylist } from './fixtures/listeners.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, stat, writeFile, open } from 'node:fs/promises';
import { join } from 'node:path';
import { AppError } from '../src/model.js';
import { Engine } from '../src/engine.js';
import { FakePlayback } from './fixtures/fake-playback.js';
import { FileStore } from '../src/store.js';
import { PreparationManager, PreparationFileStore, preparationLimits, preparationStateSchema,
  encodePreparationView, type PreparationStore, type PreparationState, type PreparationOperation, type PreparationView, type SavedSelection } from '../src/preparations.js';

class MemoryStore implements PreparationStore {
  states = new Map<string, PreparationState>();
  fail: 'before' | 'after' | null = null;
  async load(id: string) { return structuredClone(this.states.get(id) ?? null); }
  async save(state: PreparationState) {
    if (this.fail === 'before') throw new Error('Synthetic storage failure.');
    this.states.set(state.ownerId, preparationStateSchema.parse(structuredClone(state)));
    if (this.fail === 'after') throw new Error('Synthetic lost acknowledgement.');
  }
}
const status = (code: number) => (error: unknown) => error instanceof AppError && error.status === code;
const binding = randomUUID();
const selected = (number = 1): SavedSelection => ({ source: 'music-assistant', sourceBindingId: binding,
  recording: { provider: 'private-provider-instance', itemId: `recording-${number}`, uri: `spotify://track/private-uri-${number}`, version: 'Original' },
  metadata: { title: `Private title ${number}`, artist: 'Private artist', album: 'Private album', version: 'Original', provider: 'Spotify', duration: 180,
    artworkId: `image:${'a'.repeat(64)}`, artistArtworkId: `image:${'b'.repeat(64)}` } });
async function fixture(store: PreparationStore = new MemoryStore()) {
  let now = 1_800_000_000_000;
  const manager = new PreparationManager(store, () => now); const owner = await createPlaylist(manager);
  const op = async (): Promise<PreparationOperation> => ({ id: randomUUID(), revision: (await manager.read(owner.credential)).revision, issuedAt: now });
  return { store, manager, owner, op, now: () => now, advance(ms: number) { now += ms; },
    add: async (number = 1) => manager.add(owner.credential, await op(), selected(number)) };
}

test('private preparation persists exact identities/order across restart with private file permissions and an allowlisted owner view', async () => {
  const dir = await mkdtemp('/tmp/opencode/doom-room-preparation-store-'); const store = new PreparationFileStore(dir);
  const f = await fixture(store); const first = await f.add(); const second = await f.add(2);
  await f.manager.move(f.owner.credential, await f.op(), second.entryId, first.entryId);
  const restored = new PreparationManager(new PreparationFileStore(dir)); const view = await restored.read(f.owner.credential);
  assert.deepEqual(view.upcoming.map(item => item.id), [second.entryId, first.entryId]);
  const saved = await restored.selection(f.owner.credential, second.entryId); assert.deepEqual(saved, selected(2));
  const filename = join(dir, 'preparations', `${view.ownerId}.json`); const raw = await readFile(filename, 'utf8');
  assert.equal((await stat(filename)).mode & 0o777, 0o600); assert.equal((await stat(join(dir, 'preparations'))).mode & 0o777, 0o700);
  assert.ok(raw.includes('spotify://track/private-uri-2')); assert.ok(!raw.includes(f.owner.credential));
  const serialized = JSON.stringify(view);
  for (const secret of ['private-provider-instance', 'private-uri', binding, 'image:', 'credentials', 'recoveryHash', 'receipts', f.owner.credential]) assert.ok(!serialized.includes(secret), secret);
  assert.equal(view.upcoming[0]!.title, 'Private title 2'); assert.equal(view.upcoming[0]!.provider, 'Spotify');
});

test('add appends, exact duplicates do not multiply, retry identities cannot be reused for different changes', async () => {
  const f = await fixture(); const operation = await f.op(); const first = await f.manager.add(f.owner.credential, operation, selected());
  const retry = await f.manager.add(f.owner.credential, operation, selected());
  assert.equal(retry.replayed, true); assert.equal(retry.view.revision, first.view.revision); assert.equal(retry.entryId, first.entryId);
  const duplicate = await f.add(); assert.equal(duplicate.entryId, first.entryId); assert.equal(duplicate.view.upcoming.length, 1);
  const second = await f.add(2); assert.deepEqual(second.view.upcoming.map(item => item.id), [first.entryId, second.entryId]);
  await assert.rejects(f.manager.add(f.owner.credential, operation, selected(3)), status(409));
  await assert.rejects(f.manager.move(f.owner.credential, operation, second.entryId, first.entryId), status(409));
});

test('equivalent-source descriptors deduplicate across provider additions and still read legacy saved choices', async () => {
  const f = await fixture(); const original = selected();
  if (original.source !== 'music-assistant') throw Error();
  const first = await f.manager.add(f.owner.credential, await f.op(), original);
  const replacement = structuredClone(original);
  replacement.recording = { provider: 'second-provider', itemId: 'same-song', uri: 'tidal://track/same-song', version: 'Original', equivalents: [original.recording] };
  const duplicate = await f.manager.add(f.owner.credential, await f.op(), replacement);
  assert.equal(duplicate.entryId, first.entryId); assert.equal(duplicate.view.upcoming.length, 1);
  assert.deepEqual(await f.manager.selection(f.owner.credential, first.entryId), original);
});

test('source recovery keeps the current position and prior plays, and cannot overwrite a concurrent source change', async () => {
  const f = await fixture(); const credential = f.owner.credential;
  const saved = selected(); assert.equal(saved.source, 'music-assistant');
  saved.recording.identity = { provider: saved.recording.provider, item_id: saved.recording.itemId,
    name: saved.metadata.title, version: saved.recording.version, duration: 180, artists: [{ name: saved.metadata.artist }],
    album: { name: saved.metadata.album }, external_ids: [['isrc', 'USABC1234567']] };
  const first = await f.manager.add(credential, await f.op(), saved); const playbackId = randomUUID();
  await f.manager.playHead(credential, first.entryId, first.view.revision, async () => ({ playbackId, value: undefined }));
  const second = await f.add(2);
  await f.manager.restore(credential, await f.op(), first.entryId);
  const third = await f.add(3);
  const recovered = structuredClone(saved);
  recovered.recording.provider = recovered.metadata.provider = 'tidal';
  recovered.recording.uri = 'tidal://track/replacement'; recovered.recording.itemId = 'replacement';
  let begin!: () => void; let finish!: (selection: SavedSelection) => void;
  const started = new Promise<void>(resolve => { begin = resolve; });
  const response = new Promise<SavedSelection>(resolve => { finish = resolve; });
  const pending = f.manager.recoverCaptured(credential, await f.op(), first.entryId, 'old-proposal', async () => {
    begin(); return response;
  });
  await started;
  const result = await f.manager.recoverCaptured(credential, await f.op(), first.entryId, 'current-proposal', async () => recovered);
  assert.deepEqual(result.view.upcoming.map(item => item.id), [second.entryId, first.entryId, third.entryId]);
  assert.deepEqual(result.view.upcoming[1], { ...third.view.upcoming[1], provider: 'tidal', playCount: 1 });
  finish(saved);
  await assert.rejects(pending, status(409));
  assert.deepEqual(await f.manager.selection(credential, first.entryId), recovered);
  const state = await f.store.load(result.view.ownerId);
  assert.deepEqual(state!.entries.find(entry => entry.id === first.entryId)!.playbackIds, [playbackId]);
});

test('concurrent edits from one view each apply to the current list and never overwrite one another', async () => {
  const f = await fixture(); const operation = await f.op();
  const [one, two] = await Promise.all([f.manager.add(f.owner.credential, operation, selected()),
    f.manager.add(f.owner.credential, { ...operation, id: randomUUID() }, selected(2))]);
  const first = { id: one.entryId }; const second = two;
  assert.deepEqual(two.view.upcoming.map(item => item.id), [one.entryId, two.entryId]);
  // A change made against an older view still applies when it makes sense on the list as it is now.
  const stale = await f.op(); const third = await f.add(3);
  const reordered = await f.manager.move(f.owner.credential, stale, second.entryId, first.id);
  assert.deepEqual(reordered.view.upcoming.map(item => item.id), [second.entryId, first.id, third.entryId]);
  await f.manager.move(f.owner.credential, await f.op(), second.entryId, third.entryId);
  assert.deepEqual((await f.manager.read(f.owner.credential)).upcoming.map(item => item.id), [first.id, second.entryId, third.entryId]);
  // One that no longer makes sense is refused: the place it named is not upcoming any more.
  const removed = await f.op(); await f.manager.remove(f.owner.credential, await f.op(), first.id);
  await assert.rejects(f.manager.move(f.owner.credential, removed, third.entryId, first.id), status(409));
  await f.manager.restore(f.owner.credential, await f.op(), first.id, second.entryId);
  const moved = await f.manager.move(f.owner.credential, await f.op(), third.entryId, first.id);
  assert.deepEqual(moved.view.upcoming.map(item => item.id), [third.entryId, first.id, second.entryId]);
  const bottom = await f.manager.move(f.owner.credential, await f.op(), third.entryId, null);
  assert.deepEqual(bottom.view.upcoming.map(item => item.id), [first.id, second.entryId, third.entryId]);
});

test('removal is reversible without dropping source identity and foreign/missing anchors cannot edit another owner’s list', async () => {
  const f = await fixture(); const first = await f.add(); const second = await f.add(2);
  const removed = await f.manager.remove(f.owner.credential, await f.op(), first.entryId);
  assert.deepEqual(removed.view.upcoming.map(item => item.id), [second.entryId]); assert.equal(removed.view.removed[0]!.id, first.entryId);
  await assert.rejects(f.manager.restore(f.owner.credential, await f.op(), first.entryId, randomUUID()), status(404));
  const restored = await f.manager.restore(f.owner.credential, await f.op(), first.entryId, second.entryId);
  assert.deepEqual(restored.view.upcoming.map(item => item.id), [first.entryId, second.entryId]); assert.equal(restored.view.removed.length, 0);
  assert.deepEqual(await f.manager.selection(f.owner.credential, first.entryId), selected());
  const other = await createPlaylist(f.manager); const otherEntry = await f.manager.add(other.credential, { id: randomUUID(), revision: 0, issuedAt: f.now() }, selected(3));
  await assert.rejects(f.manager.move(f.owner.credential, await f.op(), first.entryId, otherEntry.entryId), status(404));
  await assert.rejects(f.manager.remove(other.credential, { id: randomUUID(), revision: otherEntry.view.revision, issuedAt: f.now() }, first.entryId), status(404));
});

test('played history is non-destructive; stale play requests and add retries never consume or resurrect another head', async () => {
  const f = await fixture(); const operation = await f.op(); const first = await f.manager.add(f.owner.credential, operation, selected()); const second = await f.add(2);
  let starts = 0; const start = async () => { starts++; return { playbackId: randomUUID(), value: undefined }; };
  await assert.rejects(f.manager.playHead(f.owner.credential, second.entryId, second.view.revision, start), status(409));
  // The revision a page saw is not compared: the first song is still first after the second was added.
  const played = (await f.manager.playHead(f.owner.credential, first.entryId, first.view.revision, start)).preparation!;
  assert.deepEqual(played.upcoming.map(item => item.id), [second.entryId]); assert.equal(played.played[0]!.id, first.entryId); assert.equal(played.played[0]!.playCount, 1);
  await assert.rejects(f.manager.playHead(f.owner.credential, first.entryId, second.view.revision, start), status(409));
  const retry = await f.manager.add(f.owner.credential, operation, selected()); assert.equal(retry.replayed, true); assert.deepEqual(retry.view, played);
  const restore = await f.manager.restore(f.owner.credential, await f.op(), first.entryId, second.entryId);
  assert.equal(restore.view.upcoming[0]!.id, first.entryId); assert.equal(restore.view.upcoming[0]!.playCount, 1);
  await f.manager.remove(f.owner.credential, await f.op(), first.entryId);
  await assert.rejects(f.manager.playHead(f.owner.credential, first.entryId, (await f.op()).revision, start), status(409));
  assert.equal(starts, 1);
  assert.equal((await f.manager.read(f.owner.credential)).removed[0]!.id, first.entryId);
});

test('durable descriptors have no browse expiry and different source bindings are never silently merged or rebound', async () => {
  const f = await fixture(); const first = await f.add(); f.advance(24 * 60 * 60_000);
  const restored = new PreparationManager(f.store, f.now);
  assert.deepEqual(await restored.selection(f.owner.credential, first.entryId), selected());
  const otherSource = { ...selected(), sourceBindingId: randomUUID() } as SavedSelection;
  const second = await restored.add(f.owner.credential, await f.op(), otherSource);
  assert.equal(second.view.upcoming.length, 2); assert.notEqual(second.entryId, first.entryId);
  const raw = await f.store.load(f.owner.view.ownerId); assert.equal(raw!.entries[0]!.selection.source, 'music-assistant');
  assert.deepEqual(raw!.entries[0]!.selection, selected());
});

test('private owner events disclose nothing to another owner and disconnected listeners cannot break saves', async () => {
  const f = await fixture(); const other = await createPlaylist(f.manager); const ownerEvents: unknown[] = []; const otherEvents: unknown[] = [];
  const off = await f.manager.subscribe(f.owner.credential, view => ownerEvents.push(view));
  const offOther = await f.manager.subscribe(other.credential, view => otherEvents.push(view));
  const offBroken = await f.manager.subscribe(f.owner.credential, () => { throw new Error('Disconnected'); });
  await f.manager.read(f.owner.credential); assert.equal(ownerEvents.length, 0);
  const added = await f.add(); assert.equal(ownerEvents.length, 1); assert.equal(otherEvents.length, 0);
  assert.deepEqual(ownerEvents[0], added.view);
  await assert.rejects(f.manager.move(f.owner.credential, await f.op(), randomUUID(), null), status(404));
  assert.equal(ownerEvents.length, 1); off(); offOther(); offBroken();
});

test('read access requires the private owner secret, never a nickname or owner ID', async () => {
  const f = await fixture(); await f.add();
  for (const credential of ['Alex', f.owner.view.ownerId, '../state', `${f.owner.view.ownerId}.${'z'.repeat(43)}`, `${randomUUID()}.${'z'.repeat(43)}`, '', null as unknown as string]) {
    await assert.rejects(f.manager.read(credential), status(401));
  }
});

test('list fanout shares immutable owner projections and refreshes availability and revocation without a revision change', async () => {
  let available = true; let allowed = true;
  const manager = new PreparationManager(new MemoryStore(), Date.now, () => available);
  const owner = await createPlaylist(manager); const other = await createPlaylist(manager);
  const one: (PreparationView | null)[] = []; const two: typeof one = []; const foreign: typeof one = [];
  const off = await manager.subscribe(owner.credential, view => { one.push(view); if (view) view.upcoming.length = 0; });
  const offTwo = await manager.subscribe(owner.credential, view => two.push(view));
  const offOther = await manager.subscribe(other.credential, view => foreign.push(view));
  try {
    await manager.add(owner.credential, { id: randomUUID(), revision: 0, issuedAt: Date.now() }, selected());
    assert.strictEqual(one[0], two[0]); assert.ok(Object.isFrozen(two[0]));
    assert.equal(two[0]!.upcoming.length, 1); assert.equal(foreign.length, 0);
    assert.deepEqual(JSON.parse(encodePreparationView(two[0]!)), two[0]);
    available = false; await manager.notifyIdentity(owner.view.ownerId);
    assert.equal(two[1]!.revision, two[0]!.revision); assert.equal(two[1]!.upcoming[0]!.sourceAvailable, false);
    assert.notEqual(encodePreparationView(two[1]!), encodePreparationView(two[0]!));
    manager.setCredentialPolicy(() => allowed); allowed = false;
    await manager.notifyIdentity(owner.view.ownerId); assert.equal(one.at(-1), null); assert.equal(two.at(-1), null);
  } finally { off(); offTwo(); offOther(); }
});

test('participant binding keeps existing authorization and saves only hashed credentials', async () => {
  const f = await fixture(); const first = await f.add();
  const credential = `${first.view.ownerId}.${'x'.repeat(43)}`;
  await f.manager.bindParticipant(first.view.ownerId, credential);
  assert.deepEqual(await f.manager.read(credential), first.view);
  assert.deepEqual(await f.manager.read(f.owner.credential), first.view);
  const raw = JSON.stringify(await f.store.load(first.view.ownerId));
  assert.ok(!raw.includes(credential)); assert.ok(!raw.includes(f.owner.credential)); assert.ok(!raw.includes('recoveryHash'));
});

test('failed writes retain saved data; ambiguous committed writes reconcile by operation ID without duplicate adds', async () => {
  const store = new MemoryStore(); const f = await fixture(store); const first = await f.add(); const operation = await f.op();
  store.fail = 'before'; await assert.rejects(f.manager.add(f.owner.credential, operation, selected(2)), status(503));
  assert.deepEqual(await f.manager.read(f.owner.credential), first.view);
  store.fail = 'after'; await assert.rejects(f.manager.add(f.owner.credential, operation, selected(2)), status(503));
  const committed = await f.manager.read(f.owner.credential); assert.equal(committed.upcoming.length, 2);
  store.fail = null; const retry = await f.manager.add(f.owner.credential, operation, selected(2));
  assert.equal(retry.replayed, true); assert.deepEqual(retry.view, committed);
});

test('capacity errors preserve all entries/history, while undo can restore an existing retained entry without allocating another', async () => {
  const store = new MemoryStore(); const f = await fixture(store);
  for (let i = 0; i < preparationLimits.upcoming; i++) await f.add(i);
  const before = await f.manager.read(f.owner.credential); await assert.rejects(f.add(999), status(409));
  assert.deepEqual(await f.manager.read(f.owner.credential), before);
  const removed = await f.manager.remove(f.owner.credential, await f.op(), before.upcoming[0]!.id);
  const state = (await store.load(before.ownerId))!;
  for (let i = state.entries.length; i < preparationLimits.entries; i++) state.entries.push({ id: randomUUID(), selection: selected(1000 + i), state: 'removed', addedAt: f.now(), removedAt: f.now(), playbackIds: [] });
  await store.save(state); await assert.rejects(f.add(999), status(409));
  const restored = await f.manager.restore(f.owner.credential, await f.op(), removed.entryId);
  assert.equal(restored.view.upcoming.length, preparationLimits.upcoming); assert.equal((await store.load(before.ownerId))!.entries.length, preparationLimits.entries);
});

test('old edits expire instead of being replayed after their deduplication window and recent receipts are never silently evicted', async () => {
  const store = new MemoryStore(); const f = await fixture(store); const first = await f.add(); const state = (await store.load(first.view.ownerId))!;
  const old = await f.op();
  state.revision = preparationLimits.receipts;
  state.receipts = Array.from({ length: preparationLimits.receipts }, (_, i) => ({ id: randomUUID(), intent: '0'.repeat(64), issuedAt: f.now(), revision: i + 1, entryId: first.entryId }));
  await store.save(state); await assert.rejects(f.add(2), status(409));
  f.advance(preparationLimits.operationLifetime + 1);
  await assert.rejects(f.manager.move(f.owner.credential, { ...old, revision: state.revision }, first.entryId, null), status(409));
  const fresh = await f.manager.move(f.owner.credential, await f.op(), first.entryId, null);
  assert.equal(fresh.view.upcoming.length, 1); assert.equal((await store.load(state.ownerId))!.receipts.length, 1);
  const future = { ...await f.op(), issuedAt: f.now() + preparationLimits.futureClockTolerance + 1 };
  await assert.rejects(f.manager.move(f.owner.credential, future, first.entryId, null), status(409));
});

test('corrupt/mismatched/oversized preparation files fail closed and never overwrite another owner or unrelated app state', async () => {
  const dir = await mkdtemp('/tmp/opencode/doom-room-preparation-corrupt-'); const store = new PreparationFileStore(dir); const f = await fixture(store); await f.add();
  const other = await createPlaylist(f.manager); const filename = join(dir, 'preparations', `${f.owner.view.ownerId}.json`);
  const initial = await readFile(filename, 'utf8');
  await writeFile(join(dir, 'state.json'), 'Unrelated existing room data');
  for (const bad of ['broken json', JSON.stringify({ ...JSON.parse(initial), schema: 3 }), JSON.stringify({ ...JSON.parse(initial), ownerId: randomUUID() })]) {
    await writeFile(filename, bad); await assert.rejects(f.manager.read(f.owner.credential), status(503)); assert.equal(await readFile(filename, 'utf8'), bad);
    assert.equal((await f.manager.read(other.credential)).ownerId, other.view.ownerId);
  }
  const file = await open(filename, 'w'); await file.truncate(32 * 1024 * 1024 + 1); await file.close();
  await assert.rejects(f.manager.read(f.owner.credential), status(503)); assert.equal((await stat(filename)).size, 32 * 1024 * 1024 + 1);
  assert.equal(await readFile(join(dir, 'state.json'), 'utf8'), 'Unrelated existing room data');
  await assert.rejects(store.load('../state'), status(400));
});

test('validated owner snapshots can be restored from backup and reject invalid order without replacing saved data', async () => {
  const dir = await mkdtemp('/tmp/opencode/doom-room-preparation-backup-'); const store = new PreparationFileStore(dir); const f = await fixture(store); const first = await f.add();
  const state = (await store.load(first.view.ownerId))!;
  await assert.rejects(store.save({ ...state, order: [state.order[0]!, state.order[0]!] }), status(503));
  assert.deepEqual(await store.load(state.ownerId), state);
  const restoreDir = await mkdtemp('/tmp/opencode/doom-room-preparation-restored-'); await mkdir(join(restoreDir, 'preparations'), { mode: 0o700 });
  const restoredStore = new PreparationFileStore(restoreDir); await restoredStore.save(state);
  assert.deepEqual(await new PreparationManager(restoredStore).read(f.owner.credential), first.view);
});

test('a schema-valid state exceeding the readable byte bound cannot replace a saved private list', async () => {
  const dir = await mkdtemp('/tmp/opencode/doom-room-preparation-large-'); const store = new PreparationFileStore(dir);
  const f = await fixture(store); const first = await f.add(); const initial = (await store.load(first.view.ownerId))!;
  const large = structuredClone(initial); large.entries = []; large.order = [];
  // UTF-8 bytes and JSON escaping exceed character-based schema bounds. No invalid
  // object is needed to trigger the old save-success/read-failure mismatch.
  const text = '\u0001'.repeat(1000);
  for (let i = 0; i < 1000; i++) {
    const selection = selected(i); assert.equal(selection.source, 'music-assistant');
    if (selection.source !== 'music-assistant') throw new Error();
    selection.recording.itemId = '\u0001'.repeat(2048);
    selection.metadata = { ...selection.metadata, title: text, artist: text, album: text };
    large.entries.push({ id: randomUUID(), selection, state: 'removed', addedAt: f.now(), removedAt: f.now(), playbackIds: [] });
  }
  // Each record has >30KB; add legitimate retained history to cross 32MiB.
  for (const entry of large.entries) entry.playbackIds = Array.from({ length: 100 }, () => randomUUID());
  assert.ok(preparationStateSchema.safeParse(large).success);
  assert.ok(Buffer.byteLength(JSON.stringify(large)) > 32 * 1024 * 1024);
  await assert.rejects(store.save(large), status(503));
  assert.deepEqual(await store.load(initial.ownerId), initial);
});

test('invalid descriptor metadata/proxy URLs and mutated operation bodies fail before any saved entry changes', async () => {
  const f = await fixture(); const raw = selected();
  for (const invalid of [{ ...raw, metadata: { ...raw.metadata, artworkId: 'https://untrusted.invalid/image.png' } },
    { ...raw, metadata: { ...raw.metadata, version: 'Different recording' } }, { ...raw, arbitrarySecret: 'not allowed' }]) {
    await assert.rejects(f.manager.add(f.owner.credential, await f.op(), invalid as SavedSelection), status(400));
  }
  assert.deepEqual((await f.manager.read(f.owner.credential)).upcoming, []);
});

test('preparation edits and save failures do not touch a running engine, its turn/reveal, or playback controls', async t => {
  const dir = await mkdtemp('/tmp/opencode/doom-room-preparation-isolation-'); const adapter = new FakePlayback(3600); t.after(() => adapter.close());
  let controls = 0; const control = adapter.control.bind(adapter); adapter.control = async action => { controls++; await control(action); };
  const engine = new Engine(new FileStore(dir), adapter, 'http://localhost:3000'); await engine.init();
  const people = listeners(engine);
  const member = await people.join('Alex');
  await engine.play(member, engine.view({ kind: 'host' }).turnId!, null, 'demo:aurora');
  let current = engine.view({ kind: 'participant', credential: member }); await engine.reveal(member, current.turnId!, current.ownPlayback!.id);
  current = engine.view({ kind: 'participant', credential: member }); const controlCount = controls; let engineEvents = 0; engine.on('change', () => engineEvents++);
  const store = new MemoryStore(); const f = await fixture(store); const first = await f.add(); const second = await f.add(2);
  await f.manager.move(f.owner.credential, await f.op(), second.entryId, first.entryId);
  store.fail = 'before'; await assert.rejects(f.manager.remove(f.owner.credential, await f.op(), first.entryId), status(503));
  const after = engine.view({ kind: 'participant', credential: member });
  assert.equal(after.turnId, current.turnId); assert.deepEqual(after.ownPlayback, current.ownPlayback); assert.equal(controls, controlCount); assert.equal(engineEvents, 0);
  for (const role of [engine.view({ kind: 'host' }), after]) assert.ok(!JSON.stringify(role).includes('Private title'));
});

test('captured additions retry by receipt even after their original catalogue reference is gone', async () => {
  const f = await fixture(); const operation = await f.op(); let captures = 0;
  const first = await f.manager.addCaptured(f.owner.credential, operation, 'sealed-reference', async () => { captures++; return selected(); });
  const retry = await f.manager.addCaptured(f.owner.credential, operation, 'sealed-reference', async () => { throw new Error('Reference expired'); });
  assert.equal(retry.replayed, true); assert.equal(retry.entryId, first.entryId); assert.equal(captures, 1);
  await assert.rejects(f.manager.addCaptured(f.owner.credential, operation, 'different-reference', async () => selected()), status(409));
});

test('private uploads share the same persistent ordering and history without disclosing or accepting file paths', async () => {
  const f = await fixture(); const first = await f.add(); const assetId = randomUUID();
  const upload: SavedSelection = { source: 'upload', assetId, artworkAssetId: randomUUID(), metadata: { ...selected().metadata, provider: 'Uploaded file' } };
  const added = await f.manager.add(f.owner.credential, await f.op(), upload);
  assert.equal((await f.manager.add(f.owner.credential, await f.op(), upload)).entryId, added.entryId);
  const moved = await f.manager.move(f.owner.credential, await f.op(), added.entryId, first.entryId);
  assert.deepEqual(moved.view.upcoming.map(entry => entry.source), ['upload', 'music-assistant']);
  assert.ok(!JSON.stringify(moved.view).includes(assetId));
  assert.deepEqual(await new PreparationManager(f.store, f.now).selection(f.owner.credential, added.entryId), upload);
  await assert.rejects(f.manager.add(f.owner.credential, await f.op(), { ...upload, path: '/etc/passwd' } as SavedSelection), status(400));
});

test('Play your next pick pins the exact head, serializes double clicks once, and retains confirmed played history', async () => {
  const f = await fixture(); const first = await f.add(); const second = await f.add(2); let starts = 0;
  const work = async (selection: SavedSelection) => { starts++; assert.deepEqual(selection, selected()); return { playbackId: randomUUID(), value: 'confirmed' }; };
  await assert.rejects(f.manager.playHead(f.owner.credential, second.entryId, second.view.revision, work), status(409));
  assert.equal(starts, 0);
  const results = await Promise.allSettled([f.manager.playHead(f.owner.credential, first.entryId, second.view.revision, work), f.manager.playHead(f.owner.credential, first.entryId, second.view.revision, work)]);
  assert.equal(starts, 1); assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  const saved = await f.manager.read(f.owner.credential);
  assert.deepEqual(saved.upcoming.map(entry => entry.id), [second.entryId]); assert.equal(saved.played[0]!.id, first.entryId); assert.equal(saved.reviewEntryId, undefined);
});

test('a failed/uncertain Play your next pick survives restart with an explicit review marker and never consumes or retries audio', async () => {
  const f = await fixture(); const first = await f.add(); let starts = 0;
  await assert.rejects(f.manager.playHead(f.owner.credential, first.entryId, first.view.revision, async () => { starts++; throw new AppError(502, 'Uncertain start'); }), status(502));
  const manager = new PreparationManager(f.store, f.now); const saved = await manager.read(f.owner.credential);
  assert.equal(saved.upcoming[0]!.id, first.entryId); assert.equal(saved.reviewEntryId, first.entryId); assert.equal(starts, 1);
  await assert.rejects(manager.playHead(f.owner.credential, first.entryId, saved.revision, async () => { starts++; return { playbackId: randomUUID(), value: null }; }), status(409));
  await assert.rejects(manager.remove(f.owner.credential, await f.op(), first.entryId), status(409));
  const reviewed = await manager.acknowledgeReview(f.owner.credential, await f.op(), first.entryId);
  assert.equal(reviewed.view.reviewEntryId, undefined); assert.equal(reviewed.view.upcoming.length, 1); assert.equal(starts, 1);
});

test('pre-play durability failures send no audio; post-start bookkeeping failures return success plus uncertainty without replay', async () => {
  for (const failure of ['before', 'after'] as const) {
    const store = new MemoryStore(); const f = await fixture(store); const first = await f.add(); let starts = 0;
    store.fail = failure;
    await assert.rejects(f.manager.playHead(f.owner.credential, first.entryId, first.view.revision, async () => { starts++; return { playbackId: randomUUID(), value: null }; }), status(503));
    assert.equal(starts, 0); assert.equal((await f.manager.read(f.owner.credential)).upcoming.length, 1);
    store.fail = null;
    let view = await f.manager.read(f.owner.credential);
    if (view.reviewEntryId) view = (await f.manager.acknowledgeReview(f.owner.credential, await f.op(), first.entryId)).view;
    const result = await f.manager.playHead(f.owner.credential, first.entryId, view.revision, async () => { starts++; store.fail = failure; return { playbackId: randomUUID(), value: 'audio-confirmed' }; });
    assert.equal(result.value, 'audio-confirmed'); assert.ok(result.warning); assert.equal(starts, 1);
    const saved = await f.manager.read(f.owner.credential);
    assert.equal(saved.upcoming.length, failure === 'before' ? 1 : 0);
    assert.equal(saved.played.length, failure === 'after' ? 1 : 0);
    assert.equal(saved.reviewEntryId, failure === 'before' ? first.entryId : undefined);
  }
});

test('clearing empties upcoming songs and history, deletes uploaded files once, and a retried request is harmless', async () => {
  const f = await fixture(); const first = await f.add(); const second = await f.add(2);
  const assetId = randomUUID();
  const upload: SavedSelection = { source: 'upload', assetId, metadata: { ...selected().metadata, provider: 'Uploaded file' } };
  await f.manager.add(f.owner.credential, await f.op(), upload);
  await f.manager.playHead(f.owner.credential, first.entryId, (await f.manager.read(f.owner.credential)).revision, async () => ({ playbackId: randomUUID(), value: null }));
  await f.manager.remove(f.owner.credential, await f.op(), second.entryId);
  const before = await f.manager.read(f.owner.credential);
  assert.deepEqual([before.upcoming.length, before.played.length, before.removed.length], [1, 1, 1]);
  const removed: string[] = []; const remove = async (_owner: string, asset: string) => { removed.push(asset); };
  // An uploaded song that is playing is never deleted, so nothing is cleared.
  await assert.rejects(f.manager.clear(f.owner.credential, await f.op(), asset => asset === assetId, remove), status(409));
  assert.deepEqual(await f.manager.read(f.owner.credential), before); assert.deepEqual(removed, []);
  const operation = await f.op();
  const cleared = await f.manager.clear(f.owner.credential, operation, () => false, remove);
  assert.deepEqual([cleared.view.upcoming.length, cleared.view.played.length, cleared.view.removed.length], [0, 0, 0]);
  assert.deepEqual(removed, [assetId]);
  const replay = await f.manager.clear(f.owner.credential, operation, () => false, remove);
  assert.equal(replay.replayed, true); assert.deepEqual(removed, [assetId]);
  // A list changed since the confirmation is not cleared blindly.
  await assert.rejects(f.manager.clear(f.owner.credential, { ...operation, id: randomUUID(), revision: before.revision }, () => false, remove), status(409));
  // The deleted file cannot come back, and the list works as new.
  await assert.rejects(f.manager.add(f.owner.credential, await f.op(), upload), status(410));
  assert.equal((await f.add(3)).view.upcoming.length, 1);
});

test('imported songs are appended in order with one save, duplicates keep their place, and a full list stops the batch', async () => {
  const f = await fixture(); const first = await f.add(1);
  let saves = 0; const store = f.store as MemoryStore; const save = store.save.bind(store); store.save = async state => { saves++; return save(state); };
  const result = await f.manager.appendImported(f.owner.credential, [selected(2), selected(1), selected(3)]);
  assert.deepEqual(result, { added: 2, already: 1, full: false }); assert.equal(saves, 1);
  const view = await f.manager.read(f.owner.credential);
  assert.deepEqual(view.upcoming.map(entry => entry.title), ['Private title 1', 'Private title 2', 'Private title 3']);
  assert.equal(view.upcoming[0]!.id, first.entryId);
  // Nothing new: no save and no new revision.
  assert.deepEqual(await f.manager.appendImported(f.owner.credential, [selected(2)]), { added: 0, already: 1, full: false });
  assert.equal(saves, 1); assert.equal((await f.manager.read(f.owner.credential)).revision, view.revision);
  // Appending never disturbs a play in progress at the head of the list.
  await assert.rejects(f.manager.playHead(f.owner.credential, first.entryId, view.revision, async () => {
    assert.equal((await f.manager.appendImported(f.owner.credential, [selected(4)])).added, 1);
    throw new AppError(502, 'Uncertain start');
  }), status(502));
  assert.equal((await f.manager.read(f.owner.credential)).reviewEntryId, first.entryId);
  const many = Array.from({ length: preparationLimits.upcoming }, (_, index) => selected(10 + index));
  const filled = await f.manager.appendImported(f.owner.credential, many);
  assert.equal(filled.full, true); assert.equal((await f.manager.read(f.owner.credential)).upcoming.length, preparationLimits.upcoming);
});

test('replacing swaps a song in the same place; the old song leaves the list instead of going to Removed', async () => {
  const f = await fixture(); const first = await f.add(1); const second = await f.add(2); await f.add(3);
  const operation = await f.op();
  const replaced = await f.manager.replaceCaptured(f.owner.credential, operation, second.entryId, 'reference-4', async () => selected(4));
  const titles = (entries: PreparationView['upcoming']) => entries.map(entry => entry.title.replace('Private title ', ''));
  assert.deepEqual(titles(replaced.view.upcoming), ['1', '4', '3']);
  assert.deepEqual([replaced.view.removed.length, replaced.view.played.length], [0, 0]); assert.notEqual(replaced.entryId, second.entryId);
  // A lost acknowledgement replays without capturing again.
  const replay = await f.manager.replaceCaptured(f.owner.credential, operation, second.entryId, 'reference-4', async () => { throw new Error('Captured twice'); });
  assert.equal(replay.replayed, true); assert.equal(replay.entryId, replaced.entryId);
  // The same song changes nothing; a song already elsewhere in the list is refused; so is a song no longer in the list.
  const same = await f.manager.replaceCaptured(f.owner.credential, await f.op(), replaced.entryId, 'reference-4b', async () => selected(4));
  assert.equal(same.entryId, replaced.entryId); assert.deepEqual(titles(same.view.upcoming), ['1', '4', '3']);
  await assert.rejects(f.manager.replaceCaptured(f.owner.credential, await f.op(), first.entryId, 'reference-3', async () => selected(3)),
    (error: unknown) => error instanceof AppError && error.status === 409 && /already in your playlist/.test(error.message));
  await assert.rejects(f.manager.replaceCaptured(f.owner.credential, await f.op(), second.entryId, 'reference-5', async () => selected(5)), status(404));
  // A song played before keeps its history: it returns to Previously played.
  const view = await f.manager.read(f.owner.credential);
  await f.manager.playHead(f.owner.credential, first.entryId, view.revision, async () => ({ playbackId: randomUUID(), value: null }));
  const restored = await f.manager.restore(f.owner.credential, await f.op(), first.entryId);
  assert.deepEqual(titles(restored.view.upcoming), ['4', '3', '1']);
  const again = await f.manager.replaceCaptured(f.owner.credential, await f.op(), first.entryId, 'reference-7', async () => selected(7));
  assert.deepEqual(titles(again.view.upcoming), ['4', '3', '7']); assert.deepEqual(titles(again.view.played), ['1']); assert.equal(again.view.removed.length, 0);
  // Uploaded originals remain referenced in Removed rather than leaving orphaned bytes.
  const upload = await f.manager.add(f.owner.credential, await f.op(), { source: 'upload', assetId: randomUUID(), metadata: { ...selected().metadata, provider: 'Uploaded file' } });
  const uploadReplaced = await f.manager.replaceCaptured(f.owner.credential, await f.op(), upload.entryId, 'reference-8', async () => selected(8));
  assert.equal(uploadReplaced.view.removed[0]!.id, upload.entryId);
  // Not while a play attempt waits for review.
  const head = (await f.manager.read(f.owner.credential)).upcoming[0]!;
  await assert.rejects(f.manager.playHead(f.owner.credential, head.id, (await f.manager.read(f.owner.credential)).revision, async () => { throw new AppError(502, 'Uncertain start'); }), status(502));
  await assert.rejects(f.manager.replaceCaptured(f.owner.credential, await f.op(), head.id, 'reference-9', async () => selected(9)), status(409));
});

const uploaded = (number: number): SavedSelection => ({ source: 'upload', assetId: randomUUID(), sha256: String(number).padStart(64, '0'),
  metadata: { ...selected(number).metadata, provider: 'Uploaded file' } });

test('uploaded replacements preserve position, original descriptors/history and reference-safe draft cleanup', async () => {
  const f = await fixture(); const first = await f.add(1); const original = uploaded(2);
  const old = await f.manager.add(f.owner.credential, await f.op(), original); const last = await f.add(3);
  const next = uploaded(4); const operation = await f.op();
  const replaced = await f.manager.replaceCaptured(f.owner.credential, operation, old.entryId, 'new-upload', async () => next);
  assert.deepEqual(replaced.view.upcoming.map(entry => entry.id), [first.entryId, replaced.entryId, last.entryId]);
  assert.deepEqual(replaced.view.removed.map(entry => entry.id), [old.entryId]);
  assert.deepEqual(await f.manager.selection(f.owner.credential, old.entryId), original);
  assert.deepEqual(await f.manager.selection(f.owner.credential, replaced.entryId), next);
  assert.equal((await f.manager.replaceCaptured(f.owner.credential, operation, old.entryId, 'new-upload', async () => { throw Error('Expired draft'); })).replayed, true);
  const removed: string[] = []; const discard = async (_owner: string, asset: string) => { removed.push(asset); };
  for (const selection of [original, next]) {
    assert.equal(selection.source, 'upload'); if (selection.source !== 'upload') throw Error();
    assert.equal(await f.manager.discardUpload(f.owner.credential, selection.assetId, discard), false);
  }
  assert.deepEqual(removed, []);
  // A restored, played original returns to history; its old playback identity is never reassigned.
  await f.manager.move(f.owner.credential, await f.op(), replaced.entryId, first.entryId);
  const playbackId = randomUUID();
  await f.manager.playHead(f.owner.credential, replaced.entryId, (await f.op()).revision, async () => ({ playbackId, value: null }));
  await f.manager.restore(f.owner.credential, await f.op(), replaced.entryId, first.entryId);
  const again = await f.manager.replaceCaptured(f.owner.credential, await f.op(), replaced.entryId, 'third-upload', async () => uploaded(5));
  assert.equal(again.view.played[0]!.id, replaced.entryId); assert.equal(again.view.played[0]!.playCount, 1);
  const saved = (await f.store.load(again.view.ownerId))!;
  assert.deepEqual(saved.entries.find(entry => entry.id === replaced.entryId)!.playbackIds, [playbackId]);
  assert.deepEqual(saved.entries.find(entry => entry.id === again.entryId)!.playbackIds, []);
});

test('uploaded replacement capture errors, revision conflicts and failed saves keep the original; lost acknowledgements replay once', async () => {
  const store = new MemoryStore(); const f = await fixture(store); const old = await f.manager.add(f.owner.credential, await f.op(), uploaded(1));
  const next = uploaded(2); const operation = await f.op();
  await assert.rejects(f.manager.replaceCaptured(f.owner.credential, operation, old.entryId, 'new-upload', async () => { throw new AppError(422, 'Invalid file'); }), status(422));
  assert.deepEqual(await f.manager.read(f.owner.credential), old.view);
  store.fail = 'before';
  await assert.rejects(f.manager.replaceCaptured(f.owner.credential, operation, old.entryId, 'new-upload', async () => next), status(503));
  assert.deepEqual(await f.manager.read(f.owner.credential), old.view);
  store.fail = 'after';
  await assert.rejects(f.manager.replaceCaptured(f.owner.credential, operation, old.entryId, 'new-upload', async () => next), status(503));
  store.fail = null;
  const retry = await f.manager.replaceCaptured(f.owner.credential, operation, old.entryId, 'new-upload', async () => { throw Error('Must not recapture'); });
  assert.equal(retry.replayed, true); assert.equal(retry.view.upcoming.length, 1); assert.equal(retry.view.removed.length, 1);
  await assert.rejects(f.manager.replaceCaptured(f.owner.credential, operation, old.entryId, 'different-upload', async () => next), status(409));
  const other = await createPlaylist(f.manager);
  await assert.rejects(f.manager.replaceCaptured(other.credential, { ...await f.op(), revision: 0 }, retry.entryId, 'new-upload', async () => uploaded(3)), status(404));
  let release!: (selection: SavedSelection) => void; let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const pending = f.manager.replaceCaptured(f.owner.credential, await f.op(), retry.entryId, 'slow-upload', () => { entered(); return new Promise(resolve => { release = resolve; }); });
  await started;
  await assert.rejects(f.manager.discardUpload(f.owner.credential, randomUUID(), async () => {}), status(409));
  await f.manager.move(f.owner.credential, await f.op(), retry.entryId, null);
  // The song is still in the playlist after the unrelated edit, so the slow replacement still applies.
  release(uploaded(4)); const replaced = await pending;
  assert.deepEqual(replaced.view.upcoming.map(item => item.id), [replaced.entryId]); assert.notEqual(replaced.entryId, retry.entryId);
  const lateStarted = new Promise<void>(resolve => { entered = resolve; });
  const removing = f.manager.replaceCaptured(f.owner.credential, await f.op(), replaced.entryId, 'late-upload', () => { entered(); return new Promise(resolve => { release = resolve; }); });
  await lateStarted;
  const removed = await f.manager.remove(f.owner.credential, await f.op(), replaced.entryId);
  // Removed meanwhile: nothing is left to replace, and the removal stands.
  release(uploaded(5)); await assert.rejects(removing, status(409));
  assert.deepEqual(await f.manager.read(f.owner.credential), removed.view);
});

test('uploaded replacement duplicate, capacity and deletion guards never drop the original', async () => {
  const store = new MemoryStore(); const f = await fixture(store); const original = uploaded(1);
  const old = await f.manager.add(f.owner.credential, await f.op(), original); const sameBytes = { ...original, assetId: randomUUID() } as SavedSelection;
  const same = await f.manager.replaceCaptured(f.owner.credential, await f.op(), old.entryId, 'same-bytes', async () => sameBytes);
  assert.equal(same.entryId, old.entryId); assert.equal(same.view.removed.length, 0);
  let discarded = false;
  if (sameBytes.source !== 'upload') throw Error();
  assert.equal(await f.manager.discardUpload(f.owner.credential, sameBytes.assetId, async () => { discarded = true; }), true); assert.equal(discarded, true);
  const other = uploaded(2); await f.manager.add(f.owner.credential, await f.op(), other);
  await assert.rejects(f.manager.replaceCaptured(f.owner.credential, await f.op(), old.entryId, 'duplicate', async () => other), status(409));
  const deleted = uploaded(3); if (deleted.source !== 'upload') throw Error();
  const state = (await store.load(old.view.ownerId))!; state.deletedUploads = [deleted.assetId]; await store.save(state);
  await assert.rejects(f.manager.replaceCaptured(f.owner.credential, await f.op(), old.entryId, 'deleted', async () => deleted), status(410));
  for (let i = state.entries.length; i < preparationLimits.entries; i++) state.entries.push({ id: randomUUID(), selection: selected(1000 + i), state: 'removed', addedAt: f.now(), removedAt: f.now(), playbackIds: [] });
  await store.save(state); const before = await f.manager.read(f.owner.credential);
  await assert.rejects(f.manager.replaceCaptured(f.owner.credential, await f.op(), old.entryId, 'full', async () => uploaded(4)), status(409));
  assert.deepEqual(await f.manager.read(f.owner.credential), before);
});

test('a change sent after unrelated saves still applies, and a played song is not removed or reordered by an older edit', async () => {
  const f = await fixture(); const first = await f.add(); const second = await f.add(2);
  const fromOldView = { remove: await f.op(), move: await f.op() };
  await f.manager.playHead(f.owner.credential, first.entryId, 0, async () => ({ playbackId: randomUUID(), value: undefined }));
  // The song was played meanwhile: removing or moving it changes nothing, and it stays in Previously played.
  const removed = await f.manager.remove(f.owner.credential, fromOldView.remove, first.entryId);
  assert.equal(removed.view.played[0]!.id, first.entryId); assert.equal(removed.view.removed.length, 0);
  const moved = await f.manager.move(f.owner.credential, fromOldView.move, first.entryId, null);
  assert.deepEqual(moved.view.upcoming.map(entry => entry.id), [second.entryId]);
  // A lost acknowledgement of either replays instead of applying again.
  assert.equal((await f.manager.remove(f.owner.credential, fromOldView.remove, first.entryId)).replayed, true);
});

test('a resent change whose receipt was saved before revision-free validation still replays', async () => {
  const store = new MemoryStore(); const f = await fixture(store); const first = await f.add();
  const operation = await f.op(); const removed = await f.manager.remove(f.owner.credential, operation, first.entryId);
  // Rewrite the receipt as 2.1.7 hashed it: with the revision the page saw.
  const state = store.states.get(f.owner.view.ownerId)!; const receipt = state.receipts.find(item => item.id === operation.id)!;
  const { createHash } = await import('node:crypto'); const hash = (value: string) => createHash('sha256').update(value).digest('hex');
  receipt.intent = hash(JSON.stringify(['remove', operation.revision, operation.issuedAt, { entryId: first.entryId }]));
  const replay = await f.manager.remove(f.owner.credential, operation, first.entryId);
  assert.equal(replay.replayed, true); assert.deepEqual(replay.view, removed.view);
  // The same operation id for another change is still refused.
  await assert.rejects(f.manager.restore(f.owner.credential, operation, first.entryId), status(409));
});
