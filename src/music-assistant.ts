import { createHash } from 'node:crypto';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { z } from 'zod';
import { AppError, type CatalogueTrack, type CatalogueArtist, type CatalogueAlbum, type CataloguePage, type ReleaseActions, type Track, type VolumeState } from './model.js';
import { albumTrackCandidates, browseCatalogueItems, groupCatalogueItems, recordingIds, sameCatalogueItem, sameMetadataPresentation, type IdentityMedia } from './catalogue-grouping.js';
import { matchesReference, recordingEvidenceSchema, sameRecordingEvidence, verifiedAlternative, type RecordingDescriptor, type RecordingReference } from './recording-identity.js';
import type { SavedSelection } from './preparations.js';
import { MusicAssistantTransport, listingCommands, type ArtworkData, type ArtworkSize } from './music-assistant-transport.js';
import { MusicAssistantEvents, type PlaybackEvent } from './music-assistant-events.js';
import { includeInSpeakerList, ma211Schema, playbackSchemaLabel, playbackTarget, supportsPlaybackSchema, supportsReadOnlySchema } from './music-assistant-policy.js';
import { UpstreamError } from './upstream-error.js';
import { background, budget, operation, operationSignal, remaining, requestPriority, waitForRead } from './operation.js';
import { BoundedCache } from './bounded-cache.js';
import { WorkQueue } from './serial.js';
import { reportedStreamInfoSchema } from './stream-info.js';
import { catalogueQuality, compareSources } from './source-quality.js';
export { musicAssistantUrl, maToken, isAllowedAddress, type ArtworkData, type ArtworkSize } from './music-assistant-transport.js';

export type Destination = { id: string; name: string; available: boolean };
export type ConnectionReport = {
  checkedAt: number; serverVersion: string; schemaVersion: number;
  docsAvailable: boolean; players: Destination[]; serverId?: string;
};
export interface InventoryReader {
  inspect(options?: { documentation?: boolean }): Promise<ConnectionReport>;
  close?(): void;
  subscribePlayback?(listener: (event: PlaybackEvent) => void): () => void;
  activeQueue(playerId: string): Promise<string>;
}
export interface CatalogueReader {
  search(query: string): Promise<CatalogueTrack[]>;
}
export interface MusicAssistantReader extends InventoryReader, CatalogueReader {}

const imageSchema = z.object({ proxy_id: z.string().regex(/^[a-f0-9]{64}$/).nullable().optional().catch(undefined), type: z.string().optional() });
const imageFields = { image: imageSchema.nullable().optional().catch(undefined),
  metadata: z.object({ images: z.array(imageSchema.nullable().catch(null)).max(50).nullish().transform(images => images?.filter(image => image !== null) ?? []), explicit: z.boolean().nullable().optional() }).optional().catch(undefined) };
const externalIds = z.array(z.tuple([z.string().max(100), z.string().max(500)])).max(100).default([]).catch([]);
const providerMappings = z.array(z.object({ available: z.boolean().default(true), item_id: z.string().min(1).max(2048).optional(), audio_format: catalogueQuality,
  provider_domain: z.string().min(1).max(200).optional(), provider_instance: z.string().min(1).max(200).optional() })).max(100).default([]);
const identityFields = { external_ids: externalIds, provider_mappings: providerMappings };
const artistSchema = z.object({ name: z.string().max(500), external_ids: externalIds, ...imageFields });
const searchTrackSchema = z.object({
  item_id: z.string().min(1).max(2048), provider: z.string().min(1).max(200),
  name: z.string().min(1).max(1000), uri: z.string().max(4096).nullable().optional(),
  version: z.string().max(500).default(''), media_type: z.literal('track').default('track'),
  duration: z.number().finite().nonnegative().optional(), is_playable: z.boolean().default(true),
  artists: z.array(artistSchema).max(100).default([]),
  // The album's own ID (an item mapping) lets a saved song's album be listed again.
  album: z.object({ name: z.string().max(1000), version: z.string().max(500).optional(), year: z.number().int().nullable().optional(), external_ids: externalIds,
    item_id: z.string().min(1).max(2048).optional().catch(undefined), provider: z.string().min(1).max(200).optional().catch(undefined), uri: z.string().max(4096).nullable().optional().catch(undefined), ...imageFields }).nullable().optional(), ...imageFields, ...identityFields,
  disc_number: z.number().int().nonnegative().optional(), track_number: z.number().int().nonnegative().optional(),
});
type ListedTrack = z.infer<typeof searchTrackSchema>;
type SourceMapping = Partial<ListedTrack['provider_mappings'][number]>;
function mapsSource(mapping: SourceMapping, source: RecordingReference) {
  return source.itemId === mapping.item_id && (source.provider === mapping.provider_instance || source.provider === mapping.provider_domain);
}
function referenceId(kind: MediaRef['kind'], provider: string, itemId: string, uri: string, version: string) {
  return `ma:${createHash('sha256').update(JSON.stringify([kind, provider, itemId, uri, version])).digest('hex')}`;
}
function sourceReference({ itemId, provider, uri, version, quality, available }: RecordingReference): RecordingReference {
  return { itemId, provider, uri, version, ...(quality && { quality }), ...(available === false && { available }) };
}

/** Keep the original URIs and per-source hints across saves. A canonical response
 * can supply additional concrete mappings, as well as refresh existing hints. */
function savedRecording(ref: RecordingDescriptor, media: z.infer<typeof recordingEvidenceSchema>, mappings: SourceMapping[]): RecordingDescriptor {
  const primary = sourceReference(ref);
  const alternatives = (ref.equivalents ?? []).map(sourceReference);
  for (const mapping of mappings) {
    const provider = mapping.provider_instance ?? mapping.provider_domain;
    if (!mapping.item_id || !provider) continue;
    let source = mapsSource(mapping, primary) ? primary : alternatives.find(other => mapsSource(mapping, other));
    if (!source) {
      if (alternatives.length >= 8) continue;
      source = { provider, itemId: mapping.item_id, uri: `${provider}://track/${mapping.item_id}`, version: media.version };
      alternatives.push(source);
    }
    if (mapping.audio_format) source.quality = mapping.audio_format;
    if (mapping.available === false) source.available = false;
  }
  return { ...primary, identity: recordingEvidenceSchema.parse(media),
    ...(alternatives.length ? { equivalents: alternatives } : {}) };
}
const mediaSchema = z.object({ item_id: z.string().min(1).max(2048), provider: z.string().min(1).max(200),
  name: z.string().min(1).max(1000), uri: z.string().max(4096).nullable().optional(), version: z.string().max(500).default(''), artist_type: z.string().max(100).optional(), ...imageFields, ...identityFields });
const albumSchema = mediaSchema.extend({ year: z.number().int().nullable().optional(), artists: searchTrackSchema.shape.artists,
  album_type: z.enum(['album', 'single', 'ep', 'live', 'compilation', 'soundtrack']).optional().catch(undefined) });
type Album = z.infer<typeof albumSchema>;
type ReleaseSource = { provider: string; itemId: string; offset: number };
type ReleaseListing = CataloguePage<Album> & { more?: ReleaseSource[]; library?: ReleaseSource };
type ReleasePage = CataloguePage<CatalogueAlbum> & ReleaseActions;
const releasePageSize = 50;
const releaseCacheSize = 8 * 1024 * 1024;
const releaseGroup = (album: Album) => album.external_ids.find(([type, id]) =>
  type === 'musicbrainz_releasegroupid' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id))?.[1]?.toLowerCase();
const product = (album: Album) => JSON.stringify([album.provider, album.item_id, album.version]);
const searchedAlbum = albumSchema.extend({ artists: z.array(artistSchema.extend({
  item_id: mediaSchema.shape.item_id.optional(), provider: mediaSchema.shape.provider.optional(),
  provider_mappings: providerMappings,
})).max(100) });
type MediaRef = RecordingReference & { kind: 'artist' | 'album' | 'track'; sourceLabel: string; artwork?: string; artistArtwork?: string; identity?: z.infer<typeof recordingEvidenceSchema>; artist?: IdentityMedia; mappings?: SourceMapping[] };
type BrowseGroup = { kind: MediaRef['kind']; sources: string[] };
const referenceLifetime = 12 * 60 * 60_000;
type Media = z.infer<typeof mediaSchema>;
// Bound whole listings, including the expansion of library rows into concrete sources.
const maxListingItems = 10_000;
const maxListingVariants = 2 * maxListingItems;
const artistSearchLimit = 30;
/** Read-only listings shared briefly by everyone; new library additions appear within this time. */
const listingLifetime = 5 * 60_000;
const blockingDetailBudgetMs = 3_000;
const progressiveDetailBudgetMs = 15_000;
const queueItemSchema = z.object({ queue_item_id: z.string(), media_item: z.union([searchTrackSchema,
  z.object({ media_type: z.enum(['radio', 'podcast_episode', 'audiobook', 'audio_source', 'sound_effect']) }).transform(() => null)]).nullable().optional(),
  streamdetails: z.object({ provider: z.string(), item_id: z.string(), audio_format: reportedStreamInfoSchema,
    stream_error: z.boolean().nullish() }).nullish() });
export const queueSchema = z.object({
  queue_id: z.string(), available: z.boolean(), items: z.number().int(), active: z.boolean(),
  state: z.enum(['playing', 'paused', 'idle', 'unknown']), ended: z.boolean(),
  repeat_mode: z.string(), autoplay_enabled: z.boolean(), shuffle_enabled: z.boolean(),
  is_dynamic: z.boolean().optional(),
  current_index: z.number().int().nonnegative().nullish(),
  index_in_buffer: z.number().int().nonnegative().nullish(),
  last_locked_index: z.number().int().nonnegative().nullish(),
  crossfade_enabled: z.boolean().optional(),
  current_item: queueItemSchema.nullable(),
  next_item: z.unknown().nullable(),
  elapsed_time: z.number().finite().nonnegative().optional(), elapsed_time_last_updated: z.number().finite().optional(),
  resume_pos: z.number().finite().nonnegative().optional(),
});
export type QueueSnapshot = z.infer<typeof queueSchema>;
type Command = 'players/all' | 'providers' | 'player_queues/get_active_queue' | 'music/search' | 'music/artists/artist_albums'
  | 'music/tracks/get_by_external_id' | 'music/albums/get_by_external_id' | 'music/artists/discography'
  | 'music/albums/album_tracks' | 'music/item_by_uri' | 'player_queues/items' | 'player_queues/autoplay'
  | 'player_queues/repeat' | 'player_queues/shuffle' | 'player_queues/play_media' | 'player_queues/stop' | 'player_queues/delete_item'
  | 'player_queues/pause' | 'player_queues/resume' | 'player_queues/seek' | 'player_queues/clear' | 'player_queues/get' | 'player_queues/transfer' | 'players/get' | 'players/cmd/volume_set' | 'players/cmd/group_volume';
const volumePlayerSchema = z.object({ player_id: z.string(), available: z.boolean(), type: z.string().default('player'),
  supported_features: z.array(z.string()).default([]), volume_control: z.string().default('none'),
  volume_level: z.number().int().min(0).max(100).nullable().default(null), group_volume: z.number().int().min(0).max(100).nullable().default(null),
  group_members: z.array(z.string()).default([]) });

/** Music Assistant domain mapping. Network policy is owned by the transport. */
export class MusicAssistantClient implements MusicAssistantReader {
  private events: MusicAssistantEvents;
  private schemaVersion?: number;
  // Keep a full artist → album → track path usable when navigating back.
  private references = new BoundedCache<MediaRef>(3 * maxListingVariants);
  private groups = new BoundedCache<BrowseGroup>(3 * maxListingItems, 3 * maxListingVariants);
  private imageCache = new BoundedCache<ArtworkData>(512, 20 * 1024 * 1024);
  private imageRequests = new Map<string, Promise<ArtworkData>>();
  /** Matches the transport's four artwork sockets, so a fetch's deadline starts when it is sent. */
  private imageLine = new WorkQueue(256, 4);
  private browseImages = new BoundedCache<{ image?: z.infer<typeof imageSchema> }>(128);
  private recordingDetails = new BoundedCache<string>(4096, 2 * 1024 * 1024);
  private detailReads = new WorkQueue(32, 2);
  /** Listings are the same for everyone in the room. Kept as JSON text: exact size, no shared objects. */
  private listings = new BoundedCache<string>(64, 16 * 1024 * 1024);
  private libraryArtists = new BoundedCache<string>(2048);
  private releasePages = new BoundedCache<string>(64, releaseCacheSize);
  private listingReads = new Map<string, { read: Promise<string>; controller: AbortController; callers: number }>();
  private prefetching = false;
  /** `cacheListings: false` reads every listing upstream and never prefetches (tests that count reads). */
  constructor(origin: string, private token: string, private timeoutMs = 8000,
    private transport: Pick<MusicAssistantTransport, 'read'> & Partial<Pick<MusicAssistantTransport, 'close'>> = new MusicAssistantTransport(origin, token, timeoutMs),
    private options: { cacheListings?: boolean } = {}) {
    this.events = new MusicAssistantEvents(origin, token);
  }

  close() {
    this.events.close();
    for (const shared of this.listingReads.values()) shared.controller.abort();
    this.listingReads.clear(); this.transport.close?.();
  }
  subscribePlayback(listener: (event: PlaybackEvent) => void) { return this.events.subscribe(listener); }
  private read(path: Parameters<MusicAssistantTransport['read']>[0], command?: Command, args = {}, binary = false) {
    remaining(Infinity);
    // Browsing back, or a second guest opening the same artist, reuses a recent listing.
    // Playback resolution always reads fresh availability.
    if (!command || !listingCommands.has(command) || requestPriority() === 'playback' || this.options.cacheListings === false) return this.transport.read(path, command, args, binary);
    const key = JSON.stringify([this.schemaVersion, command, args]); const cached = this.listings.get(key);
    if (cached !== undefined) return Promise.resolve(JSON.parse(cached) as unknown);
    const lifetime = Math.max(this.timeoutMs, requestPriority() === 'bulk' ? 30_000 : 12_000);
    return this.sharedRead(key, lifetime, async () => {
      const text = JSON.stringify(await this.transport.read(path, command, args, binary));
      if (!operationSignal()?.aborted) this.listings.set(key, text, { expires: Date.now() + listingLifetime, size: text.length });
      return text;
    });
  }
  /** MA 2.11 pages both listings at 500 by default. Ask for one beyond our
   * ceiling so an oversized result still fails validation instead of truncating.
   * MA 2.10 rejects the limit argument. */
  private async fullListing(command: 'music/artists/artist_albums' | 'music/albums/album_tracks', args: object) {
    const bounded = () => this.read('/api', command, { ...args, limit: maxListingItems + 1 });
    if (this.schemaVersion === ma211Schema) return bounded();
    const result = await this.read('/api', command, args);
    // A browse can beat the first inventory check after startup.
    if (Array.isArray(result) && result.length === 500) {
      if (this.schemaVersion === undefined) {
        const info = z.object({ schema_version: z.number().int() }).parse(await this.read('/info'));
        this.schemaVersion ??= info.schema_version;
      }
      if (this.schemaVersion === ma211Schema) return bounded();
    }
    return result;
  }
  private sharedRead(key: string, lifetime: number, load: () => Promise<string>) {
    let shared = this.listingReads.get(key);
    if (!shared) {
      if (this.listingReads.size >= 64) return Promise.reject(new AppError(429, 'Too many pending catalogue reads. Try again shortly.'));
      // Each caller keeps its own deadline. The shared read has a separate bounded lifetime
      // and is cancelled only after the last caller (including a prefetch) leaves.
      const controller = new AbortController();
      const read = background(() => operation('catalogue-read', load, lifetime, controller.signal));
      shared = { read, controller, callers: 0 }; this.listingReads.set(key, shared);
      const clear = () => { if (this.listingReads.get(key)?.read === read) this.listingReads.delete(key); };
      void read.then(clear, clear);
    }
    const current = shared; current.callers++;
    return waitForRead(current.read).then(text => JSON.parse(text) as unknown).finally(() => {
      if (--current.callers === 0 && this.listingReads.get(key) === current) {
        this.listingReads.delete(key); current.controller.abort();
      }
    });
  }
  private redact(value: string): string { return value.replaceAll(this.token, '[redacted]'); }
  private image(media: { image?: z.infer<typeof imageSchema> | null; metadata?: { images: z.infer<typeof imageSchema>[] } } | null | undefined): string | undefined {
    const images = [media?.image, ...(media?.metadata?.images ?? [])].filter(i => i?.proxy_id);
    const id = (images.find(i => i?.type === 'thumb') ?? images[0])?.proxy_id;
    return id && !id.includes(this.token) ? `image:${id}` : undefined;
  }
  async artwork(id: string, size: ArtworkSize = 512): Promise<ArtworkData> {
    if (!/^image:[a-f0-9]{64}$/.test(id)) throw new AppError(404, 'Artwork unavailable.');
    const key = `${id}:${size}`;
    for (;;) {
      const cached = this.imageCache.get(key); if (cached) return cached;
      let request = this.imageRequests.get(key);
      if (!request) {
        // HTTP/2 browsers ask for a whole page of thumbnails at once. They wait in
        // line; a waiting fetch is dropped when the browser that queued it leaves.
        // A started fetch finishes outside that request, so its result is shared and cached.
        const queued = this.imageLine.run(() => background(async () => {
          // Photographic artwork is much smaller as JPEG, including list thumbnails.
          const data = await this.read(`/imageproxy/${id.slice(6)}?size=${size}&fmt=jpeg`, undefined, {}, true) as ArtworkData;
          this.imageCache.set(key, data, { expires: Date.now() + 60 * 60_000, size: data.body.length });
          return data;
        }), 'artwork');
        request = queued; this.imageRequests.set(key, queued);
        const clear = () => { if (this.imageRequests.get(key) === queued) this.imageRequests.delete(key); };
        void queued.then(clear, clear);
      }
      try { return await waitForRead(request); }
      catch (error) {
        // Another viewer left before this shared fetch started; queue it again for this one.
        if (error instanceof AppError && error.status === 499 && !operationSignal()?.aborted) continue;
        throw error;
      }
    }
  }
  private remember(kind: MediaRef['kind'], media: z.infer<typeof mediaSchema>, artistArtwork?: string): string {
    const uri = media.uri || `${media.provider}://${kind}/${media.item_id}`;
    const id = referenceId(kind, media.provider, media.item_id, uri, media.version);
    const previous = this.references.get(id);
    this.references.set(id, { kind, itemId: media.item_id, provider: media.provider, sourceLabel: this.sourceName(media), uri, version: media.version,
      artwork: this.image(media) ?? previous?.artwork, artistArtwork: artistArtwork ?? previous?.artistArtwork,
      ...(kind === 'artist' ? { artist: { name: media.name, provider: media.provider, item_id: media.item_id, version: media.version,
        external_ids: media.external_ids, provider_mappings: media.provider_mappings } } : {}),
      ...(kind === 'track' ? { identity: recordingEvidenceSchema.parse(media) } : {}) }, { expires: Date.now() + referenceLifetime });
    return id;
  }
  private reference(id: string, kind: MediaRef['kind']): MediaRef {
    if (kind === 'track' && (id.startsWith('group:') || id.startsWith('display:'))) throw new AppError(422, 'Choose an exact music source before saving or playing this track.');
    const ref = this.references.get(id);
    if (!ref || ref.kind !== kind) throw new AppError(409, 'This catalogue result expired. Search or browse again.');
    return ref;
  }
  private rememberGroup(kind: MediaRef['kind'], sourceIds: string[]): string {
    const id = `group:${createHash('sha256').update(JSON.stringify([kind, [...sourceIds].sort()])).digest('hex')}`;
    this.groups.set(id, { kind, sources: sourceIds }, { expires: Date.now() + referenceLifetime, size: sourceIds.length });
    return id;
  }
  private group(id: string, kind: MediaRef['kind'], expired: string): MediaRef[] {
    const group = this.groups.get(id);
    if (!group || group.kind !== kind) throw new AppError(409, expired);
    return group.sources.map(source => this.reference(source, kind));
  }
  private browseSources(id: string, kind: 'artist' | 'album'): MediaRef[] {
    if (id.startsWith('display:')) throw new AppError(422, 'These results may represent different versions. Choose a source before browsing.');
    if (!id.startsWith('group:')) return [this.reference(id, kind)];
    return this.group(id, kind, 'This catalogue result expired. Search or browse again.');
  }
  private sourceName(media: Media): string {
    const mapped = media.provider_mappings.find(p => p.item_id === media.item_id &&
      (p.provider_instance === media.provider || p.provider_domain === media.provider))?.provider_domain;
    const publicDomains = ['spotify', 'tidal', 'filesystem', 'filesystem_local', 'filesystem_smb', 'qobuz', 'deezer',
      'apple_music', 'ytmusic', 'youtube_music', 'plex', 'subsonic', 'jellyfin', 'builtin', 'library'];
    const domain = mapped ?? (publicDomains.includes(media.provider) ? media.provider : '');
    // Domains are public service labels; instance IDs/account names/URIs are not.
    return /^[a-z][a-z0-9_]{0,39}$/.test(domain) ? this.redact(domain) : 'Music source';
  }
  private variants<T extends Media>(media: T): T[] {
    const own = media.provider_mappings.find(p => p.item_id === media.item_id &&
      (p.provider_instance === media.provider || p.provider_domain === media.provider));
    const others = media.provider_mappings.filter(p => p !== own && p.item_id && (p.provider_instance || p.provider_domain));
    // Retain concrete mappings for transparent resolution, including songs saved in playlists.
    const result = media.provider === 'library' && others.length ? [] : [media];
    for (const mapping of others) {
      const provider = mapping.provider_instance ?? mapping.provider_domain!;
      result.push({ ...media, provider, item_id: mapping.item_id!, uri: undefined, provider_mappings: [mapping] });
    }
    return result;
  }
  private async enrichArtwork<T extends Media>(kind: 'artist' | 'album', groups: T[][]) {
    // Search and browse can return lightweight items. Read full metadata only for
    // rows still missing artwork, without delaying an entire catalogue indefinitely.
    const deadline = Date.now() + 1500;
    let reads = 0; let next = 0;
    await Promise.all([0, 1].map(async () => {
      while (next < groups.length) {
        const group = groups[next++]!;
        if (group.some(item => this.image(item))) continue;
        for (const item of group) {
          const uri = item.uri || `${item.provider}://${kind}/${item.item_id}`;
          let cached = this.browseImages.get(uri);
          if (!cached) {
            if (reads >= 8 || Date.now() >= deadline) break;
            reads++;
            let image: z.infer<typeof imageSchema> | undefined;
            try {
              const raw = await budget(deadline - Date.now(), () => this.read('/api', 'music/item_by_uri', { uri, allow_update_metadata: false }));
              const full = kind === 'artist' ? mediaSchema.extend({ media_type: z.literal('artist') }).parse(raw)
                : albumSchema.extend({ media_type: z.literal('album') }).parse(raw);
              if (sameCatalogueItem(kind, item, full)) {
                const id = this.image(full);
                if (id) image = { proxy_id: id.slice(6), type: 'thumb' };
              }
            } catch { /* Optional metadata must not hide usable search results. */ }
            cached = { image }; this.browseImages.set(uri, cached, { expires: Date.now() + 60_000 });
          }
          if (cached.image) { item.image = cached.image; break; }
        }
      }
    }));
  }
  private async grouped<T extends Media, R extends { id: string; provider: string; artwork?: string; artistArtwork?: string }>(kind: MediaRef['kind'], items: T[], convert: (item: T) => R, maxVariants = maxListingVariants): Promise<R[]> {
    let count = 0;
    const groups = kind === 'track' ? groupCatalogueItems(kind, items).map(items => ({ items, matchKind: 'identity' as const }))
      : browseCatalogueItems(kind, items);
    if (kind !== 'track') await this.enrichArtwork(kind, groups.map(group => group.items));
    remaining(Infinity);
    return groups.map(({ items: group, matchKind }) => {
      const variants = new Map<string, R>();
      // Prefer real provider rows to metadata inherited from a library mapping.
      const real = new Map<string, T>();
      const key = (provider: string, itemId: string) => JSON.stringify([provider, itemId]);
      for (const item of group.filter(item => item.provider !== 'library' && item.uri)) {
        real.set(key(item.provider, item.item_id), item);
        for (const mapping of item.provider_mappings) if (mapping.item_id === item.item_id && mapping.provider_instance &&
          (mapping.provider_instance === item.provider || mapping.provider_domain === item.provider)) real.set(key(mapping.provider_instance, item.item_id), item);
      }
      const candidates = new Map<string, T>();
      for (const original of group) for (const variant of this.variants(original)) {
        const item = variant.uri ? variant : real.get(key(variant.provider, variant.item_id)) ?? variant;
        candidates.set(JSON.stringify([item.provider, item.item_id, item.uri ?? `${item.provider}://${kind}/${item.item_id}`, item.version]), item);
      }
      const raw = [...candidates.values()].sort((a, b) => a.provider.localeCompare(b.provider) || a.item_id.localeCompare(b.item_id));
      for (const item of raw) {
        const source = convert(item);
        if (!variants.has(source.id)) {
          if (++count > maxVariants) throw new AppError(502, 'Music Assistant returned too many source choices. Narrow your search.');
          variants.set(source.id, source);
        }
      }
      const sources = [...variants.values()].sort((a, b) => a.provider.localeCompare(b.provider) || a.id.localeCompare(b.id));
      const first = { ...sources[0]!, artwork: sources.find(source => source.artwork)?.artwork ?? group.map(item => this.image(item)).find(Boolean),
        artistArtwork: sources.find(source => source.artistArtwork)?.artistArtwork };
      const sourceIds = sources.map(x => x.id);
      const result = sources.length === 1 ? first : { ...first, id: this.rememberGroup(kind, sourceIds),
        provider: [...new Set(sources.map(x => x.provider))].join(' + '), sources, matchKind,
        ...('available' in first ? { available: sources.some(source => 'available' in source && source.available === true) } : {}) };
      if (kind === 'artist' && this.schemaVersion === ma211Schema) {
        // variants() expands library artists to their provider copies. Retain the
        // library identity privately for the library-only discography command.
        const library = group.filter(item => item.provider === 'library');
        if (library.length === 1) this.libraryArtists.set(result.id, library[0]!.item_id, { expires: Date.now() + referenceLifetime });
        else this.libraryArtists.delete(result.id);
      }
      return result;
    });
  }
  private async browseMany<T>(id: string, kind: 'artist' | 'album', load: (ref: MediaRef) => Promise<T[]>): Promise<CataloguePage<T>> {
    const sources = this.browseSources(id, kind);
    const items: T[] = []; const failures: string[] = []; let succeeded = 0;
    // Visit every source with at most two upstream requests at once.
    const results: PromiseSettledResult<T[]>[] = []; let next = 0; let total = 0;
    await Promise.all([0, 1].map(async () => {
      while (next < sources.length && total <= maxListingItems) {
        const index = next++;
        try {
          const value = await load(sources[index]!);
          total += value.length;
          results[index] = { status: 'fulfilled', value };
        }
        catch (reason) {
          results[index] = { status: 'rejected', reason };
          // Finish both workers before propagating the caller's cancellation/deadline.
          try { remaining(Infinity); } catch { return; }
        }
      }
    }));
    remaining(Infinity);
    if (total > maxListingItems) throw new AppError(502, 'Music Assistant returned an oversized catalogue listing.');
    // Preserve source/album order even when a later provider finishes first.
    for (let i = 0; i < results.length; i++) {
      const result = results[i]!;
      if (result.status === 'fulfilled') { succeeded++; items.push(...result.value); }
      else failures.push(sources[i]!.sourceLabel);
    }
    if (!succeeded) throw new AppError(502, 'None of the selected music sources could be loaded. Try again or check Music Assistant.');
    const notices: string[] = [];
    if (failures.length) notices.push(`Could not load ${[...new Set(failures)].join(', ')} (${failures.length} source${failures.length === 1 ? '' : 's'}). Results are incomplete; try again later.`);
    return { items, ...(notices.length ? { notices } : {}) };
  }
  private track(media: z.infer<typeof searchTrackSchema>): CatalogueTrack {
    const artistArtwork = this.image(media.artists[0]);
    const id = this.remember('track', media, artistArtwork); const ref = this.references.get(id)!;
    ref.artwork = this.image(media) ?? this.image(media.album) ?? ref.artwork;
    const ownMapping = media.provider_mappings.filter(p => mapsSource(p, ref));
    ref.available = media.is_playable && (ownMapping.length ? ownMapping : media.provider_mappings).some(p => p.available);
    ref.quality = ownMapping.find(p => p.available && p.audio_format)?.audio_format ?? ownMapping.find(p => p.audio_format)?.audio_format;
    if (ownMapping.length < media.provider_mappings.length) ref.mappings = media.provider_mappings;
    return { id, title: this.redact(media.name),
      artist: this.redact(media.artists.map(a => a.name).filter(Boolean).join(', ') || 'Unknown artist'),
      album: this.redact(media.album?.name ?? ''), version: this.redact(media.version), provider: this.sourceName(media),
      duration: media.duration && media.duration > 0 ? media.duration : null,
      available: ref.available, artwork: ref.artwork, artistArtwork: ref.artistArtwork };
  }
  /** Unexpected response shapes become one sanitized, version-compatibility error. */
  private async compatible<T>(message: string, work: () => Promise<T>): Promise<T> {
    try { return await work(); }
    catch (error) { throw error instanceof AppError ? error : new AppError(502, message); }
  }
  async inspect(options: { documentation?: boolean } = {}): Promise<ConnectionReport> {
    return this.compatible('Music Assistant returned an incompatible response. Check for app updates; if the problem persists, report the app and Music Assistant versions.', async () => {
      const info = z.object({ server_id: z.string().min(1).max(200).optional(), server_version: z.string().max(80), schema_version: z.number().int(), min_supported_schema_version: z.number().int() }).parse(await this.read('/info'));
      if (!supportsReadOnlySchema(info.schema_version, info.min_supported_schema_version)) throw new AppError(422, 'This Music Assistant API schema is not supported by the read-only setup check. Update the app or server.');
      // HTTP /api returns the command result directly, not the WebSocket result envelope.
      const players = z.array(z.object({ player_id: z.string().min(1).max(500), name: z.string().min(1).max(200), available: z.boolean(), type: z.string().optional() })).max(500)
        .parse(await this.read('/api', 'players/all'))
        .filter(p => includeInSpeakerList(info.schema_version, p.type))
        .map(p => {
          if (p.player_id.includes(this.token)) throw new AppError(502, 'Music Assistant returned an invalid destination identifier.');
          return { id: p.player_id, name: this.redact(p.name), available: p.available };
        });
      this.schemaVersion = info.schema_version;
      let docsAvailable = false;
      if (options.documentation !== false) {
        try { await this.read('/api-docs'); docsAvailable = true; } catch { /* Read-only authentication still succeeded. */ }
      }
      return { checkedAt: Date.now(), serverVersion: this.redact(info.server_version), schemaVersion: info.schema_version, docsAvailable, players,
        ...(info.server_id && !info.server_id.includes(this.token) ? { serverId: info.server_id } : {}) };
    });
  }
  async activeQueue(playerId: string): Promise<string> {
    return this.compatible('The speaker’s queue could not be read. Check Music Assistant and the app’s version compatibility.', async () => {
      const result = await this.read('/api', 'player_queues/get_active_queue', { player_id: playerId });
      if (!result) throw new AppError(422, 'This destination has no active Music Assistant queue. Configure it in Music Assistant and check again.');
      const queue = z.object({ queue_id: z.string().min(1).max(500), available: z.boolean().optional() }).parse(result);
      if (queue.available === false) throw new AppError(422, 'The speaker’s Music Assistant queue is unavailable. Check that speaker and try again.');
      return queue.queue_id;
    });
  }
  /** `providers` limits the search to some sources ("library" and service domains); `limit` is per service.
   * Spotify answers 10 results per request, so a limit of 10 costs one request against its rate limit. */
  async search(query: string, options: { providers?: string[]; limit?: number } = {}): Promise<CatalogueTrack[]> {
    return this.compatible('Music Assistant returned an incompatible search response. Check its music sources and version compatibility.', async () => {
      // Verified against the deployment's generated music/search documentation.
      // Omitting providers searches the library and all connected sources, not playlists.
      const result = z.object({ tracks: z.array(searchTrackSchema).max(500) }).parse(await this.read('/api', 'music/search', {
        search_query: query, media_types: ['track'], limit: options.limit ?? 20, ...(options.providers ? { providers: options.providers } : {}),
      }));
      return this.grouped('track', result.tracks, track => this.track(track), 1000);
    });
  }
  /** Domains of the connected music services, such as "spotify" and "tidal". */
  async musicProviders(): Promise<string[]> {
    return this.compatible('Music Assistant returned an incompatible provider list.', async () => {
      const providers = z.array(z.object({ domain: z.string().max(200), type: z.string().max(100).optional(), available: z.boolean().optional() }))
        .max(500).parse(await this.read('/api', 'providers', {}));
      // "builtin" only plays plain URLs; it has no catalogue to search.
      return [...new Set(providers.filter(item => (item.type ?? 'music') === 'music' && item.available !== false && item.domain !== 'builtin').map(item => item.domain))];
    });
  }
  /** A saved descriptor for a track Music Assistant listed moments ago (search or album tracks), built from
   * that answer instead of asking again. Playback still resolves and verifies the exact recording. */
  listedRecording(track: CatalogueTrack, preferLossless = true): Omit<Extract<SavedSelection, { source: 'music-assistant' }>, 'source' | 'sourceBindingId'> {
    const ref = this.recording(track.id, preferLossless); const identity = ref.identity;
    if (!identity) throw new AppError(422, 'This result has no exact recording identity. Search for it again.');
    if (JSON.stringify([ref, identity]).includes(this.token)) throw new AppError(502, 'The source returned an invalid recording identity.');
    return { recording: savedRecording(ref, identity, ref.mappings ?? []),
      metadata: { title: track.title, artist: track.artist, album: track.album, version: ref.version, provider: ref.sourceLabel ?? track.provider, duration: track.duration,
        artworkId: ref.artwork ?? track.artwork, artistArtworkId: ref.artistArtwork ?? track.artistArtwork } };
  }
  async artists(query: string): Promise<CataloguePage<CatalogueArtist>> {
    return this.compatible('Music Assistant returned an incompatible artist response.', async () => {
      const { artists } = z.object({ artists: z.array(mediaSchema).max(maxListingItems) }).parse(await this.read('/api', 'music/search', {
        search_query: query, media_types: ['artist'], limit: artistSearchLimit,
      }));
      const items = await this.grouped('artist', artists.slice(0, artistSearchLimit), a => ({
        id: this.remember('artist', a), name: this.redact(a.name), provider: this.sourceName(a), artwork: this.image(a),
      }));
      this.prefetchAlbums(query, items[0]);
      return { items };
    });
  }
  /** An exact-name top result is the likely next tap: load its albums into the listing
   * cache in the background. One at a time, local network only, failures ignored. */
  private prefetchAlbums(query: string, top?: CatalogueArtist) {
    if (!top || this.prefetching || this.options.cacheListings === false || top.name.trim().localeCompare(query.trim(), undefined, { sensitivity: 'base' }) !== 0) return;
    this.prefetching = true;
    void background(() => this.albums(top.id)).catch(() => {}).finally(() => { this.prefetching = false; });
  }
  /** Artist listings can stop at 100 releases. Search once per artist, not once per source.
   * A matching name alone is never enough to bring a search result into this catalogue. */
  private async searchAlbums(artists: IdentityMedia[]): Promise<Album[]> {
    const { albums } = z.object({ albums: z.array(z.unknown()).max(maxListingItems) }).parse(await this.read('/api', 'music/search', {
      search_query: artists[0]!.name.trim(), media_types: ['album'], limit: 30,
    }));
    const verified: Album[] = [];
    for (const raw of albums.slice(0, 30)) {
      const parsed = searchedAlbum.safeParse(raw);
      if (!parsed.success) continue;
      const album = parsed.data;
      if (album.artists.some(credit => artists.some(artist => sameCatalogueItem('artist', artist, {
        ...credit, item_id: credit.item_id ?? '', provider: credit.provider ?? '', version: '',
      })))) verified.push(album);
    }
    return verified;
  }
  private async releaseBatch(source: ReleaseSource) {
    const library = source.provider === 'library';
    const raw = await this.read('/api', library ? 'music/artists/discography' : 'music/artists/artist_albums', {
      item_id: source.itemId, provider_instance_id_or_domain: source.provider, offset: source.offset, limit: releasePageSize,
      ...(!library && { sort_field: 'release_date', sort_direction: 'desc' }),
    });
    return z.array(albumSchema).max(releasePageSize).parse(raw);
  }
  private async artistReleases(artistId: string): Promise<ReleaseListing> {
    const artists = this.browseSources(artistId, 'artist').map(ref => ref.artist!);
    const key = `releases:${this.schemaVersion}:${artistId}`;
    const cache = this.options.cacheListings !== false && requestPriority() !== 'playback';
    const cached = cache && this.listings.get(key);
    if (cached) return JSON.parse(cached);
    const more: ReleaseSource[] = [];
    const [listing, search] = await Promise.allSettled([
      this.browseMany(artistId, 'artist', async ref => {
        // Keep the full initial listing, including pages MA may already have cached.
        // In 2.11.0 only Deezer can extend it, and only with this exact ordering.
        const paged = this.schemaVersion === ma211Schema && ref.sourceLabel === 'deezer';
        const albums = z.array(albumSchema).max(maxListingItems).parse(await this.fullListing('music/artists/artist_albums', {
          item_id: ref.itemId, provider_instance_id_or_domain: ref.provider,
          ...(paged && { sort_field: 'release_date', sort_direction: 'desc' }),
        }));
        if (paged && albums.length >= releasePageSize) more.push({ itemId: ref.itemId, provider: ref.provider, offset: albums.length });
        return albums;
      }),
      this.searchAlbums(artists),
    ]);
    remaining(Infinity);
    if (listing.status === 'rejected') {
      if (search.status === 'rejected' || !search.value.length) throw listing.reason;
      return { items: search.value, notices: ['The artist listing was unavailable. Showing verified album search results only.'] };
    }
    const page: ReleaseListing = listing.value;
    if (more.length) page.more = more.sort((a, b) => a.provider.localeCompare(b.provider));
    if (search.status === 'rejected') {
      (page.notices ??= []).push('Additional albums could not be checked. Results may be incomplete.');
      return page;
    }
    // Prefer the direct listing for identical products. Cross-provider grouping follows below.
    const known = new Set(page.items.map(product));
    for (const album of search.value) {
      const id = product(album);
      if (known.has(id)) continue;
      if (page.items.length >= maxListingItems) {
        (page.notices ??= []).push('This artist has more releases than can be displayed.');
        break;
      }
      page.items.push(album); known.add(id);
    }
    // Cache unsealed rows, so every browse still refreshes the private source references.
    if (cache && !page.notices) {
      const text = JSON.stringify(page);
      this.listings.set(key, text, { expires: Date.now() + listingLifetime, size: text.length });
    }
    return page;
  }
  async albums(artistId: string): Promise<ReleasePage> {
    return this.compatible('Music Assistant returned an incompatible album response.', async () => {
      const page = await this.artistReleases(artistId);
      const library = this.schemaVersion === ma211Schema && this.libraryArtists.get(artistId);
      if (library) page.library = { itemId: library, provider: 'library', offset: 0 };
      return this.presentReleases(page);
    });
  }
  async extendReleases(key: string, kind: 'more-releases' | 'discography'): Promise<ReleasePage> {
    return this.compatible('Music Assistant could not load additional releases.', async () => {
      const snapshot = this.schemaVersion === ma211Schema && this.releasePages.get(key);
      if (!snapshot) throw new AppError(409, 'This release list expired. Reopen the artist to refresh it.');
      const page: ReleaseListing = JSON.parse(snapshot);
      const source = kind === 'discography' ? page.library : page.more?.shift();
      if (!source) throw new AppError(409, 'Reopen the artist to check for additional releases.');
      const albums = await this.releaseBatch(source);
      // Paging offsets count ungrouped rows, including duplicates and items
      // already discovered through the supplementary album search.
      source.offset += albums.length;
      const more = albums.length === releasePageSize && source.offset < maxListingItems;
      if (kind === 'discography') {
        if (!more) delete page.library;
      } else if (more) page.more!.push(source);
      const known = new Set(page.items.map(product));
      for (const album of albums) {
        if (known.has(product(album))) continue;
        if (page.items.length >= maxListingItems) {
          (page.notices ??= []).push('This artist has more releases than can be displayed.');
          delete page.more; delete page.library; break;
        }
        page.items.push(album); known.add(product(album));
      }
      const result = await this.presentReleases(page);
      if (!albums.length) (result.notices ??= []).push(kind === 'discography'
        ? 'MusicBrainz returned no further releases for this artist.' : 'No further releases were returned by this service.');
      return result;
    });
  }
  private async presentReleases(page: ReleaseListing): Promise<ReleasePage> {
    const external = this.schemaVersion === ma211Schema ? page.items.filter(a => a.provider === 'external') : [];
    const direct = external.length ? page.items.filter(a => a.provider !== 'external') : page.items;
    const items: CatalogueAlbum[] = await this.grouped('album', direct, a => ({ id: this.remember('album', a, this.image(a.artists[0])), name: this.redact(a.name),
      artist: this.redact(a.artists.map(x => x.name).join(', ')), provider: this.sourceName(a), version: this.redact(a.version), year: a.year ?? null,
      releaseType: a.album_type, artwork: this.image(a), artistArtwork: this.image(a.artists[0]) }));
    // A merged release can have a year on only one provider copy. Unknown years
    // come last; equal years retain their stable catalogue order.
    for (const item of items) {
      item.year = [item, ...(item.sources ?? [])].find(source => source.year !== null && source.year > 0)?.year ?? null;
      item.releaseType ??= item.sources?.find(source => source.releaseType)?.releaseType;
    }
    // MusicBrainz placeholders are neither playable editions nor confirmed
    // provider mappings. Do not fetch them for artwork or expand their links.
    if (external.length) {
      const groups = new Set(direct.map(releaseGroup));
      for (const album of external) {
        const group = releaseGroup(album);
        if (!group || groups.has(group) || album.item_id.toLowerCase() !== `musicbrainz_releasegroupid:${group}`) continue;
        groups.add(group);
        items.push({ id: this.remember('album', album), name: this.redact(album.name), artist: this.redact(album.artists.map(a => a.name).join(', ')),
          provider: 'MusicBrainz', checkAvailability: true, year: album.year ?? null, version: this.redact(album.version),
          releaseType: album.album_type, artwork: this.image(album) });
      }
    }
    items.sort((a, b) => (b.year ?? 0) - (a.year ?? 0));
    const result: ReleasePage = { items, ...(page.notices && { notices: page.notices }) };
    if (page.more?.length || page.library) {
      const text = JSON.stringify(page);
      if (page.items.length >= maxListingItems || text.length > releaseCacheSize) {
        (result.notices ??= []).push('This artist has more releases than can be displayed.');
      } else {
        const key = createHash('sha256').update(text).digest('hex');
        this.releasePages.set(key, text, { size: text.length, expires: Date.now() + listingLifetime });
        if (page.more?.length) result.nextReleases = key;
        if (page.library) result.discography = key;
      }
    }
    return result;
  }
  /** Show the first non-empty source while the same request finishes the union.
   * A cached result can finish in this turn without sending a redundant preview. */
  async tracks(albumId: string, preview?: (tracks: CatalogueTrack[]) => void): Promise<CataloguePage<CatalogueTrack>> {
    if (!preview || !albumId.startsWith('group:')) return this.albumTracks(albumId);
    let ready!: (items: ListedTrack[]) => void;
    const first = new Promise<ListedTrack[]>(resolve => { ready = resolve; });
    const complete = this.albumTracks(albumId, ready);
    const result = await Promise.race([complete, first.then(items => nextTurn(items))]);
    if (Array.isArray(result)) {
      remaining(Infinity);
      preview(await this.grouped('track', result, t => this.track(t)));
    }
    return complete;
  }
  private async albumTracks(albumId: string, ready?: (items: ListedTrack[]) => void): Promise<CataloguePage<CatalogueTrack>> {
    return this.compatible('Music Assistant returned an incompatible album-track response.', async () => {
      if (!albumId.startsWith('group:')) {
        const ref = this.reference(albumId, 'album');
        if (ref.provider === 'external' && ref.itemId.startsWith('musicbrainz_releasegroupid:')) {
          const [type, id] = ref.itemId.split(':');
          if (this.schemaVersion !== ma211Schema || type !== 'musicbrainz_releasegroupid' || !id) throw new AppError(422, 'This release cannot be checked.');
          const raw = await this.read('/api', 'music/albums/get_by_external_id', { external_id_type: type, external_id: id });
          const album = raw ? albumSchema.extend({ is_playable: z.boolean().optional() }).parse(raw) : undefined;
          if (!album || album.provider === 'external' || album.is_playable === false || releaseGroup(album) !== id.toLowerCase()) {
            throw new AppError(404, 'This MusicBrainz release could not be verified on your music services.');
          }
          albumId = this.remember('album', album);
        }
      }
      const page = await this.browseMany(albumId, 'album', async ref => {
        const result = z.array(searchTrackSchema).max(maxListingItems).parse(await this.fullListing('music/albums/album_tracks', {
          item_id: ref.itemId, provider_instance_id_or_domain: ref.provider, in_library_only: false,
        }));
        for (const t of result) {
          const item = this.track(t); const trackRef = this.references.get(item.id)!;
          trackRef.artwork ??= ref.artwork; trackRef.artistArtwork ??= ref.artistArtwork;
        }
        if (result.length) ready?.(result);
        return result;
      });
      if (albumId.startsWith('group:')) {
        // With a usable first listing, slow checks needn't force a premature
        // replacement containing unverified copies of the remaining tracks.
        const complete = await this.enrichAlbumTracks(page.items, ready ? progressiveDetailBudgetMs : blockingDetailBudgetMs);
        if (!complete) (page.notices ??= []).push('Some recordings could not be checked. Songs may appear more than once. Reopen the album to try again.');
      }
      return { ...page, items: await this.grouped('track', page.items, t => this.track(t)) }; // First source order, including discs; unmatched tracks follow.
    });
  }
  /** Some services omit ISRCs on album listings but include them on the individual track.
   * Keep the original album order, mappings and availability. Only borrow verified IDs. */
  private async enrichAlbumTracks(items: ListedTrack[], budgetMs: number) {
    const candidates = albumTrackCandidates(items);
    const pending = candidates.keys();
    const details = new Map<ListedTrack, IdentityMedia>();
    // Leave time to group and return the listing even near the request deadline.
    const deadline = performance.now() + Math.min(budgetMs, remaining(Infinity) - 250);
    let reads = 0; let complete = true;
    await Promise.all([0, 1].map(async () => {
      for (const item of pending) {
        remaining(Infinity);
        const uri = item.uri || `${item.provider}://track/${item.item_id}`;
        const key = JSON.stringify(['recording', item.provider, item.item_id, item.version, uri]);
        let detail: IdentityMedia;
        const cached = this.options.cacheListings !== false && this.recordingDetails.get(key);
        if (cached) detail = JSON.parse(cached);
        else {
          const ms = deadline - performance.now();
          if (ms <= 0 || reads >= 32) { complete = false; continue; }
          reads++;
          try {
            // A short blocking caller may start a read that a progressive
            // caller joins. Each wait expires independently; the last one
            // to leave cancels the shared read.
            detail = await budget(ms, () => this.sharedRead(key, progressiveDetailBudgetMs, () =>
              this.detailReads.run(() => this.recordingDetail(item, uri, key), 'recording-detail'))) as IdentityMedia;
          } catch { complete = false; continue; }
        }
        if (sameMetadataPresentation('track', item, detail)) details.set(item, detail);
      }
    }));
    for (const [item, detail] of details) {
      // Details may reveal an edition conflict (e.g. clean vs explicit) absent
      // from the lightweight listing. Check both sides before borrowing IDs.
      if (candidates.get(item)!.some(other => !sameMetadataPresentation('track', detail, other) ||
        (details.has(other) && !sameMetadataPresentation('track', detail, details.get(other)!)))) continue;
      const known = new Set(recordingIds(item).map(([type]) => type));
      const extra = recordingIds(detail).filter(([type]) => !known.has(type));
      if (item.external_ids.length + extra.length <= 100) item.external_ids.push(...extra);
    }
    return complete;
  }
  private async recordingDetail(item: ListedTrack, uri: string, key: string) {
    const full = searchTrackSchema.parse(await this.read('/api', 'music/item_by_uri', { uri, allow_update_metadata: false }));
    if (!matchesReference(full, { provider: item.provider, itemId: item.item_id, version: item.version, uri })) {
      throw new AppError(422, 'The returned recording did not match the album track.');
    }
    const text = JSON.stringify(recordingEvidenceSchema.parse(full));
    if (this.options.cacheListings !== false && !operationSignal()?.aborted && recordingIds(full).length && sameMetadataPresentation('track', item, full)) {
      this.recordingDetails.set(key, text, { expires: Date.now() + 24 * 60 * 60_000, size: text.length });
    }
    return text;
  }
  /** One album's tracks in album order, addressed by a streaming service's own album ID (for
   * example from a shared album link). Fails when that service isn't connected in Music Assistant. */
  async serviceAlbumTracks(provider: string, itemId: string): Promise<CatalogueTrack[]> {
    return this.compatible('Music Assistant returned an incompatible album-track response.', async () => {
      const result = z.array(searchTrackSchema).max(maxListingItems).parse(await this.fullListing('music/albums/album_tracks', {
        item_id: itemId, provider_instance_id_or_domain: provider, in_library_only: false,
      }));
      return result.map(track => this.track(track));
    });
  }
  /** The album of a saved song, listed like browsing it, with the saved song's place (`current`, or -1). */
  async albumTracksFor(saved: RecordingDescriptor): Promise<{ album: { name: string; artist: string }; tracks: CatalogueTrack[]; current: number; notices?: string[] }> {
    const { media } = await this.exactRecording(saved, false);
    const album = media.album;
    if (!album?.item_id || !album.provider || !album.name) throw new AppError(404, 'This song’s album isn’t available in Music Assistant.');
    const albumId = this.remember('album', mediaSchema.parse({ item_id: album.item_id, provider: album.provider, name: album.name, uri: album.uri ?? undefined,
      version: album.version ?? '', image: album.image, metadata: album.metadata }), this.image(media.artists[0]));
    const page = await this.tracks(albumId);
    const savedRefs = [saved, ...(saved.equivalents ?? [])];
    const sources = (id: string) => (id.startsWith('group:') ? this.groups.get(id)?.sources ?? [] : [id]).map(source => this.references.get(source)).filter(ref => ref !== undefined);
    const current = page.items.findIndex(item => sources(item.id).some(ref => savedRefs.some(other => other.provider === ref.provider && other.itemId === ref.itemId) ||
      Boolean(saved.identity && ref.identity && sameRecordingEvidence(saved.identity, ref.identity))));
    return { album: { name: this.redact(album.name), artist: this.redact(media.artists.map(artist => artist.name).filter(Boolean).join(', ')) },
      tracks: page.items, current, ...(page.notices ? { notices: page.notices } : {}) };
  }
  async resolveTrack(id: string, preferLossless = true) {
    const ref = this.recording(id, preferLossless);
    return this.resolveRecording(ref, preferLossless);
  }
  /** Explicit repair and imports only. Schema 65 searches the library; 133 also asks providers. */
  async externalTrack(type: 'isrc' | 'musicbrainz_recordingid', value: string, saved?: RecordingDescriptor) {
    if (this.schemaVersion === undefined) {
      const info = z.object({ schema_version: z.number().int() }).parse(await this.read('/info'));
      this.schemaVersion ??= info.schema_version;
    }
    if (!supportsPlaybackSchema(this.schemaVersion)) return;
    return this.compatible('Music Assistant could not verify the recording identifier.', async () => {
      const result = await this.read('/api', 'music/tracks/get_by_external_id', {
        external_id_type: type, external_id: type === 'isrc' ? value.toUpperCase() : value.toLowerCase(),
      });
      if (!result) return;
      const media = searchTrackSchema.parse(result);
      if (!recordingIds(media).some(([key, id]) => key === type && id === value.toLowerCase())) return;
      if (saved && !verifiedAlternative(saved, media)) return;
      if (!media.is_playable || media.provider === 'external') return;
      const known = saved ? [saved, ...(saved.equivalents ?? [])] : [];
      for (const candidate of this.variants(media)) {
        // An unrelated available mapping on the same response cannot establish
        // availability for the proposed source. Check only that source's aliases.
        const mappings = candidate.provider_mappings.filter(m => m.item_id === candidate.item_id &&
          (m.provider_instance === candidate.provider || m.provider_domain === candidate.provider));
        if (!mappings.some(m => m.available) || known.some(ref => ref.uri === candidate.uri ||
          mappings.some(mapping => mapsSource(mapping, ref)))) continue;
        return this.track(candidate);
      }
    });
  }
  async findAlternative(saved: RecordingDescriptor) {
    const ids = saved.identity && recordingIds(saved.identity);
    if (!ids?.length) throw new AppError(422, 'This song has no saved recording identifier. Choose a replacement from the catalogue.');
    // A single attempt per identifier type keeps a bad or very large ID set bounded.
    for (const type of ['isrc', 'musicbrainz_recordingid'] as const) {
      const id = ids.find(([key]) => key === type)?.[1];
      if (!id) continue;
      const track = await this.externalTrack(type, id, saved);
      if (track) return track;
    }
    throw new AppError(404, 'No new source could be verified for this recording. Your song is unchanged.');
  }
  async captureAlternative(saved: RecordingDescriptor, id: string) {
    const ref = this.reference(id, 'track');
    const { media, item } = await this.exactRecording(ref, true);
    const confirmed = media.provider_mappings.filter(m => m.available && mapsSource(m, ref));
    if (!confirmed.length || !verifiedAlternative(saved, media) || JSON.stringify([ref, media]).includes(this.token)) {
      throw new AppError(422, 'The new source no longer matches the saved recording. Your song is unchanged.');
    }
    // Retain the original evidence, including IDs the new service might omit.
    const equivalents = [saved, ...(saved.equivalents ?? [])].map(sourceReference).slice(0, 8);
    const recording = savedRecording({ ...ref, available: true, equivalents }, saved.identity!, confirmed);
    return { recording, provider: ref.sourceLabel, artworkId: item.artwork, artistArtworkId: item.artistArtwork };
  }
  private recording(id: string, preferLossless: boolean): MediaRef & RecordingDescriptor {
    if (!id.startsWith('group:')) return this.reference(id, 'track');
    const refs = this.group(id, 'track', 'This catalogue result expired. Search again.').sort((a, b) => compareSources(a, b, preferLossless));
    const first = refs[0]!;
    return { ...first, equivalents: refs.slice(1, 9).map(sourceReference) };
  }
  private async exactRecording(ref: RecordingDescriptor & { artwork?: string; artistArtwork?: string }, requireAvailable: boolean, preferLossless = true) {
    if (ref.provider === 'library' && !ref.identity) throw new AppError(422, 'This library result has no exact source selection. Search for the recording again.');
    let last: unknown;
    const candidates = [ref, ...(ref.equivalents ?? [])].map(sourceReference);
    if (requireAvailable && candidates.length > 1) {
      // Older playlists can reuse format hints from a recent browse of the
      // exact URI, without discovery requests or adding any new candidates.
      for (const source of candidates) {
        const recent = this.references.get(referenceId('track', source.provider, source.itemId, source.uri, source.version));
        source.quality = recent?.quality ?? source.quality;
        source.available = recent?.available ?? source.available;
      }
      candidates.sort((a, b) => compareSources(a, b, preferLossless));
    }
    for (const [index, candidate] of candidates.entries()) {
      let value: unknown;
      try { value = await this.read('/api', 'music/item_by_uri', { uri: candidate.uri, allow_update_metadata: false }); }
      catch (error) {
        if (error instanceof UpstreamError && ['authorization', 'closed', 'unsupported-response'].includes(error.kind) || error instanceof AppError && error.status === 499) throw error;
        last = error; continue; // Read-only source resolution; never retry a Play command.
      }
      const raw = searchTrackSchema.safeParse(value);
      if (!raw.success || !matchesReference(raw.data, candidate) || (ref.identity && !sameRecordingEvidence(ref.identity, raw.data))) {
        last = new AppError(422, 'The selected recording could not be resolved exactly. No alternative recording was substituted.'); continue;
      }
      const item = this.track(raw.data);
      item.artwork ??= ref.artwork; item.artistArtwork ??= ref.artistArtwork;
      let chosen = candidate;
      if (requireAvailable) {
        // A canonical library detail can verify several saved sources at once,
        // even for playlists created before format hints were saved.
        const verified = candidates.slice(index).flatMap(source => {
          if (!matchesReference(raw.data, source)) return [];
          const mappings = raw.data.provider_mappings.filter(mapping => mapsSource(mapping, source));
          const active = mappings.find(mapping => mapping.available);
          if (mappings.length && !active) return [];
          return [{ ...source, available: true, quality: active?.audio_format ?? source.quality }];
        });
        const best = verified.sort((a, b) => compareSources(a, b, preferLossless))[0];
        if (!item.available || !best) { last = new AppError(422, 'This recording is unavailable through the connected music sources.'); continue; }
        chosen = best;
      }
      // Canonical library mappings are MA's identity evidence; retain their concrete
      // stream identities before Play so newly substituted mappings are not trusted.
      const allowedSources: RecordingReference[] = [chosen];
      for (const mapping of raw.data.provider_mappings) if (mapping.item_id) {
        for (const provider of [mapping.provider_instance, mapping.provider_domain]) if (provider) allowedSources.push({
          provider, itemId: mapping.item_id, uri: `${provider}://track/${mapping.item_id}`, version: raw.data.version,
        });
      }
      return { item, media: raw.data, allowedSources, candidate: chosen };
    }
    throw last ?? new AppError(422, 'The selected recording is unavailable.');
  }
  async captureTrack(id: string, preferLossless = true): Promise<Omit<Extract<SavedSelection, { source: 'music-assistant' }>, 'source' | 'sourceBindingId'>> {
    const ref = this.recording(id, preferLossless); const { item, media } = await this.exactRecording(ref, false);
    if (JSON.stringify([ref, recordingEvidenceSchema.parse(media)]).includes(this.token)) throw new AppError(502, 'The source returned an invalid recording identity.');
    return { recording: savedRecording(ref, media, media.provider_mappings),
      metadata: { title: item.title, artist: item.artist, album: item.album, version: item.version, provider: item.provider, duration: item.duration,
        artworkId: item.artwork, artistArtworkId: item.artistArtwork } };
  }
  async resolveRecording(ref: RecordingDescriptor & { artwork?: string; artistArtwork?: string }, preferLossless = true): Promise<{ track: Track; uri: string; itemId: string; provider: string; version: string; allowedSources?: RecordingReference[]; identity?: IdentityMedia }> {
    const { item, media, candidate, allowedSources } = await this.exactRecording(ref, true, preferLossless);
    return { track: { id: item.id, title: item.version ? `${item.title} (${item.version})` : item.title,
       artist: item.artist, album: item.album, duration: item.duration ?? 0, artwork: item.artwork, artistArtwork: item.artistArtwork },
       uri: candidate.uri, itemId: candidate.itemId, provider: candidate.provider, version: candidate.version,
       allowedSources, identity: recordingEvidenceSchema.parse(media) };
  }
  /** Backend-generated URL only. Never feed upstream URL-derived names/artwork into a private/public track view. */
  async resolveUploaded(url: string, duration: number) {
    const uri = `builtin://track/${url}`;
    const result = searchTrackSchema.safeParse(await this.read('/api', 'music/item_by_uri', { uri, allow_update_metadata: false }));
    if (!result.success || result.data.provider !== 'builtin' || result.data.item_id !== url || result.data.uri !== uri || !result.data.is_playable ||
      !result.data.provider_mappings.some(mapping => mapping.available) || !result.data.duration || Math.abs(result.data.duration - duration) > Math.max(2, duration * 0.01)) {
      throw new AppError(422, 'Music Assistant could not verify this exact uploaded audio as a finite track. Your file was kept.');
    }
    return { uri, itemId: url, provider: 'builtin', version: result.data.version };
  }
  async playbackCapability(playerId: string): Promise<QueueSnapshot> {
    const info = z.object({ schema_version: z.number() }).parse(await this.read('/info'));
    this.schemaVersion = info.schema_version;
    if (!supportsPlaybackSchema(info.schema_version)) throw new AppError(422, `Playback requires Music Assistant API schema ${playbackSchemaLabel}. Compatible catalogue browsing remains available.`);
    return this.queue(playerId);
  }
  async queue(playerId: string): Promise<QueueSnapshot> {
    const queue = await this.read('/api', 'player_queues/get_active_queue', { player_id: playerId });
    if (queue === null) throw new UpstreamError('queue-missing', 502, 'Music Assistant has no active queue for this destination.');
    const result = queueSchema.safeParse(queue);
    if (!result.success) throw new UpstreamError('unsupported-response', 502, 'The playback queue response is unsupported.');
    if (!result.data.available) throw new UpstreamError('destination-unavailable', 502, 'The playback destination is unavailable.');
    if (result.data.state === 'unknown') throw new UpstreamError('state-unconfirmed', 502, 'Music Assistant could not confirm the speaker’s playback state.');
    return result.data;
  }
  /** Direct queue identity: unlike get_active_queue this never follows a group or sync leader. */
  async queueById(queueId: string): Promise<QueueSnapshot> {
    const result = queueSchema.safeParse(await this.read('/api', 'player_queues/get', { queue_id: queueId }));
    if (!result.success || result.data.queue_id !== queueId) throw new UpstreamError('unsupported-response', 502, 'The transfer queue response is unsupported.');
    return result.data;
  }
  async transferTarget(playerId: string) {
    const result = z.object({ player_id: z.string(), available: z.boolean(), type: z.string(),
      playback_state: z.enum(['idle', 'paused', 'playing', 'unknown']), active_source: z.string().nullable(),
      active_group: z.string().nullable().optional(), synced_to: z.string().nullable().optional() })
      .safeParse(await this.read('/api', 'players/get', { player_id: playerId }));
    if (!result.success || result.data.player_id !== playerId) throw new UpstreamError('unsupported-response', 502, 'The transfer speaker response is unsupported.');
    if (!result.data.available || !playbackTarget(result.data.type, this.schemaVersion)) throw new AppError(409, 'Choose an available speaker or group capable of audio playback.');
    if (result.data.playback_state === 'unknown') throw new AppError(409, 'The new speaker’s playback state is unconfirmed. Check it in Music Assistant.');
    return result.data;
  }
  async transferQueue(sourceQueueId: string, targetQueueId: string, autoPlay: boolean): Promise<void> {
    if (sourceQueueId === targetQueueId) throw new AppError(409, 'Choose a different playback queue.');
    await this.read('/api', 'player_queues/transfer', { source_queue_id: sourceQueueId, target_queue_id: targetQueueId, auto_play: autoPlay });
  }
  async queueItems(queueId: string, offset = 0): Promise<z.infer<typeof queueItemSchema>[]> {
    const result = z.array(queueItemSchema).max(2)
      .safeParse(await this.read('/api', 'player_queues/items', { queue_id: queueId, limit: 2, offset }));
    if (!result.success) throw new UpstreamError('unsupported-response', 502, 'The destination queue could not be verified.'); return result.data;
  }
  async configureSingle(queue: QueueSnapshot): Promise<boolean> {
    const queue_id = queue.queue_id;
    const dynamic = queue.is_dynamic === true;
    if (dynamic) {
      // Explicit Play already authorizes replacing this queue. Dynamic queues lock
      // repeat/shuffle: stop first, then clear without scheduling a late stop.
      await this.controlQueue(queue_id, 'stop');
      await this.read('/api', 'player_queues/clear', { queue_id, skip_stop: true });
      queue = await this.queue(queue_id);
      if (queue.queue_id !== queue_id || queue.is_dynamic || queue.items !== 0) throw new AppError(409, 'The speaker queue changed during setup. Try Play again.');
    }
    if (queue.autoplay_enabled) await this.read('/api', 'player_queues/autoplay', { queue_id, autoplay_enabled: false });
    if (queue.repeat_mode !== 'off') await this.read('/api', 'player_queues/repeat', { queue_id, repeat_mode: 'off' });
    if (queue.shuffle_enabled) await this.read('/api', 'player_queues/shuffle', { queue_id, shuffle_enabled: false });
    return dynamic || queue.autoplay_enabled || queue.repeat_mode !== 'off' || queue.shuffle_enabled;
  }
  async playSingle(queueId: string, uri: string): Promise<void> {
    await this.read('/api', 'player_queues/play_media', { queue_id: queueId, media: [uri], option: 'replace', radio_mode: false, shuffle: false });
  }
  async appendTrack(queueId: string, uri: string): Promise<void> {
    await this.read('/api', 'player_queues/play_media', { queue_id: queueId, media: [uri], option: 'add', radio_mode: false, shuffle: false });
  }
  async deleteTrack(queueId: string, itemId: string): Promise<void> {
    await this.read('/api', 'player_queues/delete_item', { queue_id: queueId, item_id_or_index: itemId });
  }
  async controlQueue(queueId: string, action: 'pause' | 'resume' | 'stop'): Promise<void> {
    await this.read('/api', `player_queues/${action}`, { queue_id: queueId });
  }
  /** MA restarts the current item's stream at a whole second within its duration. */
  async seekQueue(queueId: string, position: number): Promise<void> {
    await this.read('/api', 'player_queues/seek', { queue_id: queueId, position: Math.max(0, Math.floor(position)) });
  }
  private async volumePlayer(playerId: string) {
    const result = volumePlayerSchema.safeParse(await this.read('/api', 'players/get', { player_id: playerId }));
    if (!result.success || result.data.player_id !== playerId || !result.data.available) throw new AppError(502, 'Destination volume is unavailable.');
    return result.data;
  }
  private isGroup(player: z.infer<typeof volumePlayerSchema>) { return player.type === 'group' || player.group_members.length > 1; }
  private volumeState(player: z.infer<typeof volumePlayerSchema>): VolumeState {
    const level = this.isGroup(player) ? player.group_volume : player.volume_level;
    return { available: level !== null && (player.supported_features.includes('volume_set') || player.volume_control !== 'none'), level };
  }
  async volume(playerId: string, group?: (members: string[]) => void): Promise<VolumeState> {
    const player = await this.volumePlayer(playerId);
    if (this.isGroup(player)) group?.(player.group_members);
    return this.volumeState(player);
  }
  async pausedDestination(playerId: string, queueId: string): Promise<boolean> {
    const result = z.object({ player_id: z.string(), available: z.boolean(), playback_state: z.enum(['idle', 'paused', 'playing', 'unknown']),
      active_source: z.string().nullable(), active_group: z.string().nullable().optional(), synced_to: z.string().nullable().optional() })
      .safeParse(await this.read('/api', 'players/get', { player_id: playerId }));
    if (!result.success || result.data.player_id !== playerId) throw new UpstreamError('unsupported-response', 502, 'The paused destination could not be verified.');
    if (!result.data.available) throw new UpstreamError('destination-unavailable', 502, 'The paused destination is unavailable.');
    const player = result.data;
    return ['idle', 'paused'].includes(player.playback_state) && (!player.active_source || [playerId, queueId].includes(player.active_source)) &&
      (!player.active_group || [playerId, queueId].includes(player.active_group)) && (!player.synced_to || [playerId, queueId].includes(player.synced_to));
  }
  async setVolume(playerId: string, level: number, readBack = true): Promise<VolumeState> {
    if (!Number.isInteger(level) || level < 0 || level > 100) throw new AppError(400, 'Choose a volume from 0 to 100.');
    const player = await this.volumePlayer(playerId);
    if (!this.volumeState(player).available) throw new AppError(422, 'This destination does not support volume control.');
    await this.read('/api', this.isGroup(player) ? 'players/cmd/group_volume' : 'players/cmd/volume_set', { player_id: playerId, volume_level: level });
    return readBack ? this.volume(playerId) : { available: true, level, pending: true };
  }
}

const apiMethods = ['inspect', 'activeQueue', 'search', 'artwork', 'artists', 'albums', 'tracks', 'serviceAlbumTracks', 'musicProviders', 'listedRecording', 'albumTracksFor', 'resolveTrack',
  'captureTrack', 'resolveRecording', 'resolveUploaded', 'playbackCapability', 'queue', 'queueItems', 'configureSingle',
  'playSingle', 'controlQueue', 'volume', 'pausedDestination', 'setVolume', 'subscribePlayback'] as const satisfies readonly (keyof MusicAssistantClient)[];

/** Structural port: integrations depend on capabilities, not one concrete client's prototype. */
export type MusicAssistantApi = Pick<MusicAssistantClient, typeof apiMethods[number]> &
  Partial<Pick<MusicAssistantClient, 'queueById' | 'transferTarget' | 'transferQueue' | 'seekQueue' | 'appendTrack' | 'deleteTrack'
    | 'findAlternative' | 'captureAlternative' | 'externalTrack' | 'extendReleases'>>;
export function isMusicAssistantApi(reader: MusicAssistantReader): reader is MusicAssistantApi {
  return apiMethods.every(method => typeof Reflect.get(reader, method) === 'function');
}
