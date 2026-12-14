import { z } from 'zod';

// Store only bounded ranking hints. These are neither recording identity evidence
// nor a measurement of the stream the speaker ultimately receives.
export const sourceQualitySchema = z.discriminatedUnion('lossless', [
  z.object({ lossless: z.literal(true), bitDepth: z.int().min(0).max(64), sampleRate: z.int().min(0).max(100_000_000) }),
  z.object({ lossless: z.literal(false), bitRate: z.int().min(0).max(1_000_000) }),
]);
export type SourceQuality = z.infer<typeof sourceQualitySchema>;

const lossless = new Set(['flac', 'alac', 'wav', 'aiff', 'pcm', 's16le', 's24le', 's32le', 'f32le', 'f64le',
  's16be', 's24be', 's32be', 'pcm_bluray', 'pcm_dvd', 'ape', 'tak', 'truehd', 'dsf', 'dsd_lsbf', 'dsd_msbf']);
const lossy = new Set(['ogg', 'vorbis', 'opus', 'aac', 'mp3', 'mp2', 'mp1', 'wma', 'wmav2', 'wmapro', 'ac3', 'eac3']);
const format = z.string().max(40).toLowerCase().optional().catch(undefined);
export const catalogueQuality = z.object({
  codec_type: format, content_type: format,
  bit_depth: z.int().positive().max(64).optional().catch(undefined),
  sample_rate: z.int().positive().max(100_000_000).optional().catch(undefined),
  bit_rate: z.int().positive().max(1_000_000).optional().catch(undefined),
}).nullish().catch(undefined).transform((audio): SourceQuality | undefined => {
  if (!audio) return;
  // MA often returns "?" for the codec. A known codec takes precedence over its container.
  for (const name of [audio.codec_type, audio.content_type]) {
    if (!name) continue;
    if (lossless.has(name)) return { lossless: true, bitDepth: audio.bit_depth ?? 0, sampleRate: audio.sample_rate ?? 0 };
    if (lossy.has(name)) return { lossless: false, bitRate: audio.bit_rate ?? 0 };
  }
});

type Source = { available?: boolean; quality?: SourceQuality };
/** Stable ties retain the original provider order, including older playlists without hints. */
export function compareSources(a: Source, b: Source, preferLossless: boolean) {
  const availability = Number(a.available === false) - Number(b.available === false);
  if (availability) return availability;
  const x = a.quality; const y = b.quality;
  if (!x || !y) return Number(Boolean(y)) - Number(Boolean(x));
  if (x.lossless && y.lossless) return y.bitDepth - x.bitDepth || y.sampleRate - x.sampleRate;
  if (!x.lossless && !y.lossless) return y.bitRate - x.bitRate;
  return x.lossless === preferLossless ? -1 : 1;
}
