import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MusicAssistantClient } from '../src/music-assistant.js';

const mapping = (provider: string) => ({ provider_domain: provider, provider_instance: `${provider}--account`, item_id: `${provider}-track`, available: true });
const track = (provider: string) => ({ provider, item_id: `${provider}-track`, uri: `${provider}://track/${provider}-track`,
  name: 'Selected song', version: '', artists: [{ name: 'Selected artist' }], album: { name: 'Selected release' }, duration: 180,
  media_type: 'track', external_ids: [['isrc', 'USABC2612345']], provider_mappings: [mapping(provider)] });

test('quality ranks only available, exact sources and keeps explicit choices and verified fallback', async t => {
  const song = (provider: string, audio_format: unknown, available = true) =>
    ({ ...track(provider), provider_mappings: [{ ...mapping(provider), available, audio_format }] });
  const songs = [
    song('a', { content_type: 'unknown', bit_depth: 64 }), song('b', { content_type: 'mp3', bit_rate: 128 }),
    song('c', { content_type: 'flac', bit_depth: 16, sample_rate: 44100 }),
    song('d', { content_type: 'flac', bit_depth: 24, sample_rate: 48000 }),
    song('e', { content_type: 'flac', codec_type: 'aac', bit_rate: 320, bit_depth: 32 }),
    song('f', { content_type: 'flac', codec_type: '?', bit_depth: 24, sample_rate: 96000 }),
    song('g', { content_type: 'flac', bit_depth: 32, sample_rate: 192000 }, false),
    { ...song('h', { content_type: 'flac', bit_depth: 32 }), version: 'Live' },
  ];
  const reads: string[] = []; let changed = false;
  const client = new MusicAssistantClient('http://localhost:8095', 'SECRET', 8000, { async read(_path, command, args = {}) {
    if (command === 'music/search') return { tracks: songs };
    const item = songs.find(item => item.uri === (args as { uri: string }).uri)!;
    reads.push(item.provider);
    if (changed && item.provider === 'e') return { ...item, is_playable: false };
    if (changed && item.provider === 'b') return { ...item, external_ids: [['isrc', 'USABC2612346']] };
    return item;
  } }); t.after(() => client.close());
  const results = await client.search('selected'); assert.equal(results.length, 2);
  const group = results[0]!;
  assert.equal(client.listedRecording(group).recording.provider, 'f');
  const saved = client.listedRecording(group, false);
  assert.equal(saved.recording.provider, 'e');
  assert.deepEqual(reads, []);
  assert.equal((await client.resolveRecording(saved.recording)).provider, 'f');
  assert.equal((await client.resolveTrack(group.id, false)).provider, 'e');
  assert.equal((await client.resolveTrack(group.sources!.find(x => x.provider === 'c')!.id, false)).provider, 'c');
  assert.deepEqual(reads, ['f', 'e', 'c']);
  changed = true;
  assert.equal((await client.resolveRecording(saved.recording, false)).provider, 'f');
  assert.deepEqual(reads.slice(3), ['e', 'b', 'f'], 'Skip the unavailable source and the different recording before falling back to lossless.');
});

test('old saved choices use current canonical formats without a second lookup, retaining order when unknown', async t => {
  const library = { ...track('spotify'), provider: 'library', item_id: '42', uri: 'library://track/42',
    provider_mappings: [mapping('spotify'), mapping('tidal')] };
  let reads = 0; let formats = false;
  const client = new MusicAssistantClient('http://localhost:8095', 'SECRET', 8000, { async read(_path, command) {
    if (command === 'music/search') return { tracks: [library] };
    reads++;
    return { ...library, provider_mappings: library.provider_mappings.map(m => ({ ...m, audio_format: formats
      ? { content_type: m.provider_domain === 'spotify' ? 'ogg' : 'flac' } : { content_type: 123, bit_depth: 'invalid' } })) };
  } }); t.after(() => client.close());
  const saved = client.listedRecording((await client.search('selected'))[0]!).recording;
  assert.equal(saved.quality, undefined);
  assert.equal((await client.resolveRecording(saved)).provider, 'spotify--account');
  formats = true;
  assert.equal((await client.resolveRecording(saved)).provider, 'tidal--account');
  assert.equal((await client.resolveRecording(saved, false)).provider, 'spotify--account');
  assert.equal(reads, 3);
});

test('canonical MA library responses save and resolve while preserving recording identity across fresh clients', async () => {
  const library = { ...track('spotify'), provider: 'library', item_id: '42', uri: 'library://track/42', provider_mappings: [mapping('spotify'), mapping('tidal')] };
  let changed = false;
  const transport = { async read(_path: unknown, command?: string) {
    return command === 'music/search' ? { tracks: [library] } : changed ? { ...library, version: 'Live' } : library;
  } };
  const client = new MusicAssistantClient('http://localhost:8095', 'SECRET', 8000, transport);
  const result = (await client.search('selected'))[0]!;
  assert.equal(result.available, true);
  const saved = await client.captureTrack(result.id); assert.equal(saved.recording.identity?.provider, 'library');
  assert.equal(saved.recording.equivalents?.length, 1); client.close();
  const restored = new MusicAssistantClient('http://localhost:8095', 'SECRET', 8000, transport);
  const resolved = await restored.resolveRecording(saved.recording);
  assert.equal(resolved.track.title, 'Selected song');
  assert.ok(resolved.allowedSources?.some(source => source.provider === 'tidal--account' && source.itemId === 'tidal-track'));
  changed = true; await assert.rejects(restored.resolveRecording(saved.recording), /No alternative recording was substituted/);
  restored.close();
});

test('automatic resolution uses a verified available equivalent and never resolves a merely same-title different edition', async () => {
  const calls: string[] = []; const spotify = track('spotify'); const tidal = { ...track('tidal'), duration: 181 };
  const client = new MusicAssistantClient('http://localhost:8095', 'SECRET', 8000, { async read(_path, command, args = {}) {
    calls.push(command!);
    if (command === 'music/search') return { tracks: [spotify, tidal, { ...tidal, version: 'Live' }] };
    return (args as { uri: string }).uri.startsWith('spotify:') ? { ...spotify, is_playable: false } : tidal;
  } });
  const results = await client.search('selected'); assert.equal(results.length, 2);
  const saved = await client.captureTrack(results[0]!.id);
  const resolved = await client.resolveRecording(saved.recording);
  assert.equal(resolved.provider, 'tidal'); assert.equal(resolved.track.title, 'Selected song');
  assert.ok(calls.every(command => command.startsWith('music/'))); client.close();
});

test('ID-less canonical mappings remain valid across save/restart and retain newly discovered equivalents', async () => {
  const source = { ...track('spotify'), external_ids: [] };
  const library = { ...source, provider: 'library', item_id: '42', uri: 'library://track/42', provider_mappings: [mapping('spotify'), mapping('tidal')] };
  let spotifyGone = false;
  const transport = { async read(_path: unknown, command?: string, args: Record<string, unknown> = {}) {
    if (command === 'music/search') return { tracks: [source] };
    if (spotifyGone && String(args.uri).startsWith('spotify:')) throw Error('Unavailable');
    return library;
  } };
  const client = new MusicAssistantClient('http://localhost:8095', 'SECRET', 8000, transport);
  const saved = await client.captureTrack((await client.search('selected'))[0]!.id); client.close();
  assert.ok(saved.recording.equivalents?.some(ref => ref.provider === 'tidal--account'));
  spotifyGone = true;
  const restored = new MusicAssistantClient('http://localhost:8095', 'SECRET', 8000, transport);
  assert.equal((await restored.resolveRecording(saved.recording)).provider, 'tidal--account');
  restored.close();
});
