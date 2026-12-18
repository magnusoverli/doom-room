import { z } from 'zod';
import type { PlaybackProblem } from './playback-problem.js';
import type { BackgroundSnapshot } from './background-settings.js';

export const trackSchema = z.object({
  id: z.string(), title: z.string(), artist: z.string(), album: z.string(),
  duration: z.number().nonnegative(), artwork: z.string().optional(), artistArtwork: z.string().optional(), upload: z.literal(true).optional(),
  // Private comparison hints: a verified saved image may keep its existing DOM
  // node even when playback uses a different authorized download URL.
  artworkIdentity: z.string().optional(), artistArtworkIdentity: z.string().optional(),
}).strict();
export type Track = z.infer<typeof trackSchema>;

export type CatalogueMatchKind = 'identity' | 'metadata';
export type CatalogueTrack = {
  id: string; title: string; artist: string; album: string; version: string;
  /** The exact source shown before a verified group replaced it in this response. */
  previewId?: string;
  provider: string; duration: number | null; available: boolean; artwork?: string; artistArtwork?: string;
  sources?: CatalogueTrack[];
  matchKind?: CatalogueMatchKind;
};
export type CatalogueArtist = { id: string; name: string; provider: string; description?: string; artwork?: string; sources?: CatalogueArtist[]; matchKind?: CatalogueMatchKind };
export type CatalogueAlbum = { id: string; name: string; artist: string; provider: string; version: string; year: number | null;
  checkAvailability?: true;
  releaseType?: 'album' | 'single' | 'ep' | 'live' | 'compilation' | 'soundtrack';
  artwork?: string; artistArtwork?: string; sources?: CatalogueAlbum[]; matchKind?: CatalogueMatchKind };
export type CataloguePage<T> = { items: T[]; notices?: string[] };
export type BrowseKind = 'artists' | 'albums' | 'tracks' | 'more-releases' | 'discography';
export type ReleaseActions = { nextReleases?: string; discography?: string };
export type CatalogueBrowse = ReleaseActions & { artists?: CatalogueArtist[]; albums?: CatalogueAlbum[]; tracks?: CatalogueTrack[]; notices?: string[]; playbackAvailable: boolean };
export interface CatalogueProvider {
  readonly guestOrigin?: string;
  readonly guestAccess?: GuestAccess;
  readonly configured: boolean;
  readonly playbackAvailable?: boolean;
  readonly output?: OutputState;
  readonly catalogueRevision?: string | number;
  readonly configurationRevision?: string | number;
  attachLosslessPreference?(read: () => boolean): void;
  /** Music is found by artist, then album, then track; songs are never searched for directly. */
  browse?(kind: BrowseKind, value: string, turnId: string, preview?: (page: CatalogueBrowse) => void): Promise<CatalogueBrowse>;
}

export const autoplayModeSchema = z.enum(['off', 'next-participant', 'same-participant']);
export const autoplaySettingsSchema = z.object({ mode: autoplayModeSchema, revision: z.number().int().nonnegative() }).strict();
export type AutoplayMode = z.infer<typeof autoplayModeSchema>;
export type AutoplaySettings = z.infer<typeof autoplaySettingsSchema>;
// Read existing installations without losing their automatic-play preference or revision.
const persistedAutoplaySchema = z.union([autoplaySettingsSchema,
  z.object({ enabled: z.boolean(), revision: z.number().int().nonnegative() }).strict()
    .transform(({ enabled, revision }): AutoplaySettings => ({ mode: enabled ? 'next-participant' : 'off', revision })),
]);

const participantSchema = z.object({
  id: z.string().uuid(), nickname: z.string(), credentialHash: z.string(), userId: z.string().uuid().optional(),
  turnsPaused: z.boolean().optional(),
}).strict();
const playbackToggle = z.object({ enabled: z.boolean(), revision: z.number().int().nonnegative() }).strict();
const roomShape = z.object({
  id: z.string().uuid(),
  revision: z.number().int().nonnegative(), turnId: z.string().uuid(),
  participants: z.array(participantSchema).max(100),
  active: z.array(z.string().uuid()).max(100),
  currentId: z.string().uuid().nullable(),
  autoReveal: playbackToggle.optional(),
  preferLossless: playbackToggle.optional(),
  autoplay: persistedAutoplaySchema.optional(),
  secretPlayback: playbackToggle.optional(),
  playback: z.object({
    id: z.string().uuid(), turnId: z.string().uuid(), track: trackSchema,
    status: z.enum(['playing', 'paused', 'stopped']), revealed: z.boolean(),
  }).strict().nullable(),
}).strict();
function validPlacement(room: z.infer<typeof roomShape>, placements: string[]) {
  const ids = room.participants.map(person => person.id);
  const users = room.participants.flatMap(person => person.userId ? [person.userId] : []);
  return new Set(users).size === users.length && new Set(ids).size === ids.length && new Set(placements).size === placements.length && ids.length === placements.length &&
    placements.every(id => ids.includes(id)) && (room.currentId
      ? room.participants.some(person => person.id === room.currentId && !person.turnsPaused)
      : room.participants.every(person => person.turnsPaused)) &&
    (!room.playback || Boolean(room.currentId && room.playback.turnId === room.turnId));
}
export const roomSchema = roomShape.refine(room => validPlacement(room, room.active), 'Invalid persistent turn state.');
/** On-disk envelope only. Older empty installations may have a null room. */
export const stateSchema = z.object({ schema: z.literal(3), room: roomSchema.nullable() }).strict();
export type Room = z.infer<typeof roomSchema>;
export type Role = { kind: 'host' } | { kind: 'display' } | { kind: 'participant'; credential: string };

export type Person = { id: string; nickname: string; avatarUrl?: string; turnsPaused?: boolean };
export type TurnAction = 'give' | 'pause' | 'resume';
export type UserProfile = Person & { pinRequired: boolean; deletionPending?: boolean };
export type UserDirectory = { users: UserProfile[]; current: UserProfile | null };
export type ListeningOrderView = { epoch?: string; roomId: string; revision: number; current: Person | null; next: Person | null; rotation: Person[]; playbackStatus: NonNullable<View['playbackStatus']> };
export type RotationPosition = { seat: number; total: number; turnsUntil: number | null };
export type VolumeState = { available: boolean; level: number | null; revision?: string; pending?: boolean; generation?: number };
/** Public output identity/health only; never a queue payload or current recording. */
export type OutputState = { name: string | null; state: 'none' | 'checking' | 'ready' | 'unavailable' | 'unconfirmed' | 'recovery' | 'incompatible'; checkedAt: number | null; reason?: 'unsupported-schema' };
export type PlaybackSettings = { enabled: boolean; revision: number };
/** The participant selected at natural completion, bound to that playback policy. */
export type AutoplayTarget = { turnId: string; participantId: string; userId: string; mode: AutoplayMode; settingsRevision: number };
export const AUTO_REVEAL_FRACTION = 0.7;
export type PlaybackProgress = { id: string; status: 'playing' | 'paused' | 'stopped'; fraction: number | null; elapsed?: number; duration?: number; autoRevealAt?: number };
/** Source stream reported by MA; bitrate in kbps and sample rate in Hz. */
export type StreamInfo = { source?: string; format?: string; bitRate?: number; sampleRate?: number };
export type GuestAccess = { status: 'ready' | 'checking' | 'unavailable' | 'ambiguous'; source: 'automatic' | 'manual' | 'legacy' | 'configured' | 'online'; message: string };
/** The room's logo: one shape drawn in the room's colours. `url` changes whenever the image does. */
export type RoomLogoView = { url: string; width: number; height: number };
export type View = {
  /** The server run this view comes from: revisions are only compared within one run. */
  epoch?: string; connected: boolean; roomId: string;
  playbackAvailable?: boolean;
  output?: OutputState;
  playbackStatus?: 'idle' | 'playing' | 'paused' | 'unavailable';
  revision: number; turnId: string | null; current: Person | null; next: Person | null;
  me?: Person; myTurn?: boolean; ownPlayback?: Room['playback'];
  /** Participants only. False when songs show on the room display as soon as they start. */
  secretPlayback?: boolean;
  /** Participants only: the room's Settings → Playback → When a song ends. */
  songEnd?: AutoplayMode;
  user?: UserProfile;
  hostPlayback?: Pick<NonNullable<Room['playback']>, 'id' | 'status' | 'revealed'> | null;
  /** Participants only. `configured` is false until the host connects Music Assistant: there is nothing to search. */
  catalogue?: { configured: boolean; playbackAvailable: boolean; revision?: string | number };
  playbackIssue?: string;
  playbackProblem?: PlaybackProblem;
  progress?: PlaybackProgress; volume?: VolumeState;
  streamInfo?: StreamInfo;
  nowPlaying?: { revealed: false } | { revealed: true; track: Track };
  preparedArtwork?: { id: string; key?: string };
  active?: Person[];
  rotation?: Person[]; position?: RotationPosition;
  joinUrl?: string; displayUrl?: string;
  guestAccess?: GuestAccess;
  logo?: RoomLogoView | null;
  background?: BackgroundSnapshot | null;
};

export class AppError extends Error {
  constructor(public status: number, message: string) { super(message); }
}
