# Security and privacy

## Supported scope

Security fixes target the latest stable Home Assistant app release. Install updates through Home Assistant and keep Home Assistant and Music Assistant supported and up to date.

## Network access

The published LAN port exposes guest pages **and unauthenticated host controls**. Anyone who can reach it can manage the listening order, change integration settings, and adjust the selected destination’s volume. Use a trusted LAN. Do not forward this port to the internet.

Home Assistant login protects the Ingress interface only. It does not add authentication to the LAN endpoint. Guest Wi-Fi access rules must account for this access model.

The optional built-in Tailscale Funnel feature uses a separate loopback-only guest listener with an explicit route allowlist. It does not publish host controls, configuration, health, or file-playback endpoints. Its administration requires authenticated HA Ingress. Do not substitute the LAN port as a Funnel target.

The bundled connector also makes the app a device on your tailnet. In its userspace mode, Tailscale passes a tailnet device's connection to any port on to the same port inside the app. The LAN listener therefore refuses connections that arrive this way, so other devices on your tailnet cannot reach the unauthenticated host controls. The Ingress listener answers only Home Assistant, and the guest listener gives tailnet devices the same access as the public address. The device is owned by the account that signed in and can open connections to your other tailnet devices; in a shared tailnet, restrict it with your tailnet's access rules.

When online access is enabled, anyone who reaches the public address can see names, pictures and the display, register a user, upload music and participate. This includes installations where online invitations were already enabled before upgrading. Links do not expire and cannot be revoked individually. Turning off online invitations closes active guest connections. Global and per-client rate limits, bounded uploads, PIN cooldowns and per-user private-list checks apply.

Browsers register automatically as Sendspin players over direct LAN and online access, but not Home Assistant Ingress. These are trusted audio clients: Sendspin can expose track metadata and playback-control capabilities independently of Doom Room's visible reveal/turn controls. Disabling online access also closes the online audio relay. MA credentials remain server-side, and the relay does not expose generic MA API access.

## Credentials and private music

- Music Assistant tokens remain server-side in a permission-restricted file under `/data`; they are **not encrypted at rest**.
- Permanent users have one private playlist each, accessed through independent HttpOnly browser sessions and separate private-list credentials. A display name alone is not proof of ownership; another browser needs that user's four-digit PIN.
- PINs are a casual privacy barrier on the trusted LAN, stored as salted scrypt verifiers. Five incorrect attempts trigger an initial one-minute cooldown. Host PIN reset revokes remembered sessions without deleting data, and inherits the unauthenticated host-control model above.
- Public display responses omit concealed titles, artists, and readable artwork until reveal. Displays may prefetch an AES-GCM encrypted image bundle; its per-preparation key is supplied only in the revealed state. Plain-image routes remain reveal-gated. Other Music Assistant, Home Assistant, and speaker interfaces can independently expose playing metadata.
- Uploaded audio uses protected playback-specific URLs; treat those URLs as secrets.
- With automatic play enabled, clients with independent Music Assistant queue access may see one upcoming catalogue selection and retained playback history. Doom Room does not send the participant’s remaining playlist or identity with that selection.
- Backups contain tokens, user/PIN records, private lists, uploaded files, online settings and the Tailscale device identity when enabled. Protect backups and their encryption keys. Do not run cloned Tailscale identities concurrently.
- PINs, cookies, tokens, protected URLs, private lists, and backup archives must not be included in public issues or logs.

## Reporting a vulnerability

Use [GitHub’s private vulnerability report](https://github.com/magnusoverli/doom-room/security/advisories/new) for credential disclosure, unauthorized private-list/file access, or other security issues. Include the affected version, prerequisites, and minimal reproduction. Avoid real secrets and other people’s data.

Use ordinary [GitHub issues](https://github.com/magnusoverli/doom-room/issues) for non-sensitive bugs. No response-time or support SLA is promised.
