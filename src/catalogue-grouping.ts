/** Private MA identity evidence. Nothing from this module is serialized to participants. */
export type IdentityMedia = {
  item_id: string; provider: string; name: string; version: string;
  external_ids?: [string, string][];
  provider_mappings?: { item_id?: string; provider_instance?: string; provider_domain?: string }[];
  year?: number | null; album_type?: string; artist_type?: string; duration?: number;
  disc_number?: number; track_number?: number;
  artists?: { name: string; external_ids?: [string, string][] }[];
  album?: { name: string; version?: string; year?: number | null; external_ids?: [string, string][] } | null;
  metadata?: { explicit?: boolean | null };
};
type Kind = 'artist' | 'album' | 'track';
const text = (value: string) => value.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();
function ids(media: { external_ids?: [string, string][] }, type: string) {
  return new Set((media.external_ids ?? []).filter(([key, value]) => key === type &&
    (type.startsWith('musicbrainz_') || type === 'acoustid' ? /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value)
      : type === 'isrc' ? /^[a-z]{2}[a-z0-9]{3}\d{7}$/i.test(value) : type === 'barcode' && /^\d{12,14}$/.test(value))).map(([, value]) => value.toLowerCase()));
}
function overlap(a: Set<string>, b: Set<string>) { return [...a].some(id => b.has(id)); }
function conflicts(a: { external_ids?: [string, string][] }, b: { external_ids?: [string, string][] }, types: string[]) {
  return types.some(type => { const left = ids(a, type); const right = ids(b, type); return left.size && right.size && !overlap(left, right); });
}
function mappings(media: IdentityMedia) {
  // Instance identity, never a domain-only catalogue guess (local IDs may collide).
  return new Set([JSON.stringify([media.provider, media.item_id]), ...(media.provider_mappings ?? [])
    .filter(p => p.provider_instance && p.item_id).map(p => JSON.stringify([p.provider_instance, p.item_id]))]);
}
export function sameCatalogueItem(kind: Kind, a: IdentityMedia, b: IdentityMedia): boolean {
  const unique = kind === 'artist' ? ['musicbrainz_artistid'] : kind === 'album' ? ['musicbrainz_albumid'] : ['musicbrainz_recordingid', 'isrc'];
  if (conflicts(a, b, unique)) return false;
  if (kind !== 'artist' && !compatibleMetadata(kind, a, b)) return false;
  return overlap(mappings(a), mappings(b)) || unique.some(type => overlap(ids(a, type), ids(b, type)));
}
function compatibleMetadata(kind: Kind, a: IdentityMedia, b: IdentityMedia): boolean {
  if (kind !== 'artist') {
    // Strong IDs do not erase editions, clean/explicit variants or different album appearances.
    if (text(a.name) !== text(b.name) || text(a.version) !== text(b.version)) return false;
    if (a.metadata?.explicit != null && b.metadata?.explicit != null && a.metadata.explicit !== b.metadata.explicit) return false;
    if (kind === 'album' && ((a.year && b.year && a.year !== b.year) ||
      (a.album_type && b.album_type && a.album_type !== 'unknown' && b.album_type !== 'unknown' && a.album_type !== b.album_type))) return false;
    if ((a.artists ?? []).map(x => text(x.name)).join('\0') !== (b.artists ?? []).map(x => text(x.name)).join('\0')) return false;
    for (let i = 0; i < (a.artists?.length ?? 0); i++) {
      const left = ids(a.artists![i]!, 'musicbrainz_artistid'); const right = ids(b.artists![i]!, 'musicbrainz_artistid');
      if (left.size && right.size && !overlap(left, right)) return false;
    }
    if (kind === 'track') {
      if (a.duration && b.duration && Math.abs(a.duration - b.duration) > 3) return false;
      if (a.disc_number && b.disc_number && a.disc_number !== b.disc_number) return false;
      if (a.track_number && b.track_number && a.track_number !== b.track_number) return false;
      if (Boolean(a.album) !== Boolean(b.album)) return false;
      if (a.album && b.album && (text(a.album.name) !== text(b.album.name) || text(a.album.version ?? '') !== text(b.album.version ?? '') ||
        (a.album.year && b.album.year && a.album.year !== b.album.year) || conflicts(a.album, b.album, ['musicbrainz_albumid']))) return false;
    }
  }
  return true;
}

/** Complete-link grouping: an ambiguous bridge cannot join two conflicting identities. */
export function groupCatalogueItems<T extends IdentityMedia>(kind: Kind, items: T[]): T[][] {
  const groups: T[][] = [];
  const index = new Map<string, Set<T[]>>();
  const order = new Map<T[], number>();
  const types = kind === 'artist' ? ['musicbrainz_artistid'] : kind === 'album' ? ['musicbrainz_albumid'] : ['musicbrainz_recordingid', 'isrc'];
  let comparisons = 0;
  for (const item of items) {
    // Splitting choices is safe when evidence work is excessive; guessing a union is not.
    if (comparisons >= 20_000) { groups.push([item]); continue; }
    const keys = [...mappings(item)].map(key => `mapping:${key}`);
    for (const type of types) for (const id of ids(item, type)) keys.push(`${type}:${id}`);
    const candidates = new Set<T[]>();
    for (const key of keys) for (const candidate of index.get(key) ?? []) candidates.add(candidate);
    // Only compare groups sharing authoritative evidence; name collisions do not cause quadratic scans.
    let group = [...candidates].sort((a, b) => order.get(a)! - order.get(b)!)
      .find(members => members.every(member => ++comparisons <= 20_000 && sameCatalogueItem(kind, member, item)));
    if (group) group.push(item);
    else { group = [item]; order.set(group, groups.length); groups.push(group); }
    for (const key of keys) { if (!index.has(key)) index.set(key, new Set()); index.get(key)!.add(group); }
  }
  return groups;
}

/** Browse compatibility is not recording identity and never authorizes playback substitution. */
export function sameMetadataPresentation(kind: Kind, a: IdentityMedia, b: IdentityMedia, browse = false): boolean {
  if (!text(a.name) || text(a.name) !== text(b.name) || text(a.version) !== text(b.version)) return false;
  // Store barcodes and MusicBrainz release IDs can differ for regional/digital
  // products of the same album. Only browsing may combine those products, with
  // edition/year/artist/explicitness and release-group conflicts still guarded.
  // Strict matching and recording substitution retain all identity vetoes.
  const unique = kind === 'artist' ? ['musicbrainz_artistid'] : kind === 'album' ? browse ? ['musicbrainz_releasegroupid'] : ['musicbrainz_albumid', 'musicbrainz_releasegroupid', 'barcode']
    : ['musicbrainz_recordingid', 'musicbrainz_trackid', 'isrc', 'acoustid'];
  if (conflicts(a, b, unique) || !compatibleMetadata(kind, a, b)) return false;
  if (kind === 'track' && a.album && b.album && conflicts(a.album, b.album, ['musicbrainz_albumid', 'musicbrainz_releasegroupid', 'barcode'])) return false;
  if (kind === 'artist') return !a.artist_type || !b.artist_type || a.artist_type === 'unknown' || b.artist_type === 'unknown' || a.artist_type === b.artist_type;
  if (!a.artists?.length || !b.artists?.length || a.artists.some(artist => !text(artist.name))) return false;
  // Tracks without a meaningful duration/album do not have enough context for this display shortcut.
  return kind !== 'track' || Boolean(a.duration && b.duration && a.album && b.album && text(a.album.name) && text(b.album.name));
}

function metadataKey(kind: Kind, item: IdentityMedia): string {
  return JSON.stringify([text(item.name), text(item.version), kind === 'artist' ? [] : item.artists?.map(a => text(a.name)),
    kind === 'track' ? [item.album && text(item.album.name), text(item.album?.version ?? '')] : []]);
}

const recordingTypes = ['isrc', 'musicbrainz_recordingid'];
export function recordingIds(item: IdentityMedia): [string, string][] {
  return recordingTypes.flatMap(type => [...ids(item, type)].map(id => [type, id] as [string, string]));
}

/** Metadata only decides which incomplete listings merit a read. It never joins recordings. */
export function albumTrackCandidates<T extends IdentityMedia>(items: T[]): Map<T, T[]> {
  const slots = new Map<string, T[]>();
  const candidates = new Map<T, T[]>();
  const check = (item: T, other: T) => {
    if (!candidates.has(item)) candidates.set(item, []);
    candidates.get(item)!.push(other);
  };
  let comparisons = 0;
  for (const item of items) {
    if (!item.track_number) continue;
    const key = `${item.disc_number || 1}:${item.track_number}:${metadataKey('track', item)}`;
    const others = slots.get(key) ?? [];
    for (const other of others) {
      if (++comparisons > 20_000) return candidates;
      if (sameCatalogueItem('track', item, other) || !sameMetadataPresentation('track', item, other)) continue;
      // If neither listing has an ID, both need checking. With one identified
      // side, only look up its counterpart. Disjoint ID types need both reads.
      const left = recordingIds(item); const right = recordingIds(other);
      if (!left.length || right.length) check(item, other);
      if (!right.length || left.length) check(other, item);
    }
    others.push(item); slots.set(key, others);
  }
  return candidates;
}

function evidenceProfile(item: IdentityMedia): string {
  const external = (media: { external_ids?: [string, string][] }) => ['musicbrainz_artistid', 'musicbrainz_albumid', 'musicbrainz_releasegroupid', 'barcode', 'musicbrainz_recordingid', 'musicbrainz_trackid', 'isrc', 'acoustid']
    .map(type => [...ids(media, type)].sort());
  return JSON.stringify([external(item), item.year ?? null, item.album_type ?? 'unknown', item.artist_type ?? 'unknown',
    item.metadata?.explicit ?? null, item.disc_number ?? null, item.track_number ?? null, item.duration ?? null,
    item.artists?.map(external), item.album && [external(item.album), item.album.year ?? null]]);
}

/** A title can be both an album and its lead single. Compare each format separately
 * when they collide, keeping unclassified products apart only when ambiguous. */
function releaseBuckets<T extends IdentityMedia>(groups: T[][]): T[][][] {
  if (groups.length < 2) return [groups];
  const byType = new Map<string, T[][]>();
  for (const group of groups) {
    // An identity group can include missing types but never two conflicting known types.
    const type = group.find(item => item.album_type && item.album_type !== 'unknown')?.album_type ?? 'unknown';
    if (!byType.has(type)) byType.set(type, []);
    byType.get(type)!.push(group);
  }
  const knownTypes = byType.size - (byType.has('unknown') ? 1 : 0);
  return knownTypes > 1 ? [...byType.values()] : [groups];
}

export type CataloguePresentation<T> = { items: T[]; matchKind: 'identity' | 'metadata' };
/** Identity groups first, then compatible metadata buckets. Browse unions are
 * labelled metadata matches rather than recording identity evidence. */
export function presentCatalogueItems<T extends IdentityMedia>(kind: Kind, items: T[], browse = false): CataloguePresentation<T>[] {
  const identities = groupCatalogueItems(kind, items);
  const order = new Map(items.map((item, index) => [item, index]));
  const buckets = new Map<string, T[][]>();
  for (const group of identities) {
    const mappedUnion = !browse && group.length === 1 && group.some(item => {
      const sources = new Set(item.provider === 'library' ? [] : [JSON.stringify([item.provider, item.item_id])]);
      for (const mapping of item.provider_mappings ?? []) if (mapping.item_id && (mapping.provider_instance || mapping.provider_domain)) {
        const own = mapping.item_id === item.item_id && (mapping.provider_instance === item.provider || mapping.provider_domain === item.provider);
        sources.add(JSON.stringify(own ? [item.provider, item.item_id] : [mapping.provider_instance ?? mapping.provider_domain, mapping.item_id]));
      }
      return sources.size > 1;
    });
    // Browse rows may combine compatible provider copies with an existing library
    // union. Recording identity groups retain their stricter evidence boundary.
    const keys = new Set(group.map(item => metadataKey(kind, item)));
    const key = (browse || group.length === 1 && !mappedUnion) && keys.size === 1 ? [...keys][0]! : `identity:${order.get(group[0]!)}`;
    if (!buckets.has(key)) buckets.set(key, []); buckets.get(key)!.push(group);
  }
  const result: CataloguePresentation<T>[] = [];
  // Most browse buckets contain one release. Only build evidence profiles for
  // collisions, and reuse them if conflicting rows need a second grouping pass.
  const profiles = new Map<T, string>();
  const profileFor = (item: T) => {
    let profile = profiles.get(item);
    if (profile === undefined) {
      profile = evidenceProfile(browse && kind === 'album' ? { ...item,
        external_ids: item.external_ids?.filter(([type]) => type !== 'musicbrainz_albumid' && type !== 'barcode') } : item);
      profiles.set(item, profile);
    }
    return profile;
  };
  let comparisons = 0;
  const complete = (groups: T[][]) => {
    if (groups.length < 2) return true;
    // Bucket members share a normalized metadata key. Equal evidence profiles
    // need one comparison, not n², including multi-source library groups.
    const representatives = [...new Map(groups.flat().map(item => [profileFor(item), item])).values()];
    for (let i = 0; i < representatives.length; i++) {
      for (let j = i; j < representatives.length; j++) {
        if (++comparisons > 20_000 || !sameMetadataPresentation(kind, representatives[i]!, representatives[j]!, browse)) return false;
      }
    }
    return true;
  };
  const emit = (groups: T[][], verified = false) => {
    const members = groups.flat();
    if (groups.length > 1 && (browse || new Set(members.map(item => item.provider)).size > 1) && (verified || complete(groups))) {
      result.push({ items: members, matchKind: 'metadata' });
    } else for (const group of groups) result.push({ items: group, matchKind: 'identity' });
  };
  const combine = (groups: T[][]) => {
    if (complete(groups)) { emit(groups, true); return; }
    // An unknown bridge must not be assigned arbitrarily to one of two conflicting artists/editions.
    // Keep those known identities separate; only equally evidenced unknown matches may share a display row.
    const byProfile = new Map<string, T[][]>();
    for (const group of groups) {
      const key = JSON.stringify([...new Set(group.map(profileFor))].sort());
      if (!byProfile.has(key)) byProfile.set(key, []); byProfile.get(key)!.push(group);
    }
    for (const profile of byProfile.values()) emit(profile);
  };
  for (const groups of buckets.values()) {
    if (browse && kind === 'album') releaseBuckets(groups).forEach(combine);
    else combine(groups);
  }
  return result.sort((a, b) => Math.min(...a.items.map(item => order.get(item)!)) - Math.min(...b.items.map(item => order.get(item)!)));
}

/** One navigable artist/release row with all its provider references. Unlike a
 * recording match, browsing can use compatible names/editions without shared IDs.
 * Known conflicting identities and editions still remain separate. */
export function browseCatalogueItems<T extends IdentityMedia>(kind: 'artist' | 'album', items: T[]): CataloguePresentation<T>[] {
  return presentCatalogueItems(kind, items, true);
}
