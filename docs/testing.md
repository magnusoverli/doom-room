# Testing and validation

The test suites cover application behaviour with isolated services and disposable data. Installed-system validation covers Home Assistant, browser, network, and speaker behaviour that cannot be established by fixtures alone.

## Automated coverage

| Check | Coverage |
| --- | --- |
| Release metadata and documentation | Consistent package, image, and manifest versions; Node runtime/type alignment; pinned image/action references; changelog entries; local documentation links; shutdown allowance |
| Typecheck and production build | Backend/browser TypeScript and packaged browser assets; emitted manifest/lazy chunks, JavaScript syntax and byte-exact compressed copies |
| Backend/controller tests | Turns, private-list access, persistence, uploads, connection identity, playback ownership, recovery, and compatibility handling |
| Modern HTTP contracts | Compiled/runtime validation parity, strict request handling, Express 5 async errors, native request-signal cancellation before/after body completion, and audio-write independence from disconnects |
| Chromium workflows | Host, participant, settings, and display interactions against isolated Music Assistant fixtures |
| Native amd64/aarch64 package tests | Packaged audio analysis, file permissions, automatic list persistence across restarts, backup restore, and bundled non-root Tailscale userspace startup/shutdown |
| Dependency audit | Known vulnerabilities in runtime and build/test dependencies reported for the locked dependency tree at the time of the check |
| Published-image verification | Anonymous registry access, both architectures, content digests, and version/license labels |

Commands are documented in [CONTRIBUTING.md](../CONTRIBUTING.md#verify-a-change). CI results are available in [GitHub Actions](https://github.com/magnusoverli/doom-room/actions). The image-publishing workflow requires the shared application checks and package tests to pass before publishing images.

### Music Assistant compatibility

The automated fixtures exercise schemas 65 and 133, including switching versions on the same server, retaining saved selections, blocking unreviewed schemas, and verifying the stream and queue after Play. Tests cover listings above 500 items, Sendspin authentication and pairing, upload leases, queue locks, speaker transfer, recovery and natural completion. With the queue already configured, Play uses six upstream requests on either schema.

Catalogue fixtures cover Deezer page offsets, deduplication, retry after a failed page, MusicBrainz availability checks, owner-scoped references, ID conflicts and rechecking a new source at confirmation. For installed-system validation, use a Deezer artist with over 100 releases, an MA library artist identified by MusicBrainz, and a recording available on a newly connected second service. Verify edition details before saving and confirm that a failed lookup leaves the playlist unchanged.

The packaged client was also checked against isolated Linux amd64 containers running MA 2.10.16 and 2.11.0. Two software Sendspin receivers paired and decoded PCM from a generated FLAC file served over HTTP. Checks covered token creation, speaker configuration, events, pause, resume, transfer between receivers, seek and natural completion. On both versions the transfer preserved the queue-item ID and stream identity and cleared the source queue. The test network had no external music services or physical speakers. LAN discovery, browser audio, group timing and provider-specific behaviour still need installed-system checks.

### Testing concurrent operations

When a test requires a request to stay in flight, hold the response in the fixture. For example, call `remote.holdImageReads()`, register `t.after(gate.release)`, start the request, await `gate.entered`, commit the change, then call `gate.release()` and check the response. Use a test timeout to bound a missing event. A fixed delay cannot guarantee that a settings write finishes first.

Use a controlled clock when comparing the same time window across asynchronous operations. For speaker routing, check which queue received the command and how its state changed. Background discovery can still read a previous speaker.

## Installed-system validation

Online invitation tests cover the real HTTP gateway, direct joining, guest sign-in/private-library access, route isolation, forwarded-header spoofing, secure cookies, stream disconnection, stale-result rejection, persistence, and the Tailscale configuration contract with a simulated connector. They do not authenticate a real Tailscale account. Before releasing this feature, complete the guided setup on HA OS, check actual Funnel approval, join over mobile data, move between networks, expire/reauthorize the device, and verify backup/restore and disabling online access with active guest browsers. Test on both supported architectures; do not equate a mocked reachability check with an installed-system test.

Record the app version, Home Assistant Core/Supervisor versions, Music Assistant version/schema, host architecture, browser/device, and player integration with each validation result.

### Installation, updates, and data

- Install through the Home Assistant app store and check startup, Ingress, guest links, discovery, and speaker status.
- Update an existing installation and verify retained room membership/order, settings, private lists, and uploaded files.
- Create and restore a Home Assistant backup, including recovery on a replacement host with a different address.
- Confirm restart clears playback/reveal without automatically starting music.

### Playback

Use a designated test speaker or group: Play replaces its current queue and can interrupt existing audio.

- Confirm the exact selected catalogue recording and uploaded audio play on the chosen destination.
- Check reveal, speaker/group volume and explicit turn advancement. In automatic modes check that only one future song is staged. On MA 2.11 check edits both before and after the upcoming item locks, including a player that allows buffered items to change. On MA 2.10 check that a buffered item stays in place. Switching to wait after locking allows at most that one extra song.
- Check ordinary and long-paused resume, natural completion, external takeover, automatic reconnection, and selecting a replacement after deleting a playing group.
- Check both automatic-play modes on the destination, including a group and an uploaded file: natural completion either starts the next participant's first upcoming song or keeps the current participant and continues their playlist. In the latter mode an empty list keeps their turn and waits. Confirm Stop, Finish turn and Skip turn never start another song, each song follows the reveal setting, and changing modes during a pending lookup cancels that start. Automated tests use a synthetic speaker; they do not establish how quickly a real destination accepts Play right after reporting the end of a song.
- In **Pass turn and wait**, confirm idle appears promptly and confirmed completion advances exactly once without starting the next participant’s song.

### Browsers and devices

- Browser speakers: confirm automatic registration/pairing against MA 2.10.16 and 2.11.0, destination discovery, guarded selection, audible playback and natural completion over direct LAN access and real Funnel. Check friendly user/device names on two browsers, sign-in/name updates without an audio gap, and availability in MA's group picker. Create a Sendspin Sync Group and verify audible playback and synchronization on its actual members. During playback navigate Host → Your music → Settings (including `#access`) → Display and Back/Forward. Verify no document reload or audio gap. Include automatic standby-tab handover, disabling online access, reconnect, phone suspension and audio unlock on ordinary interaction. Through HA Ingress, verify no embedded audio initializes or registers, speaker HTTP/WebSocket requests are rejected, and normal room and playback controls still work with another selected speaker. Automated runtime/relay fixtures do not establish audible/browser outcomes. Browser tests remain opt-in.

- Check iPhone/Safari and Android joining, automatic empty lists, same-browser list persistence, file selection, large/interrupted uploads, and mobile keyboards.
- Check Music Assistant sign-in inside the Home Assistant companion app.
- Check shared-display layout, full-screen controls, and reconnection on the intended TV/browser.

## Coverage limitations

Chromium is the automated browser baseline. Synthetic Music Assistant tests do not establish audible playback, physical-speaker timing, or compatibility with every player integration. Packaged backup tests do not establish a successful restore through Supervisor on every supported host.

Complete physical-device coverage across these scenarios has not been established. Published compatibility claims must identify the tested configuration and distinguish successful checks from unsupported or untested combinations. Playback support remains restricted to [Music Assistant API schemas 65 and 133](music-assistant.md#supported-api).
