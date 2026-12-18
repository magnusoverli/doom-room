# Music Assistant connection and compatibility

Doom Room uses Music Assistant for catalogue search, artwork, speaker discovery, and playback. Configure music providers and speakers in Music Assistant first, then [connect the app](../DOCS.md#connect-music-assistant).

## Supported API

**Playback supports Music Assistant API schemas 65 and 133**. [MA 2.10.16](https://github.com/music-assistant/server/blob/2.10.16/music_assistant/constants.py) declares schema 65 and [MA 2.11.0](https://github.com/music-assistant/server/blob/2.11.0/music_assistant/constants.py) declares schema 133. These are the two supported values. Core, Supervisor, Music Assistant, and this app have independent version numbers.

Use a non-guest MA account with access to the intended music sources, players and queues. In MA 2.11, [guest accounts have read-only player and queue access](https://github.com/music-assistant/server/blob/2.11.0/music_assistant/controllers/webserver/helpers/auth_middleware.py#L45-L79). Everyone in Doom Room browses through the connected account. Only share sources with that account that you want the room to browse. People joining Doom Room still need no MA account.

An update on the same MA server keeps the saved speaker and playlist bindings. If you merge speakers in MA and the selected ID disappears, select the remaining speaker in Settings. Doom Room does not automatically redirect playback to a different ID.

Settings reports the installed MA version/schema and distinguishes an unsupported playback API from an offline speaker. Read-only browsing may remain available on other compatible schemas; unsupported playback is blocked before queue changes. Check for an app update when Settings reports incompatibility.

The app selects speakers and groups exposed by Music Assistant. Search coverage, artist albums, availability, seeking, and volume depend on the provider/player. Compatibility has not been established for every player integration or provider. See [testing coverage and limitations](testing.md).

The [Doom Room browser registers automatically as a speaker](browser-speaker.md) over direct LAN access and Tailscale invitations, but not Home Assistant Ingress. Select it in the existing Playback speaker selector; its audio engine survives navigation between app pages. Ingress retains playback controls for the selected speaker or group.

## Search and saved recordings

Search by artist, then open an album to choose tracks. Search includes available sources configured in Music Assistant, such as Spotify, Tidal, and local files. Some providers expose only indexed library albums or lack artist-album browsing, which can limit the albums shown.

To find albums missing from a provider’s artist listing, Doom Room also searches for albums by artist name in parallel. It checks up to 30 search hits against the selected artist’s provider IDs, library mappings or MusicBrainz artist ID. A matching name alone is insufficient. The combined listing is cached for five minutes. If one lookup fails, available results appear with a notice. Neither lookup guarantees a complete discography.

On schema 133, [Deezer](https://github.com/music-assistant/server/blob/2.11.0/music_assistant/providers/deezer/media.py#L715-L742) supports requesting older releases. Doom Room loads the initial listing in full, then requests 50 older releases at a time in descending release-date order. Each page advances by the number of releases the service returned, before grouping or adding search results. Other services keep their usual artist listing. The app combines each additional page with the existing results and refreshes the release filters.

For an unambiguous MA library artist, **Explore MusicBrainz discography** requests a [discography page](https://github.com/music-assistant/server/blob/2.11.0/music_assistant/controllers/music/media/artists.py#L693-L744) on demand. This requires MA 2.11 and the MusicBrainz provider. Opening a MusicBrainz-only release asks MA to find a matching edition. MA may cache the resolved album outside the user’s library. Doom Room checks the release group before listing tracks and still verifies the chosen recording separately.

Doom Room requests up to 30 artist matches in a single search. Album and track browsing checks all grouped sources, two at a time. Each album or track listing supports up to 10,000 entries before grouping and 20,000 source choices, with a 32 MiB limit per Music Assistant listing response. An incomplete-results notice indicates a detected gap; providers can also limit results without reporting it.

Choose artists, releases and recordings directly, without a provider dropdown. Artist search combines matching names across providers, and opening an artist shows the combined album catalogue with matching albums listed once. Browse matching uses compatible names and release metadata even when providers omit shared identifiers; known conflicting artist identities and different editions remain separate. Recording substitution still requires Music Assistant mappings or recording identifiers, with artist, edition, explicitness and duration checks. Small duration differences (up to three seconds) are tolerated only alongside recording identity evidence. Browsing never adds private choices to the shared MA library.

Saved choices retain recording evidence and up to eight alternative source references. Old saved choices remain readable. Before Play, the app may resolve an available equivalent from another provider; live, remastered and other distinct versions are not interchangeable. Once Play is sent, the app never retries it through another source. The app does not import playlists, cast live phone audio, or accept streaming-service links.

**Find another source for this recording** uses the saved ISRC or MusicBrainz recording ID on the same MA server. Schema 65 searches the MA library; [schema 133 also checks supported providers](https://github.com/music-assistant/server/blob/2.11.0/music_assistant/controllers/music/media/base.py#L1291-L1348). MA returns one match per identifier and may return an already saved source. Doom Room checks for a shared recording ID, matching artist, title, album, version and duration, and conflicting edition or explicitness information. Confirming reads the candidate again. This lookup runs only on request and adds no calls to Play.

**Prefer lossless audio** ranks available equivalents using Music Assistant’s reported codec, bit depth and sample rate for lossless audio, and bitrate for lossy audio. Switching it off puts lossy versions first. Doom Room keeps format hints with each saved source and checks the preference again at playback. Older entries can use hints from recent browsing or Music Assistant’s normal recording lookup. Without format information, the original source order breaks ties. Ranking adds no catalogue requests and never changes uploaded-file playback.

Album browsing combines compatible provider products even when their barcodes or MusicBrainz release IDs differ. When an album and a single share a title, Doom Room groups the provider copies of each separately. Known differences in edition, year, artist, clean/explicit status or MusicBrainz release group remain separate. All provider references are retained for browsing; this display grouping does not establish recording equivalence for playback.

For albums on multiple services, a single browse request can return the first non-empty track list while other sources and recording checks are pending. The first list supports individual song actions against the source shown. The completed list replaces it in place, retaining verified alternatives and adding unmatched songs. Both responses require current membership and catalogue access. Cached results can return the completed list directly.

Some services omit recording IDs from album listings. For otherwise matching songs at the same disc and track position, Doom Room checks individual track details for missing ISRC or MusicBrainz recording IDs. A confirmed match appears once and retains both sources. While the first list is usable, checks can continue for up to 15 seconds within the original request deadline. They run two at a time with at most 32 lookups per album visit. Verified details are cached for up to 24 hours. If checks cannot finish, a notice explains that some songs may appear more than once. Reopening the album reuses completed checks. Unconfirmed tracks remain separately selectable. Saving and playback still check the selected recording directly.

## Artwork performance

Results, saved playlists/history and the small participant player use the same 160-pixel JPEG size. The app caches up to 512 Music Assistant artwork variants for an hour, bounded to 20 MiB, and combines simultaneous requests for the same image. It fetches at most four images from Music Assistant at a time; the rest wait in line rather than failing. This matters over online invitations, where browsers use HTTP/2 and request a whole page of thumbnails at once. A thumbnail still waiting is dropped when the browser stops asking for it, for example after leaving the page.

Participant artwork URLs stay stable within their catalogue context. Browsers can retain the image and revalidate access before reuse; unchanged images return a body-free `304` response without the app reading the image again. Invitation, participant and catalogue checks still apply. The `Server-Timing` artwork duration reports server-side retrieval time to help distinguish Music Assistant delays from browser or internet-transfer delays.

Saved playlist and history covers are served directly from their own authorized URL, one request per cover, with no redirect. They carry the same revalidation tag as the catalogue image, so once a browser has the pixels, every URL for that image revalidates with a body-free `304`. A cover first seen in results is downloaded once more the first time it appears in the list. Access with or without room membership uses the same response. Browser caches are local to each browser/origin and can be evicted; another device still needs its own download.

## Browsing speed

Artist searches, artist album lists and album track lists are kept for five minutes and shared by everyone in the room. Browsing back, or a second guest opening the same artist, is answered without waiting for Music Assistant and its streaming services. Identical requests in progress share one Music Assistant read. New library additions appear within five minutes. Playback never uses this cache: the app always checks current availability before Play.

MA 2.11 defaults to 500 items per [artist album list](https://github.com/music-assistant/server/blob/2.11.0/music_assistant/controllers/music/media/artists.py#L458-L494) or [album track list](https://github.com/music-assistant/server/blob/2.11.0/music_assistant/controllers/music/media/albums.py#L493-L524). For listings fetched in one request, Doom Room requests up to its existing listing limit and checks for overflow. Provider-specific limits still apply.

When an artist search returns an exact name match first, its albums are loaded in the background before anyone taps it. Only one such prefetch runs at a time, it uses only the local network, and a failure is ignored. Pressing a **View albums** or **View tracks** button starts the request as the finger or mouse button goes down; the click reuses it, and a scroll cancels it.

Uploaded artwork also uses size-specific JPEG responses and stable authorized URLs, with up to 128 variants/8 MiB cached for an hour and at most two resized at a time. New uploads retain covers up to 1024 pixels for `/display` (512 if needed to fit the stored-artwork limit); older covers keep their existing resolution. Original audio and existing stored cover files are unchanged.

The player retains its loaded cover and artist portrait when playback confirms the same saved image. Different images load and decode before replacing the visible artwork. Reuse is based on verified image identity, not matching song titles; current download authorization still applies.

The room display downloads an encrypted 1024-pixel cover and 160-pixel artist portrait while the track is playing or paused. The reveal update supplies the decryption key, so a completed download needs only local decryption and image decoding at reveal. The cover remains unreadable before reveal, including through the display's network responses. Preparations are scoped to the current playback and discarded on turn changes or lost access. An immediate reveal or interrupted download can still need time to finish; failed preparation falls back to ordinary authorized artwork loading. This works over HTTPS/Ingress/Funnel and plain LAN HTTP.

## Connection maintenance

- **Find Music Assistant** remains available after connection. Background discovery retries outages and periodically refreshes network information.
- **Reconnect Music Assistant** renews the same server’s authorization and retains its selected speaker and saved-list identity. MA 2.10.6 long-lived tokens expire after one year.
- Advanced address changes require a token and verification of the same server identity before retaining that binding. A failed or different-server candidate keeps the saved setup.
- Trusted Supervisor discovery can relocate the same server automatically; mDNS results are suggestions, not permission to send retained credentials to an unknown server.
- To replace a server, use **Disconnect**, then connect the replacement. Old-source list entries remain saved but unavailable rather than being silently rebound.

Connection settings are guarded during playback. If the connection itself fails and playback cannot be verified, the host can repair the connection in Settings. Saving a replacement connection releases the previous playback controls without stopping audio. Disconnecting forgets the token in this app; it does not revoke the token in MA.

## Playback and recovery

An explicit Play replaces the selected destination’s queue with one recording and disables autoplay, repeat, and shuffle. It can interrupt other audio. A dynamic queue is stopped and cleared before changing its locked policies. The app verifies the resulting queue/item, playback state and reported stream provider/item before reporting success. Missing stream identity prevents confirmation; an unexpected stream source invalidates ownership rather than triggering another Play.

With automatic play, Doom Room can append one upcoming catalogue song. Music Assistant clients with queue access can see that song and earlier played items. The turn changes when Music Assistant reports the verified successor playing at the expected track boundary. Music Assistant does not report a separate end reason between tracks, so an external skip very near the end can look like a natural transition.

On MA 2.11, some speakers can replace a buffered song until MA [locks the queue item](https://github.com/music-assistant/server/blob/2.11.0/music_assistant/controllers/player_queues/README.md#L353-L361). On MA 2.10, Doom Room treats buffering as the lock. Doom Room verifies removal before adding a replacement.

Pausing a listener’s turns updates the upcoming selection. If Music Assistant has already locked their song, Doom Room stops it on verified handoff, keeps it in their playlist and applies the usual end-of-song setting with paused participants skipped. A short fragment may be audible.

With no staged successor, idle stops the playback display immediately. The turn waits for Music Assistant’s completion flag for the exact owned item. This also applies to uploaded files, unknown current durations and crossfading queues, which use the usual separate automatic start. Elapsed time alone never advances a turn.

When playback is uncertain, Doom Room conceals public song details and automatically checks Music Assistant. It restores controls for a verified catalogue song or releases obsolete ownership. Reconnection never repeats a playback command or advances the turn.

Music Assistant controls group volume. Doom Room watches group and member updates and allows time for the group reading to catch up. Where Music Assistant offers it, Doom Room sets the silent visualizer’s volume control to **None** so its stored level does not determine the group volume. Audible browser speakers keep their own volume controls.

Restart drops playback ownership and reveal. It never reclaims or resumes a Music Assistant queue automatically. Finish app-owned playback before updates.

### Speaker transfer

The host can [change speakers during an active song](using-the-app.md#change-speakers-during-a-song) using MA's `player_queues/transfer`. Handoff requires a stable MA **2.10.8 or later** release and the supported playback schema; ordinary playback compatibility is unchanged. Earlier schema-65 releases can resume a transfer using the target's old playback position. The fixed behavior was source-verified in [2.10.8/2.10.9](https://github.com/music-assistant/server/blob/2.10.9/music_assistant/controllers/player_queues/controller.py#L1099-L1218) and [upstream tests](https://github.com/music-assistant/server/blob/2.10.9/tests/controllers/player_queues/test_transfer_queue.py).

MA 2.11 exposes stereo pairs and other multi-channel setups as a single speaker. Doom Room accepts these as transfer destinations and excludes control-only devices, inputs, displays and lights from the MA 2.11 speaker list.

MA stops and clears the source queue before starting the destination, so transfer is not gapless or atomic. The app verifies the preserved queue-item ID, recording, reported stream source, any staged successor, queue policies and position, plus the cleared source. It never retries a transfer after a lost acknowledgement or uses a new Play as a fallback. Group members are addressed through their own queue rather than their group's active queue; MA may release grouping. Paused transfer uses `auto_play:false` and requires an idle, ungrouped target.

Synthetic tests cover routing, position, pause/resume, upload leases, stale commands, partial outcomes and recovery. Actual audible interruption, position accuracy and group behavior still need installed-system acceptance with the affected speaker integrations.

## Credentials and transport

The Music Assistant token stays in the app’s protected private data and is not returned to browsers. Requests are restricted to validated private-network addresses, with bounded responses and timeouts; redirects and untrusted TLS certificates are rejected. The app does not expose a general Music Assistant command proxy.

Host controls remain open on the guest LAN port. See [security and privacy](../SECURITY.md).
