import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import type { Room, Track } from './model.js';
import { readPrivateJson, writePrivateJson } from './store.js';
import { SerialQueue } from './serial.js';

const normalize = (value: string) => value.normalize('NFKC').toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, ' ').trim();
const remaster = /(?:\s*[-–—:]\s*|\s*[([]\s*|\s+)(?:\d{4}\s+)?(?:digital(?:ly)?\s+)?remaster(?:ed)?(?:\s+(?:version|edition))?(?:\s+\d{4})?\s*[)\]]?$/;

// MA renders the version in parentheses on the playing track, but keeps it
// separate on saved entries. Only strip a mastering suffix, never a performance.
export function recordingKey(track: Pick<Track, 'title' | 'artist' | 'album'> & { version?: string }) {
  const artist = normalize(track.artist);
  const title = normalize(track.version ? `${track.title} (${track.version})` : track.title).replace(remaster, '').trim();
  if (!artist || /^(?:unknown(?: artist)?|various artists)$/.test(artist) || !title) return;
  const album = normalize(track.album);
  const performance = /\b(?:live (?:at|in|from|on)|unplugged)\b|(?:^|[([])live(?:$|[)\]])/.test(album) ? album : '';
  return createHash('sha256').update(JSON.stringify([artist, title, performance])).digest('base64url');
}

const schema = z.record(z.string().regex(/^[\w-]{43}$/), z.array(z.object({
  userId: z.uuid(), duration: z.number().nonnegative(), upload: z.boolean(),
})));
const limit = 32 * 1024 * 1024;
const filename = 'play-history.json';

/** Only qualified plays, never a reservation, queue entry or private playlist. */
export class PlayHistory {
  private records: z.infer<typeof schema> = {};
  private writes = new SerialQueue();
  constructor(private directory: string, private changed: () => void) {}
  async load() { this.records = await readPrivateJson(join(this.directory, filename), schema, limit) ?? {}; }
  private async save(records: typeof this.records) {
    await writePrivateJson(this.directory, filename, records, limit);
    this.records = records;
    this.changed();
  }
  listeners(key: string, duration: number | null, upload: boolean) {
    return new Set(this.records[key]?.filter(play => !(upload || play.upload) ||
      (duration && play.duration && Math.abs(duration - play.duration) <= 3)).map(play => play.userId));
  }
  record(userId: string, track: Track) {
    return this.writes.run(async () => {
      const key = recordingKey(track);
      if (!key) return;
      const plays = this.records[key] ?? [];
      const upload = track.upload === true;
      if (plays.some(play => play.userId === userId && play.upload === upload && play.duration === track.duration)) return;
      await this.save({ ...this.records, [key]: [...plays, { userId, duration: track.duration, upload }] });
    });
  }
  remove(userId?: string) {
    return this.writes.run(async () => {
      const next: typeof this.records = {};
      if (userId) for (const [key, plays] of Object.entries(this.records)) {
        const keep = plays.filter(play => play.userId !== userId);
        if (keep.length) next[key] = keep;
      }
      await this.save(next);
    });
  }
}

/** Count advancing audio within a continuous segment. A seek starts a new
 * segment without discarding time already heard. Never credit a position jump. */
export class ListeningTime {
  private heard = 0;
  private elapsed = 0;
  private duration: number;
  private at: number;
  seeking = false;
  recorded = false;
  constructor(readonly playback: NonNullable<Room['playback']>, readonly userId: string, private now = () => performance.now()) {
    this.duration = playback.track.duration;
    this.at = now();
  }
  sample(position: { elapsed: number; duration: number } | null | undefined, playing: boolean) {
    if (this.seeking || !position || !Number.isFinite(position.elapsed)) return;
    const now = this.now();
    const delta = position.elapsed - this.elapsed;
    const wall = Math.max(0, (now - this.at) / 1000);
    if (playing && delta > 0 && delta <= wall + 2) this.heard += delta;
    this.at = now;
    this.elapsed = position.elapsed;
    if (position.duration > 0) this.duration = position.duration;
  }
  get halfway() { return this.duration > 0 && this.heard >= this.duration / 2; }
  finish() {
    // A confirmed natural ending can fall between polls. Count only the
    // remaining audio that could have played since the last position report.
    this.sample({ elapsed: this.duration, duration: this.duration }, true);
  }
}
