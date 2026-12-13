import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { CatalogueAlbum } from '../src/model.js';
import { releaseFilters } from '../web/release-filters.js';

function release(name: string, releaseType?: CatalogueAlbum['releaseType'], version = ''): CatalogueAlbum {
  return { id: `${name}:${version}`, name, releaseType, version, year: null, artist: 'Artist', provider: 'library' };
}

test('album view separates editions and formats without losing releases or changing their order', () => {
  const albums = [release('Song', 'single'), release('First', 'album', 'Deluxe'), release('First', 'album'),
    release('Second (25th Anniversary Edition)', 'album'), release('Third', 'album', '2025 Remaster'),
    release('Deluxe', 'album'), release('Concert', 'live'), release('Short', 'ep'), release('Other')];
  const filters = releaseFilters(albums);
  assert.equal(filters[0]!.label, 'Albums');
  assert.deepEqual(filters[0]!.items, [albums[2], albums[4], albums[5]]);
  assert.deepEqual(filters[1]!.items, [albums[1], albums[3]]);
  assert.deepEqual(filters.map(filter => filter.label), ['Albums', 'Special editions', 'Singles', 'EPs', 'Live albums', 'Unclassified', 'All releases']);
  assert.equal(filters.at(-1)!.items, albums);
});

test('ordinary remasters remain accessible separately from remastered box sets', () => {
  const standard = release('Metallica', 'album', 'Remastered 2021');
  const box = release('Metallica', 'album', 'Box Set / Remastered');
  const deluxe = release('Master Of Puppets', 'album', 'Remastered Deluxe Box Set');
  const filters = releaseFilters([box, standard, deluxe]);
  assert.deepEqual(filters[0]!.items, [standard]);
  assert.deepEqual(filters[1]!.items, [box, deluxe]);
});

test('artists without standard albums open with all their releases visible', () => {
  const albums = [release('Song', 'single', 'Deluxe'), release('Score', 'soundtrack'), release('Hits', 'compilation')];
  assert.deepEqual(releaseFilters(albums).map(filter => filter.label), ['All releases', 'Singles', 'Compilations', 'Soundtracks']);
  assert.deepEqual(releaseFilters([albums[0]!]), [{ label: 'Singles', items: [albums[0]] }]);
  assert.equal(releaseFilters([release('Untyped')])[0]!.items.length, 1);
});
