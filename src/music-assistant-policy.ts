/** Discovery, events, output health and playback preflight accept only reviewed schemas. */
export const ma211Schema = 133;
export const verifiedPlaybackSchemas: readonly number[] = [65, ma211Schema];
export const playbackSchemaLabel = verifiedPlaybackSchemas.join(' or ');
export const supportsPlaybackSchema = (schema: number) => verifiedPlaybackSchemas.includes(schema);
/** MA 2.11 reports stereo pairs as multi_channel and lists non-audio devices too. */
export function playbackTarget(type: string, schema?: number) {
  return type === 'player' || type === 'group' || type === 'stereo_pair' || (schema === ma211Schema && type === 'multi_channel');
}
export function includeInSpeakerList(schema: number, type?: string) {
  return schema !== ma211Schema || type === undefined || playbackTarget(type, schema);
}
/** Earlier schema-65 releases could resume a transfer at the target's previous position. */
export function supportsQueueTransfer(schema: number, version: string): boolean {
  const release = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!supportsPlaybackSchema(schema) || !release) return false;
  const [major, minor, patch] = release.slice(1).map(Number);
  return major! > 2 || major === 2 && (minor! > 10 || minor === 10 && patch! >= 8);
}
export const supportsReadOnlySchema = (schema: number, minimum: number) => schema >= 28 && minimum <= 46;
export function playbackCompatibility(schemaVersion: number, serverVersion: string) {
  const supported = supportsPlaybackSchema(schemaVersion);
  return { supported, schemaVersion, serverVersion, verifiedSchemas: [...verifiedPlaybackSchemas],
    message: supported ? '' : `Music Assistant ${serverVersion} uses API schema ${schemaVersion}. Playback supports schema ${playbackSchemaLabel}. Check for an app update that supports this schema. Compatible catalogue browsing remains available.` };
}
