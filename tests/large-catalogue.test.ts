import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import { MusicAssistantClient } from '../src/music-assistant.js';
import { IntegrationManager } from '../src/integrations.js';

const rows = (kind: string, count: number) => Array.from({ length: count }, (_, i) => ({
  provider: 'tidal', item_id: String(i), name: `${kind} ${i}`, image: { proxy_id: 'a'.repeat(64) },
}));

test('schema 133: extend Deezer and library discovery independently, merge pages, and check external albums only on open', async t => {
  const artist = { ...rows('Artist', 1)[0]!, provider: 'library', item_id: 'private-artist',
    provider_mappings: [{ provider_domain: 'deezer', provider_instance: 'deezer--private', item_id: 'private-deezer' }] };
  const group = '11111111-1111-4111-8111-111111111111';
  const placeholder = { name: 'Rare release', provider: 'external', item_id: `musicbrainz_releasegroupid:${group}`,
    external_ids: [['musicbrainz_releasegroupid', group]], provider_mappings: [{ provider_domain: 'tidal', item_id: 'not-confirmed' }] };
  const releases = rows('Release', 153).map(album => ({ ...album, provider: 'deezer', artists: [artist] }));
  let schema = 133; let playable = false; let failed = true; let resolved = false;
  const reads: string[] = [];
  const client = new MusicAssistantClient('http://localhost:8095', 'SECRET', 8000, { async read(path, command, args = {}) {
    if (path === '/info') return { schema_version: schema, server_version: 'test', min_supported_schema_version: 28 };
    if (command === 'players/all') return [];
    const input = args as Record<string, unknown>;
    if (command === 'music/search') return { artists: [artist], albums: [releases[125]] };
    if (command === 'music/artists/artist_albums') {
      if (schema === 65) {
        assert.deepEqual(args, { item_id: 'private-deezer', provider_instance_id_or_domain: 'deezer--private' });
        return releases;
      }
      const offset = Number(input.offset ?? 0);
      assert.deepEqual(args, { item_id: 'private-deezer', provider_instance_id_or_domain: 'deezer--private',
        sort_field: 'release_date', sort_direction: 'desc', ...(offset ? { limit: 50, offset } : { limit: 10_001 }) });
      reads.push(`provider:${offset}`);
      if (!offset) return releases.slice(0, 100);
      if (offset === 100 && failed) { failed = false; throw new Error('offline'); }
      return releases.slice(offset, offset + 50);
    }
    if (command === 'music/artists/discography') {
      assert.deepEqual(args, { item_id: 'private-artist', provider_instance_id_or_domain: 'library', limit: 50, offset: 0 });
      reads.push('discography'); return [releases[0], placeholder];
    }
    if (command === 'music/albums/get_by_external_id') {
      reads.push('resolve');
      assert.deepEqual(args, { external_id_type: 'musicbrainz_releasegroupid', external_id: group });
      return { ...placeholder, provider: 'library', item_id: 'resolved', is_playable: playable, external_ids: resolved ? placeholder.external_ids : [] };
    }
    if (command === 'music/albums/album_tracks') {
      reads.push(`tracks:${input.item_id}`); return rows('Track', 1);
    }
    reads.push(`unexpected:${command}`); throw new Error('Unexpected read');
  } });
  const manager = new IntegrationManager({ async load() { return { schema: 1, revision: 0, musicAssistant: null }; }, async save() {} }, () => client);
  t.after(() => manager.close()); await manager.init(); await manager.save('http://localhost:8095', 'SECRET', 0); await manager.check(1);
  const [found] = (await manager.browse('artists', 'art', 'one')).artists!;
  const first = await manager.browse('albums', found!.id, 'one');
  assert.equal(first.albums!.length, 101); assert.ok(first.nextReleases && first.discography);
  assert.deepEqual(reads, ['provider:0']);
  await assert.rejects(manager.browse('discography', first.nextReleases, 'one'), /expired/);
  await assert.rejects(manager.browse('more-releases', first.nextReleases, 'two'), /another participant/);
  await assert.rejects(manager.browse('more-releases', first.nextReleases, 'one'), /additional releases/);
  const second = await manager.browse('more-releases', first.nextReleases, 'one');
  assert.equal(second.albums!.length, 150);
  assert.equal((await manager.browse('more-releases', first.nextReleases, 'one')).albums!.length, 150);
  const extended = await manager.browse('discography', second.discography!, 'one');
  assert.equal(extended.discography, undefined);
  assert.equal(extended.albums!.length, 151);
  const last = await manager.browse('more-releases', extended.nextReleases!, 'one');
  assert.equal(last.albums!.length, 154); assert.equal(last.nextReleases, undefined);
  assert.doesNotMatch(JSON.stringify(last), /private|musicbrainz_releasegroupid|not-confirmed|SECRET/);
  const external = last.albums!.find(a => a.checkAvailability)!;
  assert.equal(external.name, 'Rare release');
  assert.deepEqual(reads, ['provider:0', 'provider:100', 'provider:100', 'discography', 'provider:150']);
  await assert.rejects(manager.browse('tracks', external.id, 'one'), /could not be verified/);
  playable = true;
  await assert.rejects(manager.browse('tracks', external.id, 'one'), /could not be verified/);
  resolved = true; playable = false;
  await assert.rejects(manager.browse('tracks', external.id, 'one'), /could not be verified/);
  playable = true; assert.equal((await manager.browse('tracks', external.id, 'one')).tracks?.length, 1);
  assert.deepEqual(reads.slice(5), ['resolve', 'resolve', 'resolve', 'resolve', 'tracks:resolved']);
  schema = 65; await manager.check(1);
  await assert.rejects(manager.browse('more-releases', first.nextReleases, 'one'), /expired/);
  const legacy = await manager.browse('albums', found!.id, 'one');
  assert.equal(legacy.albums!.length, 153); assert.equal(legacy.discography, undefined); assert.equal(legacy.nextReleases, undefined);
});

test('each Deezer source advances independently even when the first pages completely overlap', async t => {
  const artist = { ...rows('Artist', 1)[0]!, provider: 'library', provider_mappings: ['a', 'b'].map(key => ({
    item_id: key, provider_domain: 'deezer', provider_instance: `deezer-${key}`,
  })) };
  const requests: string[] = [];
  const client = new MusicAssistantClient('http://localhost:8095', 'SECRET', 8000, { async read(path, command, args = {}) {
    if (path === '/info') return { schema_version: 133, min_supported_schema_version: 28, server_version: '2.11.0' };
    if (command === 'players/all') return [];
    if (command === 'music/search') return { artists: [artist], albums: [] };
    if (command !== 'music/artists/artist_albums') throw Error('Unexpected request');
    const { item_id, offset } = args as { item_id: string; offset?: number };
    if (offset) requests.push(`${item_id}:${offset}`);
    const total = item_id === 'a' ? 100 : 200;
    return rows('Album', total + 1).slice(offset ?? 0, offset ? total + 1 : total);
  } });
  t.after(() => client.close());
  await client.inspect({ documentation: false });
  const artistId = (await client.artists('art')).items[0]!.id;
  const first = await client.albums(artistId);
  const second = await client.extendReleases(first.nextReleases!, 'more-releases');
  const third = await client.extendReleases(second.nextReleases!, 'more-releases');
  assert.deepEqual(requests, ['a:100', 'b:200']);
  assert.deepEqual([first, second, third].map(page => page.items.length), [200, 200, 201]);
  assert.equal(third.nextReleases, undefined);
});

for (const schema of [65, 133] as const) test(`schema ${schema}: browse and import listings beyond 500 with the correct arguments and no extra reads`, async t => {
  const calls: string[] = [];
  const client = new MusicAssistantClient('http://localhost:8095', 'PRIVATE', 8000, { async read(path, command, args = {}) {
    calls.push(command ?? path);
    if (path === '/info') return { schema_version: schema, min_supported_schema_version: 28, server_version: schema === 65 ? '2.10.16' : '2.11.0' };
    if (command === 'players/all') return [];
    if (command === 'music/search') return { artists: rows('Artist', 1), albums: [] };
    const { limit } = args as { limit?: number };
    if (schema === 65 && limit !== undefined) throw new Error('Invalid parameter: limit');
    return rows(command === 'music/artists/artist_albums' ? 'Album' : 'Track', 501).slice(0, schema === 133 ? limit ?? 500 : undefined);
  } });
  t.after(() => client.close());
  await client.inspect({ documentation: false });
  const artist = (await client.artists('Artist')).items[0]!;
  const albums = await client.albums(artist.id);
  assert.equal(albums.items.length, 501);
  const album = albums.items.at(-1)!;
  assert.equal((await client.tracks(album.id)).items.length, 501);
  assert.equal((await client.serviceAlbumTracks('tidal', '500')).length, 501);
  await client.albums(artist.id); await client.tracks(album.id);
  assert.deepEqual(calls, ['/info', 'players/all', 'music/search', 'music/artists/artist_albums', 'music/search', 'music/albums/album_tracks']);
});

test('a cold 2.11 import detects a default page and still rejects oversized listings', async t => {
  const calls: string[] = [];
  const client = new MusicAssistantClient('http://localhost:8095', 'PRIVATE', 8000, { async read(path, command, args = {}) {
    calls.push(command ?? path);
    if (path === '/info') return { schema_version: 133 };
    const { limit = 500, item_id } = args as { limit?: number; item_id?: string };
    return rows('Track', Math.min(item_id === 'large' ? 501 : 10_001, limit));
  } });
  t.after(() => client.close());
  assert.equal((await client.serviceAlbumTracks('tidal', 'large')).length, 501);
  await assert.rejects(client.serviceAlbumTracks('tidal', 'oversized'), /incompatible album-track/);
  assert.deepEqual(calls, ['music/albums/album_tracks', '/info', 'music/albums/album_tracks', 'music/albums/album_tracks']);
});

test('large HTTP listings remain navigable from the last artist through the last album and track', async t => {
  const requests: string[] = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const { command, args } = JSON.parse(body);
    requests.push(`${command}:${args.limit ?? args.item_id}`);
    const data = args.media_types?.[0] === 'album' ? { albums: [] }
      : command === 'music/search' ? { artists: rows('Artist', args.limit) }
      : command === 'music/artists/artist_albums' ? rows('Album', 2501).map(row => ({ ...row, description: 'x'.repeat(900) }))
      : rows('Track', 2501);
    res.end(JSON.stringify(data));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.close(); });
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const client = new MusicAssistantClient(`http://127.0.0.1:${address.port}`, 'PRIVATE');
  t.after(() => client.close());
  const artists = await client.artists('Artist');
  assert.equal(artists.items.length, 30); assert.equal(artists.notices, undefined);
  const albums = await client.albums(artists.items.at(-1)!.id);
  assert.equal(albums.items.length, 2501);
  const tracks = await client.tracks(albums.items.at(-1)!.id);
  assert.equal(tracks.items.length, 2501); assert.equal(tracks.items.at(-1)!.title, 'Track 2500');
  assert.deepEqual(requests, ['music/search:30', 'music/artists/artist_albums:29', 'music/search:30', 'music/albums/album_tracks:2500']);
  assert.equal((await client.albums(artists.items[0]!.id)).items.length, 2501);
});

test('artist search keeps the first 30 matches if Music Assistant ignores the limit', async () => {
  const client = new MusicAssistantClient('http://localhost:8095', 'PRIVATE', 8000, { async read() {
    return { artists: rows('Artist', 40) };
  } });
  const page = await client.artists('Artist');
  assert.deepEqual(page.items.map(item => item.name), rows('Artist', 30).map(item => item.name));
});
