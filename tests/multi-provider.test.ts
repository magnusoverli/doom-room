import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { MusicAssistantClient } from '../src/music-assistant.js';
import { IntegrationManager, IntegrationFileStore } from '../src/integrations.js';
import { AppError } from '../src/model.js';
import { operation, playbackResolution, remaining } from '../src/operation.js';
import { browseCatalogueItems, groupCatalogueItems, presentCatalogueItems, sameCatalogueItem, sameMetadataPresentation, type IdentityMedia } from '../src/catalogue-grouping.js';
import { metadataOnly } from './fixtures/music-assistant.js';

const mbArtist = '11111111-1111-4111-8111-111111111111';
const mbRelease = '22222222-2222-4222-8222-222222222222';
const mbRecording = '33333333-3333-4333-8333-333333333333';
const other = '44444444-4444-4444-8444-444444444444';
function media(provider: string, kind: string, name: string, external: [string, string][] = []) {
  return { item_id: `${provider}-${kind}-PRIVATE`, provider, name, version: '', uri: `${provider}://${kind}/${provider}-${kind}-PRIVATE`,
    external_ids: external, provider_mappings: [{ item_id: `${provider}-${kind}-PRIVATE`, provider_domain: provider, provider_instance: provider, available: true }] };
}
const artist = (provider: string) => media(provider, 'artist', 'Metallica', [['musicbrainz_artistid', mbArtist]]);
const album = (provider: string, name = 'Black album') => ({ ...media(provider, 'album', name, [['musicbrainz_albumid', mbRelease]]),
  artists: [{ name: 'Metallica' }], year: 1991 });
const track = (provider: string) => ({ ...media(provider, 'track', 'Enter Sandman', [['musicbrainz_recordingid', mbRecording], ['isrc', 'USABC9100001']]),
  artists: [{ name: 'Metallica' }], album: { name: 'Black album', version: '', external_ids: [['musicbrainz_albumid', mbRelease]] as [string, string][] }, duration: 331, track_number: 1, disc_number: 1 });

test('recovery rejects ID collisions, tries a second identifier, and retains the saved recording on conflicts', async t => {
  const original = { ...track('spotify'), metadata: { explicit: true } };
  const alternative = { ...track('tidal'), metadata: { explicit: true } };
  const saved = { provider: original.provider, uri: original.uri, itemId: original.item_id, version: '', identity: original };
  const calls: string[] = []; let answer: unknown;
  const client = new MusicAssistantClient('http://localhost:8095', 'SECRET', 8000, { async read(path, command, args = {}) {
    if (path === '/info') return { schema_version: 133 };
    assert.equal(command, 'music/tracks/get_by_external_id');
    const { external_id } = args as { external_id: string };
    calls.push(external_id); return external_id === mbRecording ? answer : original;
  } });
  t.after(() => client.close());
  for (answer of [null, original, { ...alternative, duration: 335 }, { ...alternative, version: 'Remastered' },
    { ...alternative, album: { name: 'Greatest Hits' } }, { ...alternative, metadata: { explicit: false } },
    { ...alternative, artists: [{ name: 'Tribute Band' }] }, { ...alternative, external_ids: [['musicbrainz_recordingid', other]] },
    { ...alternative, provider_mappings: [] }, { ...alternative, is_playable: false },
    { ...alternative, provider_mappings: original.provider_mappings },
    { ...alternative, provider_mappings: [...original.provider_mappings, { ...alternative.provider_mappings[0], available: false }] }]) {
    await assert.rejects(client.findAlternative(saved), /No new source/);
  }
  answer = { ...alternative, provider: 'library', provider_mappings: [...original.provider_mappings, ...alternative.provider_mappings] };
  assert.equal((await client.findAlternative(saved)).provider, 'tidal');
  assert.deepEqual(calls.slice(-2), ['USABC9100001', mbRecording]);
  await assert.rejects(client.findAlternative({ ...saved, identity: undefined }), /no saved recording identifier/);
});

test('group browsing starts the next provider while the first is still pending, retaining source order', async t => {
  let release!: () => void; let thirdStarted!: () => void;
  const slow = new Promise<void>(resolve => { release = resolve; }); t.after(() => release());
  const third = new Promise<void>(resolve => { thirdStarted = resolve; });
  const providers = ['alpha', 'beta', 'gamma']; let pending = 0; let maximum = 0;
  const client = new MusicAssistantClient('http://localhost:8095', 'SECRET', 8000, { async read(_path, command, args = {}) {
    if (command === 'music/search') return { artists: providers.map(artist) };
    const provider = (args as { provider_instance_id_or_domain: string }).provider_instance_id_or_domain;
    pending++; maximum = Math.max(maximum, pending);
    try {
      if (provider === 'alpha') await slow;
      if (provider === 'gamma') thirdStarted();
      return [{ ...album(provider, `${provider} release`), external_ids: [] }];
    } finally { pending--; }
  } });
  const group = (await client.artists('query')).items[0]!;
  const loading = client.albums(group.id);
  const timeout = setTimeout(() => { release(); }, 1000); t.after(() => clearTimeout(timeout));
  await third;
  assert.equal(pending, 1, 'The first provider remains pending when the third starts.');
  release(); const page = await loading;
  assert.equal(maximum, 2);
  assert.deepEqual(page.items.map(item => item.name), providers.map(provider => `${provider} release`));
});

function fixture() {
  const calls: { command?: string; args: Record<string, unknown> }[] = [];
  let failed = new Set<string>(); let empty = false; let sources = ['spotify', 'tidal'];
  let current = track('tidal');
  let pending = 0; let maxPending = 0;
  const client = new MusicAssistantClient('http://localhost:8095', 'PRIVATE-TOKEN', 8000, { async read(_path, command, args = {}) {
    const data = args as Record<string, unknown>; calls.push({ command, args: data });
    if (command === 'music/search' && (data.media_types as string[])[0] === 'album') return { albums: [] };
    if (command === 'music/search') return (data.media_types as string[])[0] === 'artist'
      ? { artists: sources.map(artist) } : { tracks: sources.map(track) };
    if (command === 'music/item_by_uri') return current;
    const provider = data.provider_instance_id_or_domain as string;
    pending++; maxPending = Math.max(maxPending, pending);
    try {
      await new Promise(resolve => setImmediate(resolve));
      if (failed.has(provider)) throw new Error('PRIVATE upstream failure');
      if (empty) return [];
      if (command === 'music/artists/artist_albums') return [album(provider), { ...album(provider, `${provider} exclusive`), item_id: `${provider}-exclusive-PRIVATE`, uri: `${provider}://album/exclusive-PRIVATE`, external_ids: [] }];
      if (command === 'music/albums/album_tracks') return [track(provider)];
      throw new Error('Unexpected command');
    } finally { pending--; }
  } }, { cacheListings: false }); // These tests count upstream reads per browse.
  return { client, calls, fail(providers: string[]) { failed = new Set(providers); }, empty() { empty = true; },
    sources(providers: string[]) { sources = providers; }, current(item: typeof current) { current = item; }, get maxPending() { return maxPending; } };
}

test('recent listings are shared, an exact artist match loads its albums ahead, and playback reads stay fresh', async () => {
  const calls: string[] = []; const image = { proxy_id: 'a'.repeat(64) };
  const client = new MusicAssistantClient('http://localhost:8095', 'PRIVATE', 8000, { async read(_path, command, args = {}) {
    calls.push(command!); await new Promise(resolve => setImmediate(resolve));
    if (command === 'music/search' && (args as { media_types: string[] }).media_types[0] === 'album') return { albums: [] };
    if (command === 'music/search') return (args as { media_types: string[] }).media_types[0] === 'artist'
      ? { artists: [{ ...artist('spotify'), image }] } : { tracks: [{ ...track('spotify'), image }] };
    if (command === 'music/artists/artist_albums') return [{ ...album('spotify'), image }];
    throw new Error('Unexpected command');
  } });
  const count = (command: string) => calls.filter(call => call === command).length;
  const found = (await client.artists('metallica')).items[0]!;
  assert.equal(count('music/artists/artist_albums'), 1, 'A case-insensitive exact match starts loading its albums before the tap.');
  const albums = await client.albums(found.id);
  assert.equal(albums.items[0]!.name, 'Black album'); assert.equal(count('music/artists/artist_albums'), 1, 'The tap shares the prefetched read.');
  assert.equal((await client.artists('metallica')).items[0]!.id, found.id);
  assert.equal(count('music/search'), 2, 'One artist search and one shared album search.');
  await client.artists('Metal'); await new Promise(resolve => setImmediate(resolve));
  assert.equal(count('music/artists/artist_albums'), 1, 'A partial name match does not prefetch.');
  const searches = count('music/search');
  await playbackResolution(() => client.search('Enter Sandman')); await playbackResolution(() => client.search('Enter Sandman'));
  assert.equal(count('music/search'), searches + 2, 'Playback resolution always reads fresh availability.');
});

test('album search runs alongside the artist listing and adds only verified, distinct releases', async () => {
  const image = { proxy_id: 'a'.repeat(64) };
  const selected = { ...artist('tidal'), image };
  const release = (name: string, credit: object, year: number) => ({
    item_id: name, provider: 'tidal', name, year, album_type: 'album', artists: [credit], image,
  });
  const listed = release('72 Seasons', selected, 2023);
  const searches: unknown[] = [];
  let finish!: (items: unknown[]) => void;
  const listing = new Promise<unknown[]>(resolve => { finish = resolve; });
  const client = new MusicAssistantClient('http://localhost:8095', 'PRIVATE', 8000, { async read(_path, command, args = {}) {
    if (command === 'music/artists/artist_albums') return listing;
    if (command === 'music/albums/album_tracks') return [track('tidal')];
    if ((args as { media_types: string[] }).media_types[0] === 'artist') return { artists: [selected] };
    searches.push(args);
    return { albums: [
      listed, { ...release('Metallica', { name: selected.name, item_id: selected.item_id, provider: 'tidal' }, 1991), version: 'Remastered 2021' },
      release('Master Of Puppets', artist('spotify'), 1986),
      release('Mapped', { name: selected.name, provider_mappings: selected.provider_mappings }, 1985),
      release('Name only', { name: selected.name }, 2000),
      release('Different artist', { name: selected.name, provider: 'tidal', item_id: 'different' }, 2001),
      release('Conflicting ID', { ...selected, external_ids: [['musicbrainz_artistid', other]] }, 2002),
    ] };
  } });
  const id = (await client.artists('metal')).items[0]!.id;
  const pending = client.albums(id);
  assert.deepEqual(searches, [{ search_query: 'Metallica', media_types: ['album'], limit: 30 }]);
  finish([listed]);
  const page = await pending;
  assert.equal(page.notices, undefined);
  assert.deepEqual(page.items.map(item => item.name), ['72 Seasons', 'Metallica', 'Master Of Puppets', 'Mapped']);
  assert.equal((await client.tracks(page.items[1]!.id)).items[0]!.title, 'Enter Sandman');
  assert.deepEqual(await client.albums(id), page);
  assert.equal(searches.length, 1);
});

test('either album lookup can fail independently without losing usable releases', async () => {
  for (const fails of ['search', 'listing']) {
    const selected = { ...artist('tidal'), image: { proxy_id: 'a'.repeat(64) } };
    const release = { ...album('tidal'), artists: [selected], image: selected.image };
    const client = new MusicAssistantClient('http://localhost:8095', 'PRIVATE', 8000, { async read(_path, command, args = {}) {
      if ((args as { media_types?: string[] }).media_types?.[0] === 'artist') return { artists: [selected] };
      const search = command === 'music/search';
      if (search === (fails === 'search')) throw new Error('PRIVATE failure');
      return search ? { albums: [release] } : [release];
    } });
    const page = await client.albums((await client.artists('metal')).items[0]!.id);
    assert.deepEqual(page.items.map(item => item.name), ['Black album']);
    assert.ok(page.notices?.length); assert.ok(!page.notices.join().includes('PRIVATE'));
  }
});

test('cancelling grouped browsing stops both workers before they start more sources', async t => {
  let finish!: (value: unknown) => void;
  const pending = new Promise(resolve => { finish = resolve; }); t.after(() => finish([]));
  const calls: string[] = [];
  const client = new MusicAssistantClient('http://127.0.0.1:1', 'fixture-token', 8000, { async read(_path, command, args = {}) {
    if (command === 'music/search') return { artists: ['alpha', 'beta', 'gamma', 'delta'].map(provider => ({ ...artist(provider), image: { proxy_id: 'a'.repeat(64) } })) };
    calls.push((args as { provider_instance_id_or_domain: string }).provider_instance_id_or_domain);
    return pending;
  } });
  t.after(() => client.close());
  const group = (await client.artists('query')).items[0]!;
  const controller = new AbortController();
  const browsing = operation('browse', () => client.albums(group.id), 2000, controller.signal);
  const rejected = assert.rejects(browsing, (error: AppError) => error.status === 499);
  assert.equal(calls.length, 2); controller.abort(); await rejected;
  finish([]); await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 2);
});

test('strong identities group artists across sources, not names or malformed/unsupported IDs', () => {
  const a = artist('spotify'); const b = artist('tidal');
  assert.equal(sameCatalogueItem('artist', a, b), true);
  assert.equal(sameCatalogueItem('artist', a, { ...b, external_ids: [] }), false);
  assert.equal(sameCatalogueItem('artist', a, { ...b, external_ids: [['musicbrainz_artistid', other]] }), false);
  assert.equal(sameCatalogueItem('artist', { ...a, external_ids: [['musicbrainz_artistid', 'bad']] }, { ...b, external_ids: [['musicbrainz_artistid', 'bad']] }), false);
  assert.equal(sameCatalogueItem('artist', { ...a, external_ids: [['unknown', 'same']] }, { ...b, external_ids: [['unknown', 'same']] }), false);
  assert.equal(sameCatalogueItem('artist', a, { ...b, name: 'Authoritative alias' }), true);
});

test('provider mappings are evidence, but domain-only collisions and conflicting bridge identities cannot over-merge', () => {
  const a = { ...artist('spotify'), external_ids: [] };
  const b = { ...artist('tidal'), external_ids: [], provider_mappings: [...a.provider_mappings, ...artist('tidal').provider_mappings] };
  assert.equal(sameCatalogueItem('artist', a, b), true);
  const local = { ...a, provider: 'local-A', item_id: 'same-path', provider_mappings: [{ item_id: 'same-path', provider_domain: 'filesystem_local', provider_instance: 'local-A', available: true }] };
  assert.equal(sameCatalogueItem('artist', local, { ...local, provider: 'local-B', provider_mappings: [{ ...local.provider_mappings[0]!, provider_instance: 'local-B' }] }), false);
  const first = artist('spotify'); const bridge = { ...b, provider_mappings: first.provider_mappings };
  const different = { ...artist('tidal'), external_ids: [['musicbrainz_artistid', other]] as [string, string][], provider_mappings: first.provider_mappings };
  assert.deepEqual(groupCatalogueItems('artist', [first, bridge, different]).map(group => group.length), [2, 1]);
});

test('album groups preserve release, year, edition, artist and explicit identity; release-group/barcode alone is insufficient', () => {
  const a = album('spotify'); const b = album('tidal');
  assert.equal(sameCatalogueItem('album', a, b), true);
  const alternatives: IdentityMedia[] = [{ ...b, version: 'Deluxe' }, { ...b, year: 2001 }, { ...b, external_ids: [['musicbrainz_albumid', other]] },
    { ...b, artists: [{ name: 'Another artist' }] }, { ...b, external_ids: [['musicbrainz_releasegroupid', mbRelease], ['barcode', '1234567890123']] }];
  for (const modified of alternatives) {
    assert.equal(sameCatalogueItem('album', a, modified), false);
  }
});

test('recording groups require exact edition/context guards even with matching ISRC or MB recording', () => {
  const a = track('spotify'); const b = track('tidal');
  assert.equal(sameCatalogueItem('track', a, b), true);
  assert.equal(sameCatalogueItem('track', a, { ...b, duration: 330 }), true);
  const alternatives: IdentityMedia[] = [{ ...b, version: 'Live' }, { ...b, duration: 325 }, { ...b, track_number: 2 }, { ...b, disc_number: 2 },
    { ...b, album: { ...b.album, version: 'Remastered' } }, { ...b, album: { ...b.album, external_ids: [['musicbrainz_albumid', other]] } },
    { ...b, external_ids: [['musicbrainz_recordingid', other], ['isrc', 'USABC9100001']] }];
  for (const modified of alternatives) {
    assert.equal(sameCatalogueItem('track', a, modified), false);
  }
  assert.equal(sameCatalogueItem('track', { ...a, metadata: { explicit: true } }, { ...b, metadata: { explicit: false } }), false);
});

test('grouped artist and release browse unions all known catalogues including provider-exclusive albums', async () => {
  const f = fixture(); const artists = await f.client.artists('Metallica');
  assert.equal(artists.items.length, 1); const group = artists.items[0]!;
  assert.deepEqual(group.sources!.map(s => s.provider), ['spotify', 'tidal']);
  const albums = await f.client.albums(group.id);
  assert.deepEqual(albums.items.map(a => a.name), ['Black album', 'spotify exclusive', 'tidal exclusive']);
  const release = albums.items[0]!; assert.equal(release.sources!.length, 2);
  const tracks = await f.client.tracks(release.id); assert.equal(tracks.items.length, 1); assert.equal(tracks.items[0]!.sources!.length, 2);
  const tidal = group.sources!.find(s => s.provider === 'tidal')!;
  f.calls.length = 0; const exact = await f.client.albums(tidal.id);
  assert.equal(exact.items.length, 2); assert.equal(f.calls.length, 2); assert.equal(f.calls[0]!.args.provider_instance_id_or_domain, 'tidal');
  assert.deepEqual(f.calls[1]!.args.media_types, ['album']);
  assert.ok(f.calls.every(call => !call.command?.startsWith('player')));
});

test('grouped browse checks all sources with bounded concurrency and reports partial and full failures', async () => {
  const f = fixture(); f.sources(Array.from({ length: 10 }, (_, i) => `provider${i}`));
  const group = (await f.client.artists('Metallica')).items[0]!;
  f.fail(['provider0']); f.empty();
  const page = await f.client.albums(group.id);
  assert.deepEqual(page.items, []); assert.equal(page.notices!.length, 1);
  assert.match(page.notices!.join(' '), /incomplete/);
  assert.equal(f.calls.filter(call => call.command === 'music/artists/artist_albums').length, 10); assert.equal(f.maxPending, 2);
  f.fail(Array.from({ length: 10 }, (_, i) => `provider${i}`));
  await assert.rejects(f.client.albums(group.id), error => error instanceof AppError && error.status === 502 && !error.message.includes('PRIVATE'));
  f.fail([]); f.calls.length = 0; await f.client.albums(group.sources![9]!.id);
  assert.equal(f.calls.filter(call => call.command === 'music/artists/artist_albums').length, 1);
});

test('verified recording groups resolve available equivalents without a provider choice; distinct recordings still fail', async () => {
  const f = fixture(); const group = (await f.client.search('Sandman'))[0]!;
  assert.equal(group.sources!.length, 2);
  assert.equal((await f.client.resolveTrack(group.id)).provider, 'tidal');
  assert.equal((await f.client.captureTrack(group.id)).recording.equivalents?.length, 1);
  const tidal = group.sources!.find(source => source.provider === 'tidal')!;
  const saved = await f.client.captureTrack(tidal.id);
  assert.equal(saved.recording.provider, 'tidal'); assert.equal(saved.recording.uri, track('tidal').uri);
  const resolved = await f.client.resolveTrack(tidal.id); assert.equal(resolved.provider, 'tidal');
  f.current(track('spotify'));
  const count = f.calls.length; await assert.rejects(f.client.resolveTrack(tidal.id), /No alternative recording was substituted/);
  assert.equal(f.calls.length, count + 1);
});

test('nested source references/artwork remain participant-bound, opaque and revoked with credentials', async () => {
  const f = fixture();
  const manager = new IntegrationManager(new IntegrationFileStore(await mkdtemp('/tmp/opencode/doom-room-multi-provider-')), () => f.client);
  await manager.init(); await manager.save('http://localhost:8095', 'PRIVATE-TOKEN', 0);
  const artists = await manager.browse('artists', 'Metallica', 'alice');
  const group = artists.artists![0]!;
  const json = JSON.stringify(artists);
  for (const privateValue of ['PRIVATE', mbArtist, 'spotify://', 'group:', 'ma:', 'external_ids', 'provider_mappings']) assert.ok(!json.includes(privateValue));
  assert.ok(group.sources!.every(s => s.id.startsWith('ref:')));
  await assert.rejects(manager.browse('albums', group.sources![0]!.id, 'bob'), /another participant/);
  const albumGroup = (await manager.browse('albums', group.id, 'alice')).albums![0]!;
  const tracks = (await manager.browse('tracks', albumGroup.id, 'alice')).tracks!;
  await assert.rejects(manager.captureSaved(tracks[0]!.id, 'bob'), /another participant/);
  assert.equal((await manager.captureSaved(tracks[0]!.id, 'alice')).source, 'music-assistant');
  const tidal = tracks[0]!.sources!.find(s => s.provider === 'tidal')!;
  const saved = await manager.captureSaved(tidal.id, 'alice'); assert.equal(saved.source, 'music-assistant');
  const oldBinding = manager.sourceBindingId;
  await manager.save('http://localhost:8095', 'replacement-secret', 1);
  assert.equal(manager.sourceBindingId, oldBinding);
  await assert.rejects(manager.browse('albums', group.id, 'alice'), /expired/);
  await assert.rejects(manager.captureSaved(tidal.id, 'alice'), /expired/);
});

test('library provider mappings expose exact source choices, not a library fallback or duplicate mapping aliases', async () => {
  const spotify = track('spotify'); const tidal = track('tidal');
  const library = { ...spotify, provider: 'library', item_id: 'library-PRIVATE', uri: 'library://track/library-PRIVATE', provider_mappings: [...spotify.provider_mappings, ...tidal.provider_mappings] };
  const client = new MusicAssistantClient('http://localhost:8095', 'token', 8000, { async read() { return { tracks: [library, spotify, tidal] }; } });
  const result = await client.search('Sandman'); assert.equal(result.length, 1);
  assert.deepEqual(result[0]!.sources!.map(s => s.provider), ['spotify', 'tidal']);
});

test('private provider-instance aliases do not leak or duplicate real source rows', async () => {
  const spotify = track('spotify'); spotify.provider_mappings[0]!.provider_instance = 'spotify--PRIVATE-ACCOUNT';
  const library = { ...spotify, provider: 'library', item_id: 'library-PRIVATE', uri: 'library://track/library-PRIVATE' };
  const client = new MusicAssistantClient('http://localhost:8095', 'token', 8000, { async read() { return { tracks: [library, spotify] }; } });
  const result = await client.search('Sandman'); assert.equal(result.length, 1); assert.equal(result[0]!.sources, undefined);
  assert.equal(result[0]!.provider, 'spotify'); assert.ok(!JSON.stringify(result).includes('PRIVATE'));
});

test('mapping-only selections resolve exactly, while library URI fallback stays unavailable', async () => {
  const spotify = track('spotify'); const tidal = track('tidal');
  const mappings = [spotify.provider_mappings[0]!, tidal.provider_mappings[0]!].map(p => ({ ...p, provider_instance: `${p.provider_domain}--PRIVATE-ACCOUNT` }));
  const library = { ...spotify, provider: 'library', item_id: 'library-PRIVATE', uri: 'library://track/library-PRIVATE', provider_mappings: mappings };
  const client = new MusicAssistantClient('http://localhost:8095', 'token', 8000, { async read(_path, command, args = {}) {
    if (command === 'music/search') return { tracks: [library] };
    const uri = (args as { uri: string }).uri;
    const mapping = mappings.find(p => uri.startsWith(`${p.provider_instance}://`))!;
    return { ...tidal, provider: mapping.provider_instance, item_id: mapping.item_id, uri, provider_mappings: [mapping] };
  } });
  const group = (await client.search('Sandman'))[0]!;
  assert.deepEqual(group.sources!.map(s => s.provider), ['spotify', 'tidal']);
  assert.ok(!JSON.stringify(group).includes('PRIVATE'));
  const source = group.sources!.find(s => s.provider === 'tidal')!;
  const captured = await client.captureTrack(source.id); assert.equal(captured.recording.provider, mappings[1]!.provider_instance);
  assert.equal((await client.resolveTrack(source.id)).uri, captured.recording.uri);
  await assert.rejects(client.resolveRecording({ itemId: library.item_id, provider: 'library', uri: library.uri, version: '' }), /no exact source selection/);
});

test('stable source ordering survives upstream order changes, and items after the old early slice remain reachable', async () => {
  let reverse = false;
  const tracks = Array.from({ length: 24 }, (_, i) => ({ ...track(i % 2 ? 'tidal' : 'spotify'),
    item_id: `private-${i}`, uri: `${i % 2 ? 'tidal' : 'spotify'}://track/private-${i}`, provider_mappings: [],
    name: `Track ${Math.floor(i / 2)}`, external_ids: [['isrc', `USABC91${String(Math.floor(i / 2)).padStart(5, '0')}`]] }));
  const client = new MusicAssistantClient('http://localhost:8095', 'token', 8000, { async read() { return { tracks: reverse ? [...tracks].reverse() : tracks }; } });
  const first = await client.search('query'); assert.equal(first.length, 12); assert.equal(first[11]!.title, 'Track 11');
  reverse = true; const second = await client.search('query');
  assert.deepEqual(first[0]!.sources!.map(s => s.id), second.find(t => t.title === 'Track 0')!.sources!.map(s => s.id));
});

test('raw/result bounds fail explicitly instead of silently discarding provider choices', async () => {
  let oversized = false;
  const client = new MusicAssistantClient('http://localhost:8095', 'token', 8000, { async read() {
    if (oversized) return { tracks: Array.from({ length: 501 }, () => track('spotify')) };
    return { tracks: Array.from({ length: 11 }, (_, i) => ({ ...track('spotify'), item_id: `library-${i}`, provider: 'library', uri: `library://track/${i}`, external_ids: [],
      provider_mappings: Array.from({ length: 100 }, (_, j) => ({ item_id: `${i}-${j}`, provider_instance: `source-${j}`, provider_domain: 'spotify', available: true })) })) };
  } }, { cacheListings: false }); // The same query returns different responses.
  await assert.rejects(client.search('query'), /too many source choices/);
  oversized = true; await assert.rejects(client.search('query'), /incompatible search response/);
});

test('same-name artist portraits cannot be copied by name into an unrelated album or track', async () => {
  const first = { ...artist('spotify'), image: { proxy_id: 'a'.repeat(64) } };
  const second = { ...first, item_id: 'other-private-artist', uri: 'spotify://artist/other-private-artist', external_ids: [['musicbrainz_artistid', other]], image: { proxy_id: 'b'.repeat(64) } };
  const client = new MusicAssistantClient('http://localhost:8095', 'token', 8000, { async read(_path, command) {
    if (command === 'music/search') return { artists: [first, second] };
    if (command === 'music/artists/artist_albums') return [album('spotify')];
    return [track('spotify')];
  } });
  const artists = await client.artists('Metallica'); assert.equal(artists.items.length, 2);
  const albums = await client.albums(artists.items[0]!.id); assert.equal(albums.items[0]!.artistArtwork, undefined);
  const tracks = await client.tracks(albums.items[0]!.id); assert.equal(tracks.items[0]!.artistArtwork, undefined);
});

test('one artist unions provider albums [1,2,3] and [1,3,4] into [1,2,3,4] without shared IDs', async () => {
  const calls: { command?: string; args: Record<string, unknown> }[] = [];
  let reverse = false;
  const image = { proxy_id: 'a'.repeat(64) };
  const client = new MusicAssistantClient('http://localhost:8095', 'PRIVATE', 8000, { async read(_path, command, args = {}) {
    const data = args as Record<string, unknown>; calls.push({ command, args: data });
    if (command === 'music/search') {
      const artists = ['spotify', 'tidal'].map(provider => ({ ...metadataOnly(artist(provider)), image,
        name: provider === 'spotify' ? 'Metallica' : ' metallica ' }));
      return { artists: reverse ? artists.reverse() : artists };
    }
    const provider = data.provider_instance_id_or_domain as string;
    if (command === 'music/artists/artist_albums') return (provider === 'spotify' ? [1, 2, 3] : [1, 3, 4]).map(number => ({
      ...metadataOnly(album(provider, `Album ${number}`)), item_id: `${provider}-${number}`, uri: `${provider}://album/${number}`, image,
      provider_mappings: [{ item_id: `${provider}-${number}`, provider_instance: provider, provider_domain: provider }],
    }));
    assert.equal(command, 'music/albums/album_tracks');
    return [];
  } }, { cacheListings: false }); // The repeated search returns a reordered response.
  const manager = new IntegrationManager(new IntegrationFileStore(await mkdtemp('/tmp/opencode/doom-room-union-')), () => client);
  await manager.init(); await manager.save('http://localhost:8095', 'PRIVATE', 0);
  const search = await manager.browse('artists', 'Metallica', 'alice');
  assert.equal(search.artists!.length, 1); assert.equal(search.notices, undefined);
  assert.equal(calls.length, 1, 'The single search returns one artist without loading albums in advance.');
  const selected = search.artists![0]!;
  const releases = (await manager.browse('albums', selected.id, 'alice')).albums!;
  assert.deepEqual(releases.map(release => release.name), ['Album 1', 'Album 2', 'Album 3', 'Album 4']);
  assert.deepEqual(releases.map(release => release.sources?.length ?? 1), [2, 1, 2, 1]);
  await manager.browse('tracks', releases[0]!.id, 'alice');
  assert.deepEqual(calls.filter(call => call.command === 'music/albums/album_tracks').map(call => call.args.provider_instance_id_or_domain), ['spotify', 'tidal']);
  await assert.rejects(manager.browse('albums', selected.id, 'bob'), /another participant/);
  assert.ok(!JSON.stringify(releases).includes('://'));
  reverse = true;
  const repeated = (await client.artists('Metallica')).items[0]!;
  const reordered = await client.albums(repeated.id);
  assert.deepEqual(reordered.items.map(release => release.name), ['Album 1', 'Album 2', 'Album 3', 'Album 4']);
});

test('combined artist albums sort newest first, use a known source year, and put undated releases last', async () => {
  const image = { proxy_id: 'a'.repeat(64) };
  const release = (provider: string, name: string, year: number | null) => ({
    ...album(provider, name), item_id: `${provider}-${name}`, uri: `${provider}://album/${name}`,
    external_ids: [], provider_mappings: [], year, image,
  });
  const client = new MusicAssistantClient('http://localhost:8095', 'PRIVATE', 8000, { async read(_path, command, args = {}) {
    if (command === 'music/search') return { artists: ['spotify', 'tidal'].map(provider => ({ ...artist(provider), image })) };
    assert.equal(command, 'music/artists/artist_albums');
    return (args as { provider_instance_id_or_domain: string }).provider_instance_id_or_domain === 'spotify'
      ? [release('spotify', 'Undated', null), release('spotify', 'Old', 1991), release('spotify', 'Shared', null), release('spotify', 'Same year', 2023)]
      : [release('tidal', 'Newest', 2025), release('tidal', 'Shared', 2023), release('tidal', 'Unknown zero', 0)];
  } });
  const selected = (await client.artists('Metallica')).items[0]!;
  const result = (await client.albums(selected.id)).items;
  assert.deepEqual(result.map(item => [item.name, item.year]), [
    ['Newest', 2025], ['Shared', 2023], ['Same year', 2023], ['Old', 1991], ['Undated', null], ['Unknown zero', null],
  ]);
  assert.equal(result[1]!.sources?.length, 2);
});

test('browse matching includes existing library unions and keeps identity and edition conflicts separate', () => {
  const unknown = metadataOnly(artist('qobuz'));
  const group = browseCatalogueItems('artist', [artist('spotify'), artist('tidal'), unknown]);
  assert.equal(group.length, 1); assert.equal(group[0]!.items.length, 3);
  const mapped = { ...metadataOnly(artist('spotify')), provider: 'library',
    provider_mappings: [...artist('spotify').provider_mappings, ...artist('tidal').provider_mappings] };
  assert.equal(browseCatalogueItems('artist', [mapped, unknown]).length, 1);
  const conflicting = { ...artist('tidal'), external_ids: [['musicbrainz_artistid', other]] as [string, string][] };
  for (const input of [[artist('spotify'), unknown, conflicting], [unknown, conflicting, artist('spotify')]]) {
    assert.equal(browseCatalogueItems('artist', input).length, 3, 'Unknown metadata cannot bridge conflicting artists.');
  }
  const a = metadataOnly(album('spotify')); const b = metadataOnly(album('tidal'));
  assert.equal(browseCatalogueItems('album', [a, b]).length, 1);
  for (const changed of [{ ...b, version: 'Live' }, { ...b, version: 'Deluxe' }, { ...b, version: 'Remastered' }, { ...b, year: 2005 },
    { ...b, artists: [{ name: 'Other artist' }] }, { ...b, metadata: { explicit: false } }]) {
    assert.equal(browseCatalogueItems('album', [{ ...a, metadata: { explicit: true } }, changed]).length, 2);
  }
});

test('album browse unions combine provider product IDs while retaining conflicting musical editions', () => {
  const release = (provider: string, releaseId: string, barcode: string): IdentityMedia => ({
    ...album(provider), name: 'Requiem Mass', version: 'Deluxe Edition', year: 2023, artists: [{ name: 'Korn' }],
    external_ids: [['musicbrainz_albumid', releaseId], ['barcode', barcode]],
  });
  const a = release('spotify', mbRelease, '0123456789012'); const b = release('tidal', other, '0123456789013');
  assert.equal(sameCatalogueItem('album', a, b), false);
  assert.equal(sameMetadataPresentation('album', a, b), false, 'Strict matching must still reject different products.');
  const c = { ...b, item_id: 'another-tidal-product', provider_mappings: [], external_ids: [['barcode', '0123456789014']] as [string, string][] };
  const merged = browseCatalogueItems('album', [a, b, c]);
  assert.equal(merged.length, 1); assert.equal(merged[0]!.matchKind, 'metadata'); assert.equal(merged[0]!.items.length, 3);
  for (const changed of [{ ...b, version: '' }, { ...b, version: 'Live' }, { ...b, year: 2022 },
    { ...b, metadata: { explicit: false } }, { ...b, album_type: 'single' }, { ...b, artists: [{ name: 'Another Korn' }] }]) {
    assert.equal(browseCatalogueItems('album', [{ ...a, album_type: 'album', metadata: { explicit: true } }, changed]).length, 2);
  }
  const groupedA = { ...a, external_ids: [...a.external_ids!, ['musicbrainz_releasegroupid', mbRelease] as [string, string]] };
  const groupedB = { ...b, external_ids: [...b.external_ids!, ['musicbrainz_releasegroupid', other] as [string, string]] };
  for (const input of [[groupedA, c, groupedB], [groupedB, groupedA, c]]) {
    assert.equal(browseCatalogueItems('album', input).length, 3, 'An unknown product must not bridge conflicting release groups.');
  }
  const clean = { ...c, metadata: { explicit: false } };
  const explicit = [a, b].map(item => ({ ...item, metadata: { explicit: true } }));
  assert.deepEqual(browseCatalogueItems('album', [...explicit, clean]).map(group => group.items.length), [2, 1],
    'A clean edition must not prevent matching explicit provider products from merging.');
});

test('a same-title single does not split the Spotify and Tidal copies of the album or vice versa', () => {
  const release = (provider: string, type: string): IdentityMedia => ({
    ...media(provider, type, 'Spelle for De Gale'), artists: [{ name: 'Lars Bremnes' }], year: 2020, album_type: type,
    metadata: { explicit: provider === 'spotify' ? null : false },
  });
  const albums = ['spotify', 'tidal'].map(provider => release(provider, 'album'));
  const singles = ['spotify', 'tidal'].map(provider => release(provider, 'single'));
  const unknown = release('other', 'unknown');
  const rows = (items: IdentityMedia[]) => browseCatalogueItems('album', items).map(group => group.items);
  assert.deepEqual(rows([albums[0]!, singles[0]!, albums[1]!, singles[1]!]), [albums, singles]);
  assert.deepEqual(rows([...singles, unknown, ...albums]), [singles, [unknown], albums]);
  assert.deepEqual(rows([...albums, unknown]), [[...albums, unknown]]);
});

test('duplicate Korn release rows browse all retained provider products without extra matching requests', async () => {
  const calls: { command?: string; args: Record<string, unknown> }[] = [];
  const release = (provider: string, itemId: string, name: string, year: number, version: string, barcode: string) => ({
    ...metadataOnly(album(provider)), item_id: itemId, uri: `${provider}://album/${itemId}`, name, year, version,
    provider_mappings: [{ item_id: itemId, provider_domain: provider, provider_instance: provider, available: true }],
    artists: [{ name: 'Korn' }], external_ids: [['barcode', barcode]],
    metadata: { images: [{ type: 'thumb', proxy_id: 'a'.repeat(64) }] },
  });
  const client = new MusicAssistantClient('http://localhost:8095', 'token', 8000, { async read(_path, command, args = {}) {
    const data = args as Record<string, unknown>; calls.push({ command, args: data });
    if (command === 'music/search' && (data.media_types as string[])[0] === 'album') return { albums: [] };
    if (command === 'music/search') return { artists: ['spotify', 'tidal'].map(provider => ({ ...artist(provider), name: 'Korn', image: { type: 'thumb', proxy_id: 'b'.repeat(64) } })) };
    const provider = data.provider_instance_id_or_domain as string;
    if (command === 'music/artists/artist_albums') return [
      release(provider, `${provider}-reward`, 'Reward the Scars', 2026, '', provider === 'spotify' ? '0123456789012' : '0123456789013'),
      release(provider, `${provider}-mass`, 'Requiem Mass', 2023, 'Deluxe Edition', provider === 'spotify' ? '0123456789014' : '0123456789015'),
      ...(provider === 'tidal' ? [release(provider, 'tidal-mass-other', 'Requiem Mass', 2023, 'Deluxe Edition', '0123456789016')] : []),
    ];
    if (command === 'music/albums/album_tracks') return [];
    throw new Error(`Unexpected enrichment: ${command}`);
  } });
  const chosen = (await client.artists('Korn')).items[0]!; const releases = (await client.albums(chosen.id)).items;
  assert.deepEqual(releases.map(row => [row.name, row.sources?.length]), [['Reward the Scars', 2], ['Requiem Mass', 3]]);
  assert.deepEqual(calls.map(call => call.command), ['music/search', 'music/artists/artist_albums', 'music/artists/artist_albums', 'music/search']);
  assert.deepEqual(calls.at(-1)!.args.media_types, ['album']);
  await client.tracks(releases[1]!.id);
  assert.deepEqual(calls.filter(call => call.command === 'music/albums/album_tracks').map(call => call.args.item_id).sort(),
    ['spotify-mass', 'tidal-mass', 'tidal-mass-other']);
});

test('ID-less same-name artists merge and browse both providers without corroborating reads', async () => {
  for (const name of ['Metallica', 'Iron Maiden', 'Megadeth', 'Slayer']) {
    const artists = ['spotify', 'tidal'].map(provider => metadataOnly({ ...artist(provider), name }));
    assert.equal(sameCatalogueItem('artist', artists[0]!, artists[1]!), false);
    const calls: string[] = [];
    const client = new MusicAssistantClient('http://localhost:8095', 'token', 8000, { async read(_path, command) {
      calls.push(command!); return command === 'music/search' ? { artists, albums: [] } : [];
    } }, { cacheListings: false }); // Grouping must not depend on any album read, background or not.
    const page = await client.artists(name); assert.equal(page.items.length, 1);
    assert.equal(page.notices, undefined);
    assert.ok(!calls.includes('music/artists/artist_albums'), 'Searching must not require catalogue corroboration.');
    const group = page.items[0]!;
    assert.equal(group.matchKind, 'metadata'); assert.equal(group.name, name);
    assert.equal(group.sources?.length, 2);
    const before = calls.length;
    assert.deepEqual((await client.albums(group.id)).items, []);
    assert.deepEqual(calls.slice(before), ['music/artists/artist_albums', 'music/artists/artist_albums', 'music/search']);
    assert.ok(!JSON.stringify(group).includes('private-instance'));
  }
});

test('metadata-matched albums merge for browsing while recording substitution still requires identity', async () => {
  const calls: { command?: string; args: Record<string, unknown> }[] = [];
  const client = new MusicAssistantClient('http://localhost:8095', 'token', 8000, { async read(_path, command, args = {}) {
    const data = args as Record<string, unknown>; calls.push({ command, args: data });
    if (command === 'music/search') return (data.media_types as string[])[0] === 'artist'
      ? { artists: ['spotify', 'tidal'].map(artist) } : { tracks: ['spotify', 'tidal'].map(provider => metadataOnly(track(provider))) };
    const provider = data.provider_instance_id_or_domain as string;
    if (command === 'music/artists/artist_albums') return [metadataOnly(album(provider))];
    if (command === 'music/albums/album_tracks') return [metadataOnly(track(provider))];
    if (command === 'music/item_by_uri') return metadataOnly(track((data.uri as string).split('://')[0]!));
    throw new Error('Unexpected command');
  } });
  const artistGroup = (await client.artists('Metallica')).items[0]!;
  assert.equal(artistGroup.matchKind, 'identity');
  const albums = await client.albums(artistGroup.id); assert.equal(albums.items.length, 1);
  assert.equal(albums.items[0]!.matchKind, 'metadata');
  assert.equal((await client.tracks(albums.items[0]!.id)).items.length, 2);
  const tidalAlbum = albums.items[0]!.sources!.find(a => a.provider === 'tidal')!;
  const exact = await client.tracks(tidalAlbum.id);
  assert.deepEqual(exact.items.map(item => item.provider), ['tidal']);
  const results = await client.search('Sandman'); assert.equal(results.length, 2);
  const group = results[0]!; assert.equal(group.matchKind, undefined);
  assert.equal((await client.resolveTrack(group.id)).provider, 'spotify');
  assert.equal((await client.captureTrack(group.id)).recording.equivalents, undefined);
  const spotify = await client.captureTrack(results[0]!.id); const tidal = await client.captureTrack(results[1]!.id);
  assert.notDeepEqual(spotify.recording, tidal.recording);
  assert.equal(spotify.recording.provider, 'spotify'); assert.equal(tidal.recording.provider, 'tidal');
});

// Spotify album listings can omit every ISRC even though individual track reads include them.
function albumSong(provider: string, number: number, identified = provider === 'tidal') {
  const id = String(number);
  return { ...media(provider, 'track', `Song ${number}`, identified ? [['isrc', `NOABC17${id.padStart(5, '0')}`]] : []),
    item_id: id, uri: `${provider}://track/${id}`, provider_mappings: [{ item_id: id, provider_instance: provider, provider_domain: provider }],
    artists: [{ name: 'Kari Bremnes' }], album: { name: 'Det vi har', year: provider === 'spotify' ? 2017 : undefined },
    duration: provider === 'spotify' ? 200 : 201, track_number: number, disc_number: 1 };
}

async function pairedAlbum(t: TestContext, listing: (provider: string) => unknown[], detail: (uri: string) => unknown) {
  const image = { proxy_id: 'a'.repeat(64) }; const reads: string[] = [];
  let pending = 0; let peak = 0;
  const client = new MusicAssistantClient('http://localhost:8095', 'PRIVATE', 8000, { async read(_path, command, args = {}) {
    const data = args as Record<string, unknown>; const provider = data.provider_instance_id_or_domain as string;
    if (command === 'music/search') return (data.media_types as string[])[0] === 'artist'
      ? { artists: ['spotify', 'tidal'].map(p => ({ ...artist(p), name: 'Kari Bremnes', image })) } : { albums: [] };
    if (command === 'music/artists/artist_albums') return [{ ...media(provider, 'album', 'Det vi har'), artists: [{ name: 'Kari Bremnes' }], year: 2017, image }];
    if (command === 'music/albums/album_tracks') return listing(provider);
    assert.equal(command, 'music/item_by_uri'); assert.equal(data.allow_update_metadata, false);
    reads.push(String(data.uri)); peak = Math.max(peak, ++pending);
    try { await new Promise(resolve => setImmediate(resolve)); return await detail(String(data.uri)); }
    finally { pending--; }
  } });
  t.after(() => client.close());
  const group = (await client.artists('bremnes')).items[0]!;
  const album = (await client.albums(group.id)).items[0]!;
  return { client, browse: (preview?: Parameters<MusicAssistantClient['tracks']>[1]) => client.tracks(album.id, preview), reads, get peak() { return peak; } };
}

test('track previews do not wait for ISRC checks, expose duplicates or repeat work on a cache hit', { timeout: 5000 }, async t => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; }); t.after(release);
  const f = await pairedAlbum(t, provider => [albumSong(provider, 1)], async () => {
    await held; return albumSong('spotify', 1, true);
  });
  let count = 0;
  const page = await f.browse(tracks => {
    count++; assert.deepEqual(tracks.map(item => item.title), ['Song 1']);
    assert.equal(tracks[0]!.sources, undefined);
    release();
  });
  assert.equal(count, 1); assert.equal(page.items.length, 1); assert.equal(page.items[0]!.sources!.length, 2);
  assert.deepEqual(await f.browse(() => assert.fail('Cached union should arrive directly')), page);
  assert.deepEqual(f.reads, ['spotify://track/1']);
});

function detailClock(t: TestContext) {
  // Advance both the elapsed-time budget and outstanding read timers.
  let now = performance.now();
  t.mock.method(performance, 'now', () => now);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  return (ms: number) => { now += ms; t.mock.timers.tick(ms); };
}

test('a 17-song preview stays usable while the last seven recording checks run past three seconds', { timeout: 5_000 }, async t => {
  const numbers = Array.from({ length: 17 }, (_, index) => index + 1);
  let pause!: () => void; let resume!: () => void;
  const paused = new Promise<void>(resolve => { pause = resolve; });
  const held = new Promise<void>(resolve => { resume = resolve; }); t.after(resume);
  const f = await pairedAlbum(t, provider => numbers.map(n => albumSong(provider, n)), async uri => {
    const n = Number(uri.split('/').at(-1));
    if (n === 12) pause();
    if (n > 10) await held;
    return albumSong('spotify', n, true);
  });
  const advance = detailClock(t);
  const lists: string[][] = [];
  const loading = operation('browse', () => f.browse(items => lists.push(items.map(item => item.title))), 16_000);
  await paused;
  const titles = numbers.map(n => `Song ${n}`);
  assert.deepEqual(lists, [titles]);
  advance(3_500);
  resume();
  const page = await loading;
  assert.deepEqual(page.items.map(item => item.title), titles);
  assert.ok(page.items.every(item => item.sources?.length === 2));
  assert.equal(page.notices, undefined);
  assert.equal(lists.length, 1);
  assert.equal(f.reads.length, 17); assert.equal(f.peak, 2);
  assert.deepEqual(await f.browse(() => assert.fail('Expected a cached final list')), page);
  assert.equal(f.reads.length, 17);
});

test('a blocking browse can time out without cancelling the shared check behind a preview', { timeout: 5_000 }, async t => {
  let start!: () => void; let show!: () => void; let release!: () => void;
  const started = new Promise<void>(resolve => { start = resolve; });
  const shown = new Promise<void>(resolve => { show = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; }); t.after(release);
  const f = await pairedAlbum(t, provider => [albumSong(provider, 1)], async () => {
    start(); await held; remaining(Infinity);
    return albumSong('spotify', 1, true);
  });
  const advance = detailClock(t);
  const blocking = operation('browse', f.browse, 16_000);
  await started;
  const progressive = operation('browse', () => f.browse(show), 16_000);
  await shown;
  advance(3_500);
  const early = await blocking;
  assert.equal(early.items.length, 2); assert.match(early.notices![0]!, /could not be checked/);
  release();
  const complete = await progressive;
  assert.equal(complete.items.length, 1); assert.equal(complete.items[0]!.sources!.length, 2);
  assert.deepEqual(f.reads, ['spotify://track/1']);
});

test('album browsing fills only missing recording IDs, shares reads and keeps both exact sources for saving', async t => {
  const songs = Array.from({ length: 11 }, (_, i) => i + 1);
  const f = await pairedAlbum(t, provider => songs.map(n => albumSong(provider, n)), uri => albumSong('spotify', Number(uri.split('/').at(-1)), true));
  const [page, concurrent] = await Promise.all([f.browse(), f.browse()]);
  assert.deepEqual(concurrent, page);
  assert.deepEqual(page.items.map(item => item.title), songs.map(n => `Song ${n}`));
  assert.ok(page.items.every(item => item.matchKind === 'identity' && item.sources?.map(s => s.provider).join() === 'spotify,tidal'));
  assert.deepEqual(await f.browse(), page);
  assert.deepEqual(f.reads, songs.map(n => `spotify://track/${n}`));
  assert.equal(f.peak, 2);
  assert.ok(!JSON.stringify(page).includes('NOABC'));
  const saved = await f.client.captureTrack(page.items[0]!.id);
  assert.equal(f.reads.length, 12, 'Saving still resolves the recording afresh.');
  assert.equal(saved.recording.equivalents?.[0]?.provider, 'tidal');
});

test('album checks skip known matches, incompatible tracks and exclusives; failed or contradictory details cannot merge songs', async t => {
  const f = await pairedAlbum(t, provider => {
    const song = (n: number) => albumSong(provider, n);
    return [albumSong(provider, 1, true), { ...song(2), duration: provider === 'spotify' ? 190 : 201 },
      { ...song(3), version: provider === 'spotify' ? 'Live' : '' }, { ...song(4), disc_number: provider === 'spotify' ? 1 : 2 },
      song(5), song(6), song(7), song(8), { ...song(9), metadata: { explicit: provider === 'tidal' ? true : null } },
      ...(provider === 'tidal' ? [song(10)] : [])];
  }, uri => {
    if (uri.endsWith('/5')) throw new Error('Unavailable');
    if (uri.endsWith('/6')) return albumSong('tidal', 6); // Wrong provider, even though title and ISRC match.
    if (uri.endsWith('/7')) return { ...albumSong('spotify', 7, true), name: 'Unrelated song' };
    if (uri.endsWith('/9')) return { ...albumSong('spotify', 9, true), metadata: { explicit: false } };
    return { ...albumSong('spotify', 8, true), external_ids: [['isrc', 'NOABC1700099']] };
  });
  const page = await f.browse();
  assert.deepEqual(f.reads, [5, 6, 7, 8, 9].map(n => `spotify://track/${n}`));
  assert.equal(page.items.length, 18);
  assert.deepEqual(page.items.filter(item => item.sources).map(item => item.title), ['Song 1']);
  assert.equal(page.items.at(-1)!.title, 'Song 10');
});

test('slow optional recording reads behind a preview still respect the overall request budget', async t => {
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; }); t.after(() => finish());
  const f = await pairedAlbum(t, provider => [albumSong(provider, 1)], () => pending);
  const page = await operation('browse', () => f.browse(() => {}), 500);
  assert.equal(f.reads.length, 1);
  assert.deepEqual(page.items.map(item => item.provider), ['spotify', 'tidal']);
  assert.match(page.notices![0]!, /could not be checked/);
});

test('metadata display grouping preserves known conflicts/editions and does not arbitrarily pair ambiguous provider results', () => {
  const unknownSpotify = metadataOnly(artist('spotify')); const unknownTidal = metadataOnly(artist('tidal'));
  const otherSpotify = { ...unknownSpotify, item_id: 'another-private-spotify', uri: 'spotify://artist/another-private-spotify', provider_mappings: [] };
  const ambiguous = presentCatalogueItems('artist', [unknownSpotify, unknownTidal, otherSpotify]);
  assert.equal(ambiguous.length, 1); assert.equal(ambiguous[0]!.matchKind, 'metadata'); assert.equal(ambiguous[0]!.items.length, 3);
  const knownA = { ...artist('spotify'), item_id: 'known-A', uri: 'spotify://artist/known-A', provider_mappings: [] };
  const knownB = { ...artist('tidal'), item_id: 'known-B', uri: 'tidal://artist/known-B', provider_mappings: [], external_ids: [['musicbrainz_artistid', other]] as [string, string][] };
  const conflicted = presentCatalogueItems('artist', [unknownSpotify, knownA, unknownTidal, knownB]);
  assert.equal(conflicted.length, 3);
  assert.deepEqual(conflicted.find(group => group.matchKind === 'metadata')!.items, [unknownSpotify, unknownTidal]);
  for (const input of [[unknownSpotify, knownA, knownB], [knownB, unknownSpotify, knownA]]) assert.equal(presentCatalogueItems('artist', input).length, 3);
  const unknownQobuz = metadataOnly(artist('qobuz'));
  const verifiedUnion = presentCatalogueItems('artist', [artist('spotify'), artist('tidal'), unknownQobuz]);
  assert.equal(verifiedUnion.length, 2); assert.equal(verifiedUnion[0]!.matchKind, 'identity'); assert.equal(verifiedUnion[0]!.items.length, 2);
  const mapped = { ...unknownSpotify, provider: 'library', provider_mappings: [...unknownSpotify.provider_mappings, ...unknownTidal.provider_mappings] };
  assert.equal(presentCatalogueItems('artist', [mapped, unknownQobuz]).length, 2);
  assert.equal(sameMetadataPresentation('artist', { ...unknownSpotify, artist_type: 'singer' }, { ...unknownTidal, artist_type: 'author' }), false);
  const a = metadataOnly(album('spotify')); const b = metadataOnly(album('tidal'));
  for (const modified of [{ ...b, version: 'Deluxe' }, { ...b, year: 2025 }, { ...b, artists: [{ name: 'Different artist' }] },
    { ...b, album_type: 'single' }]) {
    assert.equal(sameMetadataPresentation('album', { ...a, album_type: 'album' }, modified), false);
  }
  const first = metadataOnly(track('spotify')); const second = metadataOnly(track('tidal'));
  assert.equal(presentCatalogueItems('track', [first, { ...second, duration: 325 }]).length, 2);
  assert.equal(sameMetadataPresentation('track', first, second), true); assert.equal(sameCatalogueItem('track', first, second), false);
  const alternatives: IdentityMedia[] = [{ ...second, duration: 325 }, { ...second, duration: 0 }, { ...second, version: 'Remaster' },
    { ...second, album: { ...second.album, version: 'Deluxe' } }, { ...second, disc_number: 2 }, { ...second, track_number: 2 },
    { ...second, artists: [{ name: 'Metallica', external_ids: [['musicbrainz_artistid', other]] }] }];
  for (const modified of alternatives) assert.equal(sameMetadataPresentation('track', { ...first, artists: [{ name: 'Metallica', external_ids: [['musicbrainz_artistid', mbArtist]] }] }, modified), false);
  assert.equal(sameMetadataPresentation('track', { ...first, metadata: { explicit: true } }, { ...second, metadata: { explicit: false } }), false);
  assert.equal(sameMetadataPresentation('album', { ...a, external_ids: [['musicbrainz_releasegroupid', mbRelease]] },
    { ...b, external_ids: [['musicbrainz_releasegroupid', other]] }), false);
  assert.equal(sameMetadataPresentation('album', { ...a, external_ids: [['barcode', '0123456789012']] },
    { ...b, external_ids: [['barcode', '0123456789013']] }), false);
  assert.equal(sameMetadataPresentation('track', { ...first, external_ids: [['musicbrainz_trackid', mbRecording]] },
    { ...second, external_ids: [['musicbrainz_trackid', other]] }), false);
  assert.equal(presentCatalogueItems('artist', [unknownSpotify, otherSpotify]).length, 2); // Same-provider ambiguity is not paired away.
});

test('merged artist references remain opaque, participant-bound and revoked without requiring provider selection', async () => {
  const client = new MusicAssistantClient('http://localhost:8095', 'token', 8000, { async read(_path, command) {
    if (command === 'music/search') return { artists: ['spotify', 'tidal'].map(provider => metadataOnly(artist(provider))) };
    return [];
  } });
  const manager = new IntegrationManager(new IntegrationFileStore(await mkdtemp('/tmp/opencode/doom-room-metadata-')), () => client);
  await manager.init(); await manager.save('http://localhost:8095', 'token', 0);
  const artists = (await manager.browse('artists', 'Metallica', 'alice')).artists!;
  const group = artists[0]!;
  assert.equal(artists.length, 1);
  for (const secret of ['display:', 'PRIVATE', 'private-instance', 'spotify://', 'provider_mappings']) assert.ok(!JSON.stringify(group).includes(secret));
  await assert.rejects(manager.browse('albums', group.id, 'bob'), /another participant/);
  assert.deepEqual((await manager.browse('albums', group.id, 'alice')).albums, []);
  const source = group.sources!.find(a => a.provider === 'tidal')!;
  assert.deepEqual((await manager.browse('albums', source.id, 'alice')).albums, []);
  await manager.save('http://localhost:8095', 'new-token', 1);
  await assert.rejects(manager.browse('albums', source.id, 'alice'), /expired/);
  await assert.rejects(manager.browse('albums', group.id, 'alice'), /expired/);
});

test('verified instance/domain aliases resolve without an unnecessary provider choice', async () => {
  const tidal = metadataOnly(track('tidal')); const calls: string[] = [];
  const library = { ...tidal, provider: 'library', item_id: 'private-library-track', uri: 'library://track/private-library-track' };
  const client = new MusicAssistantClient('http://localhost:8095', 'token', 8000, { async read(_path, command) {
    calls.push(command!);
    if (command === 'music/search') return { tracks: [library] };
    return tidal; // Same domain mapping, but not the requested exact instance/URI identity.
  } });
  const selected = (await client.search('Sandman'))[0]!;
  assert.equal(selected.provider, 'tidal');
  const before = calls.length;
  assert.equal((await client.captureTrack(selected.id)).recording.provider, 'tidal--private-instance');
  assert.deepEqual(calls.slice(before), ['music/item_by_uri']);
});
