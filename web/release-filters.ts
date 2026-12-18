import type { CatalogueAlbum } from '../src/model';

export type ReleaseSort = 'newest' | 'oldest' | 'title';
const fold = (value: string) => value.toLowerCase().normalize('NFKD').replace(/\p{M}/gu, '');
const titles = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });
/** The server supplies newest first. Sort copies so Back and the other categories retain their order. */
export function visibleReleases(items: CatalogueAlbum[], query: string, sort: ReleaseSort) {
  const term = fold(query.trim());
  const matches = term ? items.filter(item => fold(`${item.name} ${item.version} ${item.year ?? ''}`).includes(term)) : items;
  if (sort === 'title') return [...matches].sort((a, b) => titles.compare(a.name, b.name));
  if (sort === 'oldest') return [...matches].sort((a, b) => (a.year || Infinity) - (b.year || Infinity));
  return matches;
}

const labels = {
  album: 'Albums', edition: 'Special editions', single: 'Singles', ep: 'EPs',
  live: 'Live albums', compilation: 'Compilations', soundtrack: 'Soundtracks', unknown: 'Unclassified',
};

// Use explicit edition markers, not a bare word in a title such as "Deluxe".
const edition = /\b(?:deluxe|expanded|box[\s-]*set|(?:special|anniversary|collector['’]?s?|limited|extended)\s+edition)\b/i;
function category(album: CatalogueAlbum): keyof typeof labels {
  if (album.releaseType && album.releaseType !== 'album') return album.releaseType;
  const suffix = album.name.match(/(?:\s[-–—]\s|:\s|[(\[])([^()[\]]+)[)\]]?\s*$/)?.[1];
  if (edition.test(album.version) || (suffix && edition.test(suffix)) ||
      (/\sedition$/i.test(album.name) && edition.test(album.name))) return 'edition';
  return album.releaseType ?? 'unknown';
}

/** Partition once per artist, keeping provider order within each filtered list. */
export function releaseFilters(albums: CatalogueAlbum[]) {
  const groups = new Map<keyof typeof labels, CatalogueAlbum[]>();
  for (const album of albums) {
    const key = category(album);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(album);
  }
  const all = { label: 'All releases', items: albums };
  if (!groups.size || (groups.size === 1 && groups.has('unknown'))) return [{ label: 'Albums', items: albums }];
  const filters = (Object.keys(labels) as (keyof typeof labels)[]).filter(key => groups.has(key))
    .map(key => ({ label: labels[key], items: groups.get(key)! }));
  if (groups.size === 1) return filters;
  if (groups.has('album')) filters.push(all);
  else filters.unshift(all);
  return filters;
}
