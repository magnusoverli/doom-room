import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import { MusicAssistantClient } from '../src/music-assistant.js';

const rows = (kind: string, count: number) => Array.from({ length: count }, (_, i) => ({
  provider: 'tidal', item_id: String(i), name: `${kind} ${i}`, image: { proxy_id: 'a'.repeat(64) },
}));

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
