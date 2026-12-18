import type { OnlineView } from '../src/online-access';
import { el } from './dom';
import { inIngress } from './paths';
import { requestJson, RequestError } from './request';
import { ViewNodes, children, prop, attr } from './view-nodes';

export function onlineConnection(network: NonNullable<OnlineView['network']>) {
  const path = network.udp === false ? ' Relayed by Tailscale: this network blocks the UDP traffic direct connections need, so online guests may be slower.'
    : network.udp ? ' Direct connections are available.' : '';
  return `Online round trip from this server: ${network.roundTripMs} ms.${path}`;
}

export class OnlinePanel {
  readonly element = el('section', undefined, 'panel stack');
  private nodes = new ViewNodes();
  private view?: OnlineView;
  private error = '';
  private notice = '';
  private busy = false;
  private active = false;
  private read?: AbortController;
  private timer?: ReturnType<typeof setTimeout>;
  constructor(private signal: AbortSignal) {
    this.element.setAttribute('aria-label', 'Online invitations');
    signal.addEventListener('abort', () => this.setActive(false), { once: true });
    this.render();
  }
  setActive(active: boolean) {
    if (this.active === active || (active && (this.signal.aborted || !inIngress()))) return;
    this.active = active;
    if (!active) { this.stopRefresh(); return; }
    if (!this.busy) {
      this.view = undefined; this.error = ''; this.notice = ''; this.render();
      void this.refresh();
    }
  }
  private stopRefresh() {
    clearTimeout(this.timer);
    this.read?.abort(); this.read = undefined;
  }
  private async refresh() {
    if (!this.active || this.signal.aborted || this.busy || this.read) return;
    clearTimeout(this.timer);
    const read = this.read = new AbortController();
    if (this.error) this.render();
    try {
      const view = await requestJson<OnlineView>('/api/host/online', undefined, 12_000, read.signal);
      if (!read.signal.aborted) { this.view = view; this.error = ''; }
    } catch (error) {
      if (read.signal.aborted) return;
      this.view = undefined; this.notice = '';
      this.error = error instanceof RequestError && [401, 403].includes(error.status)
        ? 'Home Assistant denied access. Reopen Doom Room from Home Assistant.'
        : 'Could not refresh online invitations. Close any extra Doom Room tabs and retry, or reopen Doom Room from Home Assistant.';
    } finally {
      if (!read.signal.aborted) {
        this.read = undefined;
        // Follow sign-in and approval closely, so the next step appears as soon as one is done.
        const settingUp = this.view?.enabled && this.view.status !== 'ready';
        this.render(); this.poll(settingUp ? 1500 : 5000);
      }
    }
  }
  private poll(delay: number) { if (this.active) this.timer = setTimeout(() => { void this.refresh(); }, delay); }
  private async change(action: 'enable' | 'disable') {
    if (!this.active || this.busy || this.error || !this.view) return;
    if (action === 'disable' && !confirm('Turn off online invitations? Online guests will be disconnected. Local access and speaker playback will continue.')) return;
    this.stopRefresh(); this.busy = true; this.error = ''; this.notice = ''; this.render();
    try { this.view = await requestJson<OnlineView>('/api/host/online', { action, revision: this.view.revision }, 15_000, this.signal); }
    catch (error) {
      // An uncertain write can have succeeded. Only a fresh read may offer another change.
      this.view = undefined;
      this.error = error instanceof RequestError ? error.message : 'The change was not confirmed. Check the status before trying again.';
    }
    finally { this.busy = false; if (!this.signal.aborted) { this.render(); this.poll(1000); } }
  }
  private render() {
    const v = this.nodes;
    const content: Node[] = [v.el('title', 'h2', 'Online invitations'), v.el('intro', 'p', 'When enabled, anyone with the public address can see the room, view participant names and join. Guests can bookmark the link or scan the QR code on any network.', 'muted')];
    if (!inIngress()) { content.push(v.el('ha', 'p', 'Open Doom Room from Home Assistant to enable and manage online invitations.')); children(this.element, ...content); return; }
    if (this.error) {
      const error = v.el('error', 'p', this.error, 'error'); attr(error, 'role', 'alert'); content.push(error);
      const retry = v.el('retry', 'button', this.read ? 'Checking…' : 'Retry status', 'secondary');
      prop(retry, 'type', 'button'); prop(retry, 'disabled', Boolean(this.read));
      retry.onclick = () => void this.refresh(); content.push(retry);
    }
    const view = this.view;
    if (!view && !this.error) content.push(v.el('loading', 'p', 'Loading online settings…'));
    if (view) {
      const status = v.el('status', 'p', view.message); attr(status, 'role', 'status'); content.push(status);
      const button = (id: string, label: string, action: 'enable' | 'disable') => {
        const node = v.el(id, 'button', this.busy ? 'Saving…' : label, action === 'enable' ? '' : 'secondary'); prop(node, 'type', 'button'); prop(node, 'disabled', this.busy || !view.available); node.onclick = () => { void this.change(action); }; return node;
      };
      if (!view.available) content.push(v.el('unavailable', 'p', 'The connector is included in the Home Assistant app image. Update the app if this installation is missing it.', 'muted'));
      else if (!view.enabled) {
        content.push(v.el('steps', 'p', 'One-time setup: enable below, sign in to a Tailscale account, then approve HTTPS and Funnel. No separate add-on, domain, router settings, or keys to copy.'));
        content.push(button('enable', 'Enable online invitations', 'enable'));
      } else {
        if (view.approvalUrl) {
          const approval = v.el('approval', 'a', view.status === 'login' ? 'Sign in to Tailscale' : 'Approve in Tailscale', 'button');
          attr(approval, 'href', view.approvalUrl); prop(approval, 'target', '_blank'); prop(approval, 'rel', 'noopener noreferrer'); content.push(approval);
          content.push(v.el('return', 'p', 'Complete the Tailscale page, then return here. This screen updates automatically.', 'muted small'));
        }
        if (view.joinUrl) {
          const label = v.el('link-label', 'label', 'Invitation link'); prop(label, 'htmlFor', 'online-invitation');
          const input = v.el('link-value', 'input'); prop(input, 'id', 'online-invitation'); prop(input, 'readOnly', true); prop(input, 'value', view.joinUrl); input.onclick = () => input.select();
          const copy = v.el('copy', 'button', 'Copy invitation', 'secondary'); prop(copy, 'type', 'button');
          copy.onclick = () => { void (async () => {
            try { await navigator.clipboard.writeText(view.joinUrl!); this.notice = 'Invitation copied. Share it only with people you want in the room.'; }
            catch { input.focus(); input.select(); this.notice = 'Select and copy the invitation link above.'; }
            if (!this.signal.aborted) this.render();
          })(); };
          const open = v.el('open', 'a', 'Open invitation', 'button secondary'); attr(open, 'href', view.joinUrl); prop(open, 'target', '_blank'); prop(open, 'rel', 'noopener noreferrer');
          content.push(label, input, copy, open, v.el('qr', 'p', 'Host desk and Room display now use this online invitation automatically. Test it on a phone with Wi-Fi turned off.', 'muted small'));
        }
        if (view.origin) content.push(v.el('origin', 'p', `Your stable address: ${view.origin}`, 'muted small'));
        if (view.status === 'ready' && view.network) content.push(v.el('network', 'p', onlineConnection(view.network), 'muted small'));
        if (view.keyExpiry && Number.isFinite(Date.parse(view.keyExpiry)) && Date.parse(view.keyExpiry) > 0) content.push(v.el('expiry', 'p', `Tailscale device authorization expires ${new Date(view.keyExpiry).toLocaleDateString()}. Renew it in Tailscale, or disable key expiry for this trusted device in its device settings.`, 'muted small'));
        const admin = v.el('admin', 'a', 'Tailscale device settings', 'inline-link'); attr(admin, 'href', 'https://login.tailscale.com/admin/machines'); prop(admin, 'target', '_blank'); prop(admin, 'rel', 'noopener noreferrer'); content.push(admin);
        content.push(button('disable', 'Turn off online invitations', 'disable'));
      }
    }
    if (this.notice) { const note = v.el('notice', 'p', this.notice); attr(note, 'role', 'status'); content.push(note); }
    content.push(v.el('privacy', 'p', 'Turn off online invitations to disconnect online guests. Host controls stay off the public address. Existing playlists still require a remembered browser or PIN.', 'muted small'));
    children(this.element, ...content);
  }
}
