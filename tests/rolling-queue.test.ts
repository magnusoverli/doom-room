import { createPlaylist } from './fixtures/listeners.js';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { Engine } from '../src/engine.js';
import { FileStore } from '../src/store.js';
import { IntegrationManager, IntegrationFileStore } from '../src/integrations.js';
import { ManagedPlayback } from '../src/live-playback.js';
import { PreparationFileStore, PreparationManager } from '../src/preparations.js';
import { attachAutoplay } from '../src/autoplay.js';
import { startMusicAssistantFixture } from './fixtures/music-assistant.js';
import { findCatalogueTrack } from './fixtures/find-track.js';

async function fixture(t: TestContext, schema: 65 | 133 = 65) {
  const remote = await startMusicAssistantFixture(0, schema);
  const dir = await mkdtemp('/tmp/opencode/doom-room-rolling-');
  const manager = new IntegrationManager(new IntegrationFileStore(dir)); await manager.init();
  await manager.save(remote.origin, 'fixture-token', 0); await manager.check(manager.view().revision);
  await manager.selectDestination('sonos:room', manager.view().revision);
  const adapter = new ManagedPlayback(manager, 60_000);
  const engine = new Engine(new FileStore(dir), adapter, '', manager); await engine.init(); await adapter.refresh();
  const lists = new PreparationManager(new PreparationFileStore(dir));
  const owners = new Map<string, string>();
  engine.attachUsers(id => ({ id, nickname: id, pinRequired: false }));
  attachAutoplay(engine, lists, { listOwner: id => owners.get(id), ownerAvailable: id => [...owners.values()].includes(id) });
  t.after(async () => {
    engine.beginShutdown(); adapter.beginShutdown(); await engine.drain(); await lists.drain();
    adapter.close(); manager.close(); remote.close(); await rm(dir, { recursive: true, force: true });
  });
  remote.addTracks([{ title: 'Secret B' }, { title: 'New first song' }]);
  async function person() {
    const id = randomUUID(); const owner = await createPlaylist(lists); owners.set(id, owner.view.ownerId);
    await engine.joinUser(id, id);
    const context = engine.catalogueContext(id);
    const tracks = await findCatalogueTrack(manager, context);
    const op = () => ({ id: randomUUID(), issuedAt: Date.now(), revision: owner.view.revision });
    const list = owner.credential;
    return { id, tracks, view: () => engine.view({ kind: 'participant', credential: id }), read: () => lists.read(list),
      add: async (title: string) => (await lists.add(list, op(), await manager.captureSaved(tracks.find(x => x.title === title)!.id, context))).entryId,
      move: (entry: string, before: string) => lists.move(list, op(), entry, before) };
  }
  const a = await person(); const b = await person();
  const host = () => engine.view({ kind: 'host' });
  const start = async () => {
    await engine.play(a.id, host().turnId!, null, a.tracks[0]!.id); await engine.drain();
  };
  const poll = async () => { await (adapter as unknown as { poll(): Promise<void> }).poll(); await engine.drain(); };
  const q = remote.queue;
  const boundary = async () => {
    q.elapsed_time = q.current_item!.media_item.duration; q.elapsed_time_last_updated = Date.now() / 1000;
    await poll(); remote.transition(); await poll();
  };
  const writes = () => remote.calls.filter(c => c.command === 'player_queues/play_media').map(c => c.args.option);
  return { engine, adapter, manager, a, b, q, host, remote, poll, start, boundary, writes };
}

test('rolls across seats and played history without replay, leaking a future entry or exposing the new secret', async t => {
  const f = await fixture(t);
  const saved = await f.b.add('Secret B'); await f.a.add('New first song');
  await f.engine.setAutoplay('next-participant', 0); await f.start();
  const before = f.host();
  assert.deepEqual(f.writes(), ['replace', 'add']);
  assert.equal((await f.b.read()).upcoming[0]?.id, saved);
  for (const view of [before, f.a.view(), f.engine.view({ kind: 'display' })]) assert.doesNotMatch(JSON.stringify(view), /Secret B/);
  await f.engine.reveal(f.a.id, before.turnId!, before.hostPlayback!.id);
  await f.boundary();
  assert.equal(f.host().current?.id, f.b.id); assert.notEqual(f.host().turnId, before.turnId);
  assert.equal(f.b.view().ownPlayback?.track.title, 'Secret B');
  assert.equal(f.host().hostPlayback?.revealed, false);
  assert.equal((await f.b.read()).played[0]?.id, saved);
  assert.deepEqual(f.writes(), ['replace', 'add', 'add']);
  assert.equal(f.q.items, 3);
  await f.engine.controlForHost(f.host().turnId!, f.host().hostPlayback!.id, 'pause');
  await f.engine.controlForHost(f.host().turnId!, f.host().hostPlayback!.id, 'resume');
  await f.boundary(); await f.poll();
  assert.equal(f.a.view().ownPlayback?.track.title, 'New first song');
  assert.equal((await f.a.read()).played[0]?.playCount, 1);
  assert.equal(f.q.next_item, null);
  assert.ok(!f.remote.calls.some(c => c.command === 'player_queues/stop'));
});

for (const buffered of [false, true]) test(`pausing the next listener skips their ${buffered ? 'buffered' : 'editable'} song without consuming it`, async t => {
  const f = await fixture(t);
  const saved = await f.b.add('Secret B'); await f.a.add('New first song');
  await f.engine.setAutoplay('next-participant', 0); await f.start();
  const playing = f.host();
  if (buffered) f.q.index_in_buffer = 1;
  await f.engine.manageTurn(f.b.id, 'pause', playing.turnId!, playing.revision); await f.engine.drain();
  assert.equal(f.host().turnId, playing.turnId); assert.equal(f.host().next?.id, f.a.id);
  assert.match(JSON.stringify(f.q.next_item), buffered ? /Secret B/ : /New first song/);
  await f.boundary();
  assert.equal(f.a.view().ownPlayback?.track.title, 'New first song');
  assert.equal(f.b.view().myTurn, false); assert.equal(f.b.view().me?.turnsPaused, true);
  assert.equal((await f.b.read()).upcoming[0]?.id, saved); assert.equal((await f.b.read()).played.length, 0);
  assert.equal(f.host().hostPlayback?.revealed, false);
  assert.doesNotMatch(JSON.stringify(f.host()), /Secret B/);
  const turn = f.host().turnId!;
  await f.engine.manageTurn(f.b.id, 'resume', turn, f.host().revision); await f.engine.drain();
  assert.equal(f.host().turnId, turn); assert.match(JSON.stringify(f.q.next_item), /Secret B/);
});

test('a committed song follows its original seat through late edits and switching to wait', async t => {
  const f = await fixture(t);
  const first = await f.b.add('Secret B'); const other = await f.b.add('New first song');
  await f.engine.setAutoplay('next-participant', 0); await f.start();
  f.q.index_in_buffer = 1;
  await f.b.move(other, first); await f.engine.drain();
  await f.engine.setAutoplay('off', 1); await f.engine.drain();
  await f.boundary();
  assert.equal(f.b.view().ownPlayback?.track.title, 'Secret B');
  assert.equal((await f.b.read()).upcoming[0]?.id, other);
  assert.equal(f.q.next_item, null);
  f.remote.finish(); await f.poll();
  assert.equal(f.host().current?.id, f.a.id); assert.equal(f.host().hostPlayback, null);
  assert.deepEqual(f.writes(), ['replace', 'add']);
});

test('editable next follows changes, wait removes it, same participant gets a fresh turn', async t => {
  const f = await fixture(t);
  const first = await f.a.add('Secret B'); const other = await f.a.add('New first song');
  await f.start(); const turn = f.host().turnId;
  assert.equal(f.q.next_item, null);
  await f.engine.setAutoplay('same-participant', 0); await f.engine.drain();
  await f.a.move(other, first); await f.engine.drain();
  assert.match(JSON.stringify(f.q.next_item), /New first song/);
  await f.engine.setAutoplay('off', 1); await f.engine.drain();
  assert.equal(f.q.next_item, null); assert.equal(f.q.items, 1);
  await f.engine.setAutoplay('same-participant', 2); await f.engine.drain();
  await f.boundary();
  assert.notEqual(f.host().turnId, turn);
  assert.equal(f.a.view().ownPlayback?.track.title, 'New first song');
  assert.equal((await f.a.read()).upcoming[0]?.id, first);
  await f.engine.stopForHost(f.host().turnId!, f.host().hostPlayback!.id);
  await f.poll(); assert.equal(f.q.state, 'idle'); assert.equal((await f.a.read()).played.length, 1);
});

test('an early external skip to the exact queued item does not consume it or advance the turn', async t => {
  const f = await fixture(t);
  const saved = await f.b.add('Secret B');
  await f.engine.setAutoplay('next-participant', 0); await f.start();
  const before = f.host().turnId;
  f.remote.transition(); await f.poll();
  assert.equal(f.host().turnId, before); assert.equal(f.host().hostPlayback, null);
  assert.equal((await f.b.read()).upcoming[0]?.id, saved);
  assert.equal(f.adapter.ownsPlayback, false);
});

for (const locked of [false, true]) test(`schema 133: a buffered successor follows playlist edits only while replaceable (locked=${locked})`, async t => {
  const f = await fixture(t, 133);
  const first = await f.b.add('Secret B'); const other = await f.b.add('New first song');
  await f.engine.setAutoplay('next-participant', 0); await f.start();
  f.q.index_in_buffer = 1;
  f.q.last_locked_index = locked ? 1 : 0;
  const previous = (f.q.next_item as { queue_item_id: string }).queue_item_id;
  await f.b.move(other, first); await f.engine.drain();
  assert.deepEqual(f.remote.calls.filter(c => c.command === 'player_queues/delete_item').map(c => c.args.item_id_or_index), locked ? [] : [previous]);
  assert.deepEqual(f.writes(), locked ? ['replace', 'add'] : ['replace', 'add', 'add']);
  assert.equal(f.q.items, 2);
  assert.doesNotMatch(JSON.stringify(f.host()), /Secret B|New first song/);
  await f.boundary();
  assert.equal(f.b.view().ownPlayback?.track.title, locked ? 'Secret B' : 'New first song');
  assert.equal((await f.b.read()).upcoming[0]?.id, locked ? other : first);
});

for (const schema of [65, 133] as const) test(`schema ${schema}: a removal racing a lock never appends a third song`, async t => {
  const f = await fixture(t, schema);
  await f.b.add('Secret B'); await f.a.add('New first song');
  await f.engine.setAutoplay('next-participant', 0); await f.start();
  f.remote.bufferBeforeDelete();
  await f.engine.setAutoplay('same-participant', 1); await f.engine.drain();
  assert.ok(f.remote.calls.some(c => c.command === 'player_queues/delete_item'));
  assert.equal(f.q.items, 2);
  await f.boundary();
  assert.equal(f.b.view().ownPlayback?.track.title, 'Secret B');
  assert.equal(f.q.next_item, null);
  assert.deepEqual(f.writes(), ['replace', 'add']);
});

test('an old control at the boundary cannot stop the successor or discard its handoff', async t => {
  const f = await fixture(t);
  await f.b.add('Secret B');
  await f.engine.setAutoplay('next-participant', 0); await f.start();
  const before = f.host();
  f.q.elapsed_time = f.q.current_item!.media_item.duration;
  await f.poll(); f.remote.transition();
  await assert.rejects(f.engine.stopForHost(before.turnId!, before.hostPlayback!.id), /changed/);
  await f.poll();
  assert.equal(f.host().current?.id, f.b.id);
  assert.equal(f.q.state, 'playing');
  assert.equal((await f.b.read()).played.length, 1);
});

test('stopping during a private lookup discards its stale result without a queue write', async t => {
  const f = await fixture(t);
  await f.b.add('Secret B');
  const resolve = f.manager.resolveSaved.bind(f.manager);
  let enter!: () => void; let release!: () => void;
  const entered = new Promise<void>(done => { enter = done; });
  const gate = new Promise<void>(done => { release = done; });
  f.manager.resolveSaved = async (...args) => { enter(); await gate; return resolve(...args); };
  await f.engine.setAutoplay('next-participant', 0);
  const starting = f.start(); await entered;
  try { await f.engine.stopForHost(f.host().turnId!, f.host().hostPlayback!.id); }
  finally { release(); }
  await starting;
  assert.deepEqual(f.writes(), ['replace']);
  assert.equal(f.q.state, 'idle');
  assert.equal((await f.b.read()).upcoming.length, 1);
});
