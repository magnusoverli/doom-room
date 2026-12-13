/** Context is injected by the backend only on the trusted Ingress listener. */
const meta = (name: string) => typeof document === 'undefined' ? '' : document.querySelector<HTMLMetaElement>(`meta[name="${name}"]`)?.content ?? '';
export const ingressBase = () => meta('doom-room-base');
export const inIngress = () => Boolean(ingressBase());
export const isPublic = () => meta('doom-room-public') === '1';
export function setGuestOrigin(origin: string) {
  const tag = document.querySelector<HTMLMetaElement>('meta[name="doom-room-guest"]');
  if (tag && tag.content !== origin) { tag.content = origin; document.dispatchEvent(new Event('doom-room-address-changed')); }
}
export function appPath(path: string) {
  return path.startsWith('/') && !path.startsWith('//') ? `${ingressBase()}${path}` : path;
}
export function pagePath(path: string) {
  const base = ingressBase(); return base && path.startsWith(`${base}/`) ? path.slice(base.length) : path;
}
export function navigationHref(path: string) {
  if (isPublic() && path === '/') return '/join';
  return appPath(path);
}
/** Preserve existing direct-access drafts; isolate installations sharing an HA origin. */
export const storageKey = (key: string) => ingressBase() ? `${ingressBase()}:${key}` : key;
