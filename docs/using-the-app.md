# Host and participant guide

## Set up the room

Connect Music Assistant and choose a speaker in **Settings**. Open **Host desk**, share its join QR/link, and open **Room display** on a TV or other shared browser. Full screen is available where the browser supports it.

The room display automatically fits the available browser space, including in full screen. Below the listening order, the animation is a background layer clipped to the clear upper area; playback occupies the lower area. Switching the animation on or off does not move or resize playback. Idle and unrevealed playback use the same full-brightness record, centre-label styling and glow. The idle record resets to its upright 0° starting position, spins during playback and shows the cover when the song is revealed. Pausing a song holds its rotation angle until playback resumes. On landscape displays, the narrower track-details column is centred on the screen, with the artwork beside it on the left. The artwork has equal space between its left edge and the screen edge, and between its right edge and the track details. The square artwork and details have matching heights and aligned top and bottom edges. Long titles have a reserved two-line slot so revealing a song does not move the artwork.

### TV and display sizing

Open the room display: no size selection or calibration is needed. Text, artwork and spacing adapt automatically to the browser's available width and height. Large displays get larger presentation text and artwork; smaller windows keep readable text and simplify the composition. Menu controls retain their normal size. Desktop workspaces also keep bounded padding so a larger monitor never leaves less room for their content.

Width and height are handled independently. When a side column would crowd the song details, the QR moves beside the listening order. In short windows, technical stream details are omitted and decorative space shrinks first. Wide, short windows can still keep their side QR. The QR uses a sharp vector image at every size, with bright sage modules on a dark green scanning area and a clear four-module margin. The small technical line reports the actual stream service, such as Spotify or Tidal, alongside available format, bitrate and sample-rate information. A source is shown only when identified from the active stream, including before track reveal.

The play order always starts with the current and next listener and shows as many others as fit, then "+N more". It never scrolls and does not change the room's saved order. The **Menu** and **Full screen** buttons float over the display and fade out after a few seconds without a mouse or key press. Phones and screens turned on their side use a stacked layout.

Resizing or entering full screen adjusts the layout automatically. Operating-system scaling is naturally reflected in the available browser space; browser zoom and larger default text remain available. The presentation stays within one viewport without scrollbars. Short content areas use a more compact playback layout and shrink the decorative area first. Size preferences saved by earlier versions no longer affect the display.

### Animated display background

Cover artwork and the placeholder record share one responsive square frame. In landscape, the artwork and details use one shared height, bounded by the available width and height, with text and spacing fitting inside it. The animated BMF logo is vertically centred between the play order and the actual top of the artwork, with equal breathing room above and below. Balanced side columns keep the track details centred, with space for the artwork on the left and the QR or room logo on the right. On landscape displays, the title can extend into the spare space to the right, stopping before the QR/logo area, while its left edge, the track-info placement and the progress-bar width stay fixed. Titles that still exceed the available space can use the reserved second line.

In **Settings → Appearance → Animated BMF background**, set **Room display QR placement** to **Bottom-right** (the default) or **Right of play order**, then save. Bottom-right is used when the side column fits; otherwise the QR moves into the listening order automatically. Both positions show the code without a caption. This setting also works when the animation is disabled; its placement is shown on the room display rather than in the animation preview. The progress bar fills the details column. Track details spread through the shared artwork height when space permits. The album name uses the same font, size, weight and colour as the artist name beneath the larger track title.

Temporary online-connection failures keep the last verified QR visible for at least 30 seconds while the connection recovers. A prolonged outage hides it quietly; guest-access diagnostics stay in Host desk and Settings, not on the room display.

**Settings → Appearance → Animated BMF background** controls the logo animation on the room display. It starts enabled and looping, in room gold at 12% opacity. Its size is automatic: the complete logo fits both the width and height of a dedicated area above playback, separated from the artwork. The logo is compressed vertically by 8%. There is no background-width control; old saved widths are ignored while the remaining animation settings are retained. Change growth order, origin, randomness, sprouts, timing, looping, hold, fade and opacity in the preview. **Letter grow time** supports 0.2–60 seconds for slower reveals. Rounded, softly irregular mask edges and varied growth pulses give the entrance an organic appearance. The reveal strokes widen to cover each letter; there is no separate solid-letter fade-in. Leave the pattern seed blank for a new pattern each round, or enter a number for repeatable growth.

**Replay preview** restarts the local preview. **Save and replay on display** persists the settings and restarts the animation on connected room displays, including displays on other devices. **Reset to defaults** changes the preview; save to apply it. Uncheck **Enable BMF display background** and save to turn it off. With looping off, it grows once and stays visible. Reduced-motion preferences show the completed logo without animation.

For a continuously moving pattern, switch on **Continuous reveal**. Rounded reveal strokes keep travelling around the letters without a full-logo hold, fade-out or restart; the arrowheads stay visible. **Visible outline (%)** sets the approximate portion of each outline revealed (5–95%, initially 40%), not the percentage of filled logo pixels. **Continuous cycle time (s)** controls a full trip around the outline (2–120 seconds, initially 20); higher values are slower, with variation from Randomness. **Sprouts per letter** changes the number of travelling sections and **Order** sets their starting phases. Intro-only controls are greyed out while this mode is on. Switching it off restores the saved grow/hold/fade behavior. Existing installations keep Continuous reveal off until you enable and save it.

### Room logo

Add your room's logo in **Settings → Appearance → Upload logo**. It appears at the top right of the room display in every state, and above the join form on guests' phones. The app draws it as one shape in the room's gold, so any logo suits the display: margins are trimmed, and light-on-dark or dark-on-light artwork is converted automatically. Use a PNG, JPEG, WebP or SVG file up to 10 MB; a transparent PNG or an SVG works best. SVG files that link to other files are refused. **Replace logo** swaps it, and **Remove logo** returns both pages to how they looked without one. Open pages update by themselves.

The speaker list updates automatically from Music Assistant. **Updating…** keeps the previous selection visible while checking again; the help text identifies last-known, expired or failed observations and the last-check time. **Ready** requires fresh inventory and selected-queue checks, not just a saved speaker name. Last-known choices remain visible if a refresh fails, but are not presented as verified. Choosing a target checks it again before saving; discovery never changes the target or starts audio automatically.

The room is always ready. New participants enter a display name and choose a four-digit PIN; returning participants select their name/avatar and enter their PIN on a new browser. Existing names are listed alphabetically. Display names are unique, ignoring case and spacing: typing a name that is already taken offers to continue as that user, and someone else picks a different name, such as one with an initial added. Remembered browsers continue automatically. Each user has one playlist across devices and one place in the listening order. New arrivals enter at the end; the first person gets the first turn. Joining never starts music.

### Profile pictures

Open **Menu → User settings → Profile picture** to add or change your picture, locally or through a Tailscale invitation. Sign in first if prompted. You can manage your picture at any point in the listening order, or while you are signed in but outside the order. **Take photo** opens the phone's native camera where supported; **Choose photo** opens the photo/file picker. Drag the preview (or use its arrow keys) to position the picture and adjust **Zoom**, then **Save picture**. The preview adapts to the available screen space, with **Save picture** and **Cancel** kept visible at the bottom. **Cancel** before saving keeps your previous picture. **Remove picture** restores the larger first-letter avatar.

Pictures are visible to everyone in the room and in the existing-user picker. They follow your saved user across devices, survive restarts and are included in the app's data backup. Hosts can also add, replace or remove a user's picture in **Settings → Users → Manage**. Deleting a user deletes their picture; removing someone only from the listening order retains it.

Choose a still JPEG, PNG or WebP image up to 10 MB and 40 megapixels. Camera captures are oriented and cropped by the browser; HEIC/HEIF files can also be selected on browsers that can decode them. The app stores a 512-pixel WebP square with photo metadata removed. If a picture is missing or cannot load, the person's initial remains visible. A conflicting edit from another device asks you to close and reopen the editor before saving again.

### Listening order

In the listening order, highlighted cards identify the current and next participants. Cards are narrower, with vertically centered names and no status subtitles; screen readers still announce current, next and your own turn. A multicolour spectrum border appears on the current participant only during playback, with closely spaced needles extending entirely inside the card. It disappears while choosing a song, paused, stopped or disconnected. With the visualizer receiving audio, the needles react to the room’s audio; quiet bands remain short and faint, and silent bands are invisible. Reduced-motion preferences keep the border static during playback.

On mobile, the compact listening order starts with the current participant. Cards rotate as turns advance; scroll horizontally to see the remaining participants. Your own card stays highlighted. This presentation does not change the saved turn order or desktop layout.

On **Host desk**, click or tap a participant’s card, or focus it and press **Enter**. These actions leave the saved order intact:

- **Give turn** stops the current song and jumps directly to the selected participant. They choose when to play. In A → B → C → D, giving C the turn makes D next.
- **Pause turns** skips that person until you resume them. Their card stays in place with a pause symbol, and they can still prepare music. If it’s their turn, their song stops and the turn passes to the next available person. If the speaker has already locked in their upcoming song, you may hear it briefly before Doom Room stops it. It stays in their playlist.
- **Resume turns** brings them back at their saved position without interrupting anyone. If everyone is paused, the first person resumed or newly joined gets the turn. Pauses survive restarts.

On **Host desk**, drag any participant card into a new position. Neighbouring cards slide aside to preview the new order; dropping saves it. Drag near either edge of the list to scroll through longer orders. On a touch screen, press and hold a card to pick it up; an ordinary swipe scrolls the order. With a keyboard, focus a card and press **Space**, use the arrow keys to choose its position, then **Enter** or **Space** to drop; **Escape** cancels. Reordering does not replace the current listener or interrupt their song. Advancing a turn stops only playback still owned by this app, then gives the next person control. To delete a user, open **Settings → Users → Manage → Delete user**; this also removes their place in the order. Names and turn order are public; private song lists are not.

### Audio-reactive turn border

Corner needles use the same full length response as the straight edges. Needle opacity rises linearly from 0% at zero input to 5% at 10% input, then linearly to 90% at 35% input, and stays at 90% above that. Needle length continues to react across the full input range.

1. In **Settings → Playback → Audio-reactive turn border**, check **Enable Doom Room Visualizer** and save.
2. In Music Assistant, create a permanent speaker group containing **Doom Room Visualizer** and your speakers.
3. Select that group as Doom Room’s **Speaker or group**, then play a song. The visualizer status should report that it is receiving real audio spectrum.

The visualizer is a persistent silent receiver on the app server. It reconnects after restart and sends timestamped frequency data to every room screen, including `/display`; screens need no microphone or browser audio permission. It analyses approximately **70–16,000 Hz** across **24 frequency bands**, producing **60 spectrum frames per second**. Frequencies rise from bass at the lower-left corner to treble at the upper-right along both sides of the card, with colours following a continuous linear hue gradient from purple through blue and cyan to green. Every band uses the same level scale with no treble lift, multiplied by the **Sensitivity** setting; a progressively gentler needle-length response makes weak treble easier to see. Silent bands are invisible, and the audio is unaffected. Screens interpolate the needles at their display refresh rate. Track titles and artwork are not included in the spectrum feed.

Sendspin-compatible groups share playback timing. For supported Sonos devices, use Music Assistant’s [AirPlay/Sendspin bridging](https://www.music-assistant.io/player-support/sonos/#airplay-functionality) for synchronized grouping. A native Sonos player can instead share a [Universal Group](https://www.music-assistant.io/faq/groups/) with the receiver, but Universal Groups do **not** guarantee synchronized playback.

Start with **Visual timing adjustment** at **0 ms**. Positive values show the spectrum later; negative values show it earlier, up to 5000 ms in either direction. This can compensate for a steady offset, but cannot correct drift between unsynchronized speakers.

**Sensitivity** (50–150%, default 90%) scales every band's level linearly before needle length and opacity are calculated; levels above full scale are capped. Changes apply on every room screen within about 200 ms while you drag the slider, and save automatically without affecting unsaved timing or enable changes.

If the receiver is disconnected or outside the selected playback group, the needles settle to their faint baseline during playback.

## Prepare selections

Open **Your music** after joining:

1. Search for an artist in **Find music**, tap the artist to see their albums, then an album to see its songs. Search finds artists only; songs are always chosen from an album.
2. Choose the version you want. If several services offer the same recording, Doom Room chooses a source using the room’s audio quality preference.
3. Use **Add to list** to save a choice for later. Preparation remains available while another participant is playing.
4. Use **Upload a song** for an audio file on the device. Review its details and add it to the private list.
5. Use **Import** beside **Your playlist** to add a list shared from SuShe Online, one song per album. See [importing a list](private-lists.md#import-a-list-from-sushe-online).

**Your playlist** and search share one card: stacked on phones, or side by side on desktop with search on the left and a wider playlist pane on the right. The number of upcoming tracks appears beneath the playlist title. The list has compact rows, followed by **Previously played** and **Removed** once they have songs. On phones the list scrolls with the page and long song titles take up to two lines; on desktop it has its own scrolling area. Drag a song’s row to a new place to reorder the list: with a mouse, press and move; on a touch screen, press and hold the song, then drag (a plain swipe scrolls). On phones, the handle (**⠿**) at the start of each song picks it up at once. Hold it near the top or bottom of the screen to scroll further. The other songs slide aside to show where it will land. The **✕** at the end of a row removes the song (**Undo** at the bottom of the screen puts it back in its place for a few seconds), and the **⇄** beside it replaces the song in the same place: choose another song from the album for catalogue tracks, or upload and review a new file for uploaded tracks. **Clear list** beside the playlist title empties the list and its history after a confirmation, to start from scratch. There is no separate edit mode or list screen.

On phones, tap **Search for an artist** under the playlist title to open a fresh search. Type an artist and use the keyboard's Search key. The keyboard closes to make room for results. **×** clears both the field and the results and keeps the keyboard ready.

Tap **›** to open an artist or album. Use **‹** or Back to return to your previous position in the list. An album lists its songs by track number with their version and length; **+** at the end of a row adds a song and turns into a green **✓**. During your turn, **▶** to its left plays the song. A message stays visible if a save needs attention (retry it from the playlist after **Done**). **Upload a song** follows the results.

**Done** or Back from the artist results closes search and returns to the playlist showing the songs you added. The next search opens empty.

Artist search shows up to 30 matches. Longer album and track lists show the first 50 rows immediately and reveal more as you scroll. **Show more** reveals another batch of loaded rows. **Add album** applies to the full track list.

Use **Filter loaded releases** to find an album by name, edition or year. Sort by title or year. Counts and filters cover the releases loaded so far. With MA 2.11, choose **Load older releases** to get the next page from Deezer. For artists in the MA library, **Explore MusicBrainz discography** can add releases missing from your services’ listings. Open a release marked **Check availability** to see whether a connected service has it. If the list expires, reopen the artist.

When several music services have the same album, you can play or add individual songs as soon as the first track list appears. Doom Room checks the other services in the background. **Add album** becomes available when those checks finish. If a service could not be reached, a notice tells you the list may be incomplete.

When an artist has several release types, **Release type** shows standard albums first if available. Regular remasters stay in **Albums**. Deluxe editions, expanded editions and box sets appear under **Special editions**. Switch to singles, EPs, live albums, compilations, soundtracks or **All releases**. Releases without a known type appear under **Unclassified** in mixed lists. Back from a release restores the filter and your place in the list.

See [private lists](private-lists.md) and [uploaded audio](uploaded-audio.md). Finding and playing music needs a Music Assistant connection: until the host connects one in **Settings**, search is unavailable and says so. Songs saved from the demo catalogue of earlier versions stay in lists as unavailable entries you can remove or replace.

## Play a turn

Only the current participant can start a track or reveal its details. Participant playback controls are available only during their turn, and search results show **Play** only then. Choose **Play** from a search result, or **Play your next pick** (**Play pick** on phones) in the player to start your next pick: the first song in **Your playlist**. On a phone with an empty playlist, the player offers **Find song** in its place, which opens search.

On phones, the compact participant player places **Finish** / **Pass** alongside the playback controls, with captions beneath their icons. **Reveal details** has its own bottom row; switching Secret playback off removes that row and makes the player shorter. The playback state and notices (such as **Paused** or **Connection lost**) sit between the elapsed and total times under the progress bar; whether the song is hidden or revealed shows on the Reveal button.

On phones, while someone else has the turn, the player shows whose turn it is, whether they are choosing or playing, how many turns until yours, your next pick and the speaker. When your turn starts, the player shows its controls and its border lights up, the browser tab title starts with **● Your turn**, and phones that support it vibrate briefly. If search covers the player or you have scrolled past it, a **Your turn** bar at the bottom of the screen names your next pick with **Play pick**, or offers **Find song** when your playlist is empty. The bar closes once your song starts. Dragging a song to the top changes which saved track comes first without starting playback. Playing takes over the chosen Music Assistant speaker or group with one track, replacing its existing queue and disabling repeat, shuffle, and autoplay.

The shared display shows **Track details hidden.** until playback reaches **70%**, or the current participant selects **Reveal details** earlier. Auto-reveal is enabled by default; switch it off in **Settings → Playback → Automatically reveal at 70%** for manual-only reveal. A subtle marker on the progress bar indicates the threshold and disappears after either kind of reveal, or when auto-reveal is disabled. Tracks with unknown duration or unavailable progress remain manual. Enabling auto-reveal during a track already beyond 70% reveals it; disabling it does not hide a track already revealed. Host players never show track names, artist names or artwork.

Hiding tracks is optional. Switch off **Settings → Playback → Hide track details until revealed** (Secret playback, on by default) and the room display shows each song's title, artist and artwork as soon as it starts. Participants no longer see **Reveal details**, and the 70% marker and automatic reveal no longer apply, so that setting is greyed out. Switching Secret playback off during a hidden song reveals it right away. Switching it back on never hides a song already shown; the next song starts hidden. The host desk is unchanged.

If cover artwork is unavailable, the revealed title and artist appear on the display’s spinning record label. Pause freezes progress. Resume is explicit, including when Music Assistant has parked a long-paused stream. Use **Finish turn** to stop the track controlled by the app and pass to the next person, or **Pass turn** to advance without playing a track. Both ask for confirmation, because a passed turn cannot be taken back. Other Music Assistant and speaker interfaces may independently show track information before reveal.

The display smooths progress locally between playback updates. Before reveal, it eases toward received positions without exposing elapsed time or duration; afterward it uses a bounded local clock and gently corrects ordinary timing differences. Stale updates stop animation rather than implying continued playback. This visual smoothing does not trigger reveal or advance turns.

Reveal follows the current participant's user identity across signed-in devices. Everyone can prepare their own playlist while waiting; only the current participant can play or reveal their track. The host has separate transport controls and no reveal button. A reveal request shows **Revealing…** until confirmed; **Details revealed** means the server has already accepted the reveal, including automatic reveal.

When a song finishes naturally, **When a song ends** determines whether to pass the turn or continue the current participant's playlist. Music Assistant can take a few seconds to confirm the end. Pausing, stopping, a playback error, or a lost connection does not count as completion.

### Audio quality

**Settings → Playback → Prefer lossless audio** is on by default for the whole room. When several services offer the same recording, Doom Room prefers the highest reported lossless quality. For slower connections, switch it off to prefer a compressed version. If only lossless audio is available, the song can still play. Music Assistant controls the actual stream, so this setting cannot enforce a bandwidth limit.

Changes apply when Doom Room next selects a source, including for saved songs with verified alternatives. Music already playing or queued on the speaker keeps its source. Uploaded songs always use the original file.

### Automatic play

Choose one option under **Settings → Playback → When a song ends**:

| Option | After a natural ending |
| --- | --- |
| **Pass turn and wait** (default) | Move to the next participant; they choose when to start a song. |
| **Play the next participant’s song** | Move to the next participant and play their first upcoming playlist track. Continue in listening order while each participant has a song ready. |
| **Continue current participant’s playlist** | Keep the current participant and play their next upcoming track. If their playlist is empty or the track cannot play, keep their turn and wait. They can choose another song or finish their turn. |

Automatic playback works as if the participant chose **Play your next pick**: the track moves to **Previously played**, starts hidden if Secret playback is enabled, and follows the usual reveal settings. Played tracks do not loop. Existing automatic-play preferences carry over: on becomes **Play the next participant’s song**, and off becomes **Pass turn and wait**.

In either automatic mode, Doom Room can send one upcoming catalogue song to Music Assistant while the current song plays. Anyone with independent Music Assistant queue access may see it. Your playlist stays editable. MA 2.11 lets some speakers replace a song even after buffering it. **Once the speaker locks in that song, it may play even if you change the playlist, listening order or setting.** Switching to **Pass turn and wait** then takes effect after that song. **Stop song** stops playback immediately.

An empty playlist, a pending review, an unavailable source or a speaker that isn’t ready prevents a new automatic start. Automatic playback does not skip an unavailable first song. **Stop song**, **Finish turn**, **Skip turn** and **Pass turn** never start the next song. Adding a song to an empty playlist while waiting does not start it automatically.

The host and current playing participant can adjust volume when the selected speaker supports it. **Mute** sets volume to zero; **Unmute** restores the last nonzero level observed by that player UI (or 35% if none is known). The remembered level resets when the output changes. Group destinations use group volume.

Both players offer **Pause / Resume** and **Stop song** controls, separate from finishing or skipping the turn. Stopping keeps the current participant's turn; the participant chooses and starts a selection again. A successfully started saved selection remains in **Previously played** history. Previous-track, repeat and shuffle controls are not exposed.

The current participant can move within their playing song by clicking, tapping or dragging the progress bar in **Your music**. The line thickens on hover, focus or drag. A bubble shows the chosen time, and the speaker moves when the drag ends. With the keyboard, the arrow keys move 5 seconds and Page Up/Page Down 30 seconds; the speaker moves shortly after the last key press, and Escape cancels. While the speaker moves, the status shows **Moving to 2:14…**. If the song is hidden and automatic reveal is on, the bubble shows **Reveals the song** past the reveal marker: releasing there reveals it on the room display. A paused song cannot be moved (Music Assistant would start playing it), and the host and other participants cannot seek. If the speaker refuses or does not confirm the move, the song keeps playing from where it was.

When **When a song ends** is set to **Continue current participant’s playlist**, **Play your next pick** becomes **Next track** while a song plays or is paused. It starts the participant's next upcoming track at once, without asking, and keeps their turn. In the other modes, **Play your next pick** still asks before replacing the current song.

**Host desk** shows playback progress and whether the song is hidden or visible on the room display. Exact times appear after the participant reveals the song. **Stop song — keep turn** is directly available and asks for confirmation. **Skip turn** stops the app-owned song and passes control to the next participant; it asks for confirmation, including while the participant is still choosing. The host player has **Pause / Resume** and **Stop song** but no Play button, because only the current participant starts their song.

### Change speakers during a song

Open **Settings → Playback**, choose another **Speaker or group**, and confirm the move. **Moving playback…** stays visible until Music Assistant confirms the song on the new speaker. The same song continues from its playback position, with the participant's turn, revealed details and playlist history kept. This uses Music Assistant's native queue transfer, not a crossfade or a new Play. A short interruption and small position rounding are possible; timing depends on the speaker, music source and network.

Moving playback requires **Music Assistant 2.10.8 or later** and a supported playback API. The destination keeps its own volume. The move replaces its existing queue and may change active grouping when you choose a group member. A paused song can move to an idle, ungrouped speaker without starting audio; otherwise resume it first or choose another target. Connection and file-playback address settings remain locked during app-owned playback.

If the move cannot be confirmed, the song may be on either speaker. Doom Room checks both queues automatically without repeating the move or passing the turn. If playback moved but the speaker choice could not be saved, controls stay on the new speaker. **Refresh speakers** retries saving that choice without moving audio again; do this before restarting the app.

### Playback problems

Doom Room reconnects automatically. When it can verify the same catalogue song, controls return at the speaker’s current position. If playback ended during the interruption or changed elsewhere, the participant keeps their turn. **Settings → Playback → Details** shows a diagnostic code while there is a problem.

If a speaker is offline, a group was deleted or a transfer is unavailable, choose another **Speaker or group** for the next song. This does not move, restart or stop the old audio. Check the former speakers in Music Assistant if they are still playing.

If another source changes playback, its audio is left untouched and the app does not request recovery unnecessarily. A confirmed protective stop after queue-policy changes also keeps the turn; the participant can select a song again. Saved selections and browsing are retained.

## Returning to the room

There is no Create/Start/End session step. The room and join/display links persist. Returning participants use their name and PIN to access the same playlist, with remembered browsers continuing automatically.

Lists, users, settings, and order survive restart, while playback and reveal reset. Include the app in Home Assistant backups. To return on another device, select yourself and enter your PIN. The host can replace forgotten PINs in Settings without deleting songs or changing playback. Lists are automatic; there is no recovery-key or list-switching workflow.

Settings has five sections: **Playback** for the active speaker/group, automatic reveal and automatic play; **Users** for name/avatar rows and account actions; **Music Assistant** for connection setup; **Access & network** for guest links and uploaded-file connectivity; and **Appearance** for the animated display background and room logo. Initial setup opens Music Assistant; configured installations open Playback. Use the section navigation on the left (above the content on smaller screens); switching sections keeps unfinished form edits. Connection and speaker status appear in their respective sections.

To permanently remove someone and their playlist, use **Host → Settings → Users → Manage → Delete user** and confirm. This deletes their history and uploads, signs out their devices and removes any listening-order seat. A fresh registration can reuse the deleted name and starts with an empty playlist.
