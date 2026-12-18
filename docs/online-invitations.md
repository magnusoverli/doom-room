# Online invitations with Tailscale Funnel

Friends can join Doom Room on mobile data or any Wi-Fi. They open a link or scan the room QR code, choose their name, and enter their PIN. They do not need Tailscale or a Home Assistant account.

**Anyone who reaches the public address can see participant names and pictures, view the display and join.** This also applies if online invitations were enabled before an upgrade. A link or QR code is just a shortcut. Turn off online invitations to disconnect online guests.

## One-time setup

1. Open Doom Room **inside Home Assistant**, then **Settings → Access & network → Online invitations**.
2. Select **Enable online invitations**, then **Sign in to Tailscale**. Create a Tailscale account if you do not already have one. Authorize the new Doom Room device in the account you want to use.
3. Return to the app. Select **Approve in Tailscale** when prompted and approve HTTPS and Funnel. A managed Tailscale account may require its administrator to approve the device and Funnel policy.
4. Wait for **Online invitations ready**. The app checks the exact guest-only proxy configuration and performs an HTTPS challenge through its public address before advertising links.
5. Open Host desk and share its QR code, or use **Copy invitation** in Settings. Test the invitation on a phone with Wi-Fi switched off.

The connector is bundled. There is no separate HA add-on, API key to paste, domain to buy, DNS record, router port-forward, host-network setting, or privileged-mode requirement. Keep Tailscale's account and device access under your control. Tailscale's service availability, account policies, and Funnel bandwidth limits apply; see [Funnel requirements and limitations](https://tailscale.com/docs/features/tailscale-funnel).

Tailscale can expire a device's authorization. Settings shows the reported expiration date. For a dedicated trusted installation, **Tailscale device settings → this device → Disable key expiry** avoids periodic sign-in; otherwise renew authorization when prompted. The host must have permission to change this setting. Keep the account secured and remove this device from Tailscale when decommissioning it.

## Speed

Online guests' requests travel through Tailscale's Funnel relay servers, so each one takes longer than on local Wi-Fi. The app keeps the number and size of requests small: large responses are compressed, artwork is fetched a few images at a time and revalidated without being sent again, and a phone playing room audio buffers more and starts about a second after Play.

The app checks the connection as soon as it starts, when you enable online access, after a backup, and the moment a Tailscale sign-in or approval completes. For three minutes after any of these, or after a working connection is interrupted, it checks every second. Otherwise it checks every five seconds while not ready, and every 30 seconds once ready.

When online invitations are ready, Settings shows the **online round trip from this server**: one request from Home Assistant out through Funnel and back. Settings also shows whether direct connections are available. If the network blocks UDP, Tailscale relays all traffic through its own servers and online guests are slower; allowing outgoing UDP on that network fixes it. Router port forwarding does not help when UDP is blocked. The check repeats after every reconnection, so moving to another venue is detected.

## Moving between venues

Connect the HA machine to internet access, complete any venue captive-portal login, and ensure Music Assistant can reach the speaker. The tunnel reconnects automatically. No venue router access is needed. Bringing a travel router and your own speaker keeps the local network predictable.

Your `https://doom-room.…ts.net` address and invitation survive network changes and app restarts. Keep the same Tailscale device/account and saved app data: deleting or renaming that device, changing the tailnet domain, or losing its state can change the address. Browser sign-in is origin-specific; switching from a LAN address to the online address may require choosing your name and entering your existing PIN again. Playlists and uploaded files stay on the HA machine.

Bookmark the guest address or `/join` to return at any time. There is no invitation expiry or renewal. Older links with `#online=…` still work at the same address; the browser discards the obsolete fragment.

## Control and recovery

| Situation | What to do |
| --- | --- |
| Settings cannot refresh online invitations | Close extra Doom Room tabs, including the Music Assistant sign-in tab after connecting. Select **Retry status**. If Home Assistant denies access, reopen Doom Room from Home Assistant. |
| Sign-in or approval requested | Complete the linked Tailscale page, then return. Settings updates automatically. |
| Waiting for the public address to answer | Normal for a new address: its public DNS name and HTTPS certificate can take a few minutes. If it lasts longer than ten minutes, it is reported as not reachable. |
| Public reachability not confirmed | Check internet access, captive portals, Tailscale approval, DNS, and outbound HTTPS. The app retries automatically. |
| The secure tunnel could not be set up | Check in the Tailscale admin console that Funnel is allowed for this device, and update the app. The app retries with growing pauses, up to five minutes apart. |
| Using a new browser or no longer signed in | Open the room address, select your existing user and enter your PIN to get your saved playlist. |
| You want to stop public access | Select **Turn off online invitations**. If you re-enable access at the same address, old bookmarks will work again. |
| No internet at this venue | Select **Turn off online invitations** and share the local QR code. Guests need access to your trusted LAN. |
| Different venue speaker | Connect it to a network Music Assistant can reach and select it in Playback settings. |
| Large or slow upload | Online uploads require a known size, support up to 256 MiB, and have a two-minute request deadline. Use local Wi-Fi for larger/slower transfers. |

When online invitations are enabled, Host desk and Room display use them. After a temporary connection failure, the last verified link stays visible for at least 30 seconds from the first failed check while reconnection is attempted. Repeated failures do not restart that period. If the outage continues, the next health check removes the link; recovery restores it automatically. Settings and Host desk still report the actual connection status during this grace period. A fresh installation never advertises an unverified link. Disabling online access, authorization requirements, unsafe proxy configuration and maintenance clear retained links immediately.

The health check uses a single verified HTTPS request for both reachability and round-trip timing, including any DNS/TLS setup. A separate latency request no longer marks an otherwise successful check offline. Maintainer diagnostics at `/api/host/diagnostics` include `online-probe-ms`, `online-probe-failure`, `online-connector-failure` and `online-publish-retry` numeric aggregates; these distinguish failed public checks, connector/status failures and repeated tunnel setup failures without recording addresses or invitation links. The app waits for the bundled daemon to accept commands before its first status request, so a normal start is not counted as a connector failure. They describe this app's observations, not proof of an upstream Tailscale service outage.

Unresolved online connectivity never silently falls back to a LAN-only link. The local guest address remains available under **Guest access**. Turning online invitations off stops the bundled daemon and restores local invitations. It retains the Tailscale device identity for future use and keeps playlists.

## Backups and privacy

The app stores the connector identity under `/data/tailscale` and its settings in `/data/online-access.json`, with private permissions. Protect Home Assistant backups: these contain the device identity, online settings, Music Assistant access, and users' private data. The connector stops while Supervisor takes a coordinated backup and reconnects afterward. Restore onto only one active installation; never run two copies of the same Tailscale identity concurrently.

Only the guest listener is published, on container-loopback port 8098. It accepts explicitly permitted guest routes and blocks host APIs, host settings, health details, and Music Assistant file-playback URLs. Host online setup is available only through authenticated HA Ingress. The existing LAN port still includes unauthenticated host controls: never expose port 3000 with another tunnel or port-forward.

The app is also a device on your tailnet. Other tailnet devices cannot use it to reach the LAN port's host controls: the app refuses the connections Tailscale passes on from them. The device belongs to the account that signed in and can connect to your other tailnet devices. If you share the tailnet, limit this device in your [tailnet access rules](https://tailscale.com/docs/features/access-control).

A four-digit PIN provides casual privacy for existing playlists. Online browsers can register as [browser speakers](browser-speaker.md). Keep cookies, Tailscale state, and pairing links out of logs, public issues, and screenshots. See [security and privacy](../SECURITY.md).
