# VastSDK for the Web

A native VAST 4.3 linear-video ad SDK for browsers — desktop, mobile and
smart-TV web apps. No Google IMA, no VPAID, no iframes.

It is the web counterpart of [VastSDK-apple](https://github.com/KhorenAs/VastSDK-apple)
and [VastSDK-android](https://github.com/KhorenAs/VastSDK-android) and behaves the
same way: the three share the specification, the test fixtures and every
behavioural decision, and every core test suite of the other two is ported here
against the same files. Where the web needs something native platforms do not —
or cannot do something they can — this README says so.

4.3 is what it implements; 2.0, 3.0 and every 4.x **parse through the same
version-tolerant path**, because real ad servers still send them. An element the
SDK does not know is skipped rather than rejected; the only document it refuses
outright is one whose root is not `<VAST>` — VAST 1.0's
`<VideoAdServingTemplate>` — which gets VAST error 102.

## Packages

```
@kinodaran/vast-core      pure TypeScript: parser, wrapper chains, macros, tracking — no player, no network
@kinodaran/vast-kit       the session: plays a break over the host's player, beacons, the ad UI
@kinodaran/vast-videojs   Video.js 7 and 8 adapter — the replacement for videojs-ima
demo/                     Video.js page with the Apple and Android demos' scenarios
```

The SDK ships ES2017 output, ESM and CommonJS, and type declarations.
The browser loads dash.js on demand when it selects a DASH ad.

### Installing

Download all three packages from [VastSDK Web 0.4.0](https://github.com/KhorenAs/VastSDK-web/releases/tag/v0.4.0)
and install them together. Version 0.4.0 adds [video quality and startup fallback](#video-quality-and-startup-fallback).
See the [measurement migration guide](docs/measurement.md) for the observer API and verification codes.

```bash
npm install ./kinodaran-vast-core-0.4.0.tgz ./kinodaran-vast-kit-0.4.0.tgz ./kinodaran-vast-videojs-0.4.0.tgz
```

To build the same three packages locally, run

```bash
npm install && npm run build
npm pack --workspace @kinodaran/vast-core --workspace @kinodaran/vast-kit --workspace @kinodaran/vast-videojs
```

Install the resulting files using the command above. This release uses GitHub release assets.

## Playing a break with Video.js

```ts
import { createVastVideojs } from '@kinodaran/vast-videojs'

const vast = createVastVideojs(player)

player.one('play', () => {
  vast.session.playBreak(prerollTagUrl, { position: 'preroll' })
})
```

That is the whole integration for a pre-roll. The break plays over `player.el()`
— so it follows the player into fullscreen — in a `<video>` element of the
session's own. The film is **paused, never unloaded**: VHS keeps its buffer, EME
keeps its keys, and the content resumes from the frame it stopped on with no new
licence request. That is the difference from an IMA integration, which swaps the
ad into the content element and has to rebuild the DRM stream afterwards. The
one exception is a film in a PiP window in Safari — see
[Picture-in-Picture](#picture-in-picture).

For the length of the break the adapter takes the control bar away, undoes any
`play` on the content (a hotkey, the host's own code), and restores everything
afterwards from what it saved rather than from defaults. Every tap, click or key
on the player calls `session.prepare()`, which is what lets iOS Safari start the
ad with sound — the job IMA gives `initializeAdDisplayContainer()`.

### Picture-in-Picture

When the film is playing in a PiP window and a mid-roll starts, the ad appears in
that window, and the film is back in it when the break ends — whether the ad
played out or was skipped. A viewer who closes the window during the break finds
it still closed afterwards.

How depends on the browser. Chrome moves an open window from one element to
another in place, so the ad takes the window over from its own element and hands
it back. **Safari cannot**: it has one element in PiP at a time, and moving the
window between two elements closes it — animated back into the page — and opens
a new one. So in Safari, and every WebKit browser, the mid-roll plays in the
film's own element and the window never moves:

- The film's source is set back when the break ends and it loads again, so it
  buffers for a moment before it plays on. Its position, loop, speed and volume
  come back as they were.
- Video.js hears none of it. The sources are set past its `src` wrapper, so
  `player.currentSource()` stays the film's — with its `keySystems` — and the
  element's media events, the ad's and the film's reload alike, are kept from
  Video.js and so from every `player.on`: the ad's `ended` is not the film's,
  its `timeupdate` is not film watched, and no `loadstart` puts the poster
  back. Only from Video.js: the events still reach the element's other
  listeners, the browser's among them — Safari's PiP window takes its
  timeline from them. A host listening to the element directly, rather than
  through Video.js, hears the ad; so does any host of `htmlVideoContent`.
- It needs a film the element plays from a URL: a progressive file, or Safari's
  own HLS (Video.js's default there). A film behind a `MediaSource` cannot be
  given back to its element, so the ad uses its own element and Safari's window
  makes its jump. A pod with a selected DASH creative uses the ad's own element.
  If DASH is only a backup, the film keeps its PiP window. While using the
  film's element the SDK skips DASH backups without counting them against
  the retry limit.
- DRM-protected content is lent only with `sameElementPiPForProtectedContent:
  true`: the licence is requested again for the film when it comes back,
  through whatever answered the first request. Check that against your licence
  server before turning it on; until then, protected films in Safari's PiP make
  the jump.

`sameElementPiP` chooses: `'webkit'` (the default) as above, `true` for the
film's element wherever it can be lent, `false` for never. Both options go to
`createVastVideojs`, or to `htmlVideoContent` without Video.js.

Every PiP step is logged (`[VastSDK] PiP: …`) with what the browser reports —
the place to look when a browser does something else with the window.

A mid-roll asked for while the page is hidden does not stop the film until its
ad can be seen: the break waits, with the film playing on, until the page is
shown again or the film opens a PiP window the ad can take over. Firefox's PiP
has no API to take over, so there the break waits for the page. A pre-roll still
starts — the film is waiting for it — and is held until the page is back.

The skip control is on the page, where a PiP window cannot show it, so the
browser draws one in the window once the skip comes due: the session gives
`skipad` in the Media Session API a handler then, and takes it away when the
ad ends. Chrome shows a "Skip Ad" button; Safari puts its window in ad mode —
an "Ad" badge, a yellow timeline and a skip button. Both skip, through
`session.skip()`. Before the skip is due there is nothing to press: a seek
from the window's own controls is put back like any other.

`playBreak` never rejects. It settles when the break is over, however it went:

```ts
const { outcome, adsStarted } = await vast.session.playBreak(tag, { position: 'midroll' })
// outcome: { type: 'completed' } | { type: 'skipped' } | { type: 'failed', error: 303 }
```

A response already in hand goes in as XML:

```ts
vast.session.playBreak({ xml, baseUrl: tagUrl })
```

### Hosted VAST on the web

Pass the player's capabilities with the Kinodaran Ads request. Safari advertises
HLS when its video element supports it. Chrome and Firefox advertise DASH when
Media Source Extensions can play H.264. The hosted VAST can also offer MP4 for
devices without adaptive playback or when a stream fails before playback starts.

```ts
import { webVideoFormats } from '@kinodaran/vast-kit'

const requestBody = {
  ...adRequest,
  device: { ...adRequest.device, platform: 'web' },
  video_formats: webVideoFormats(),
}
// Send requestBody to /serve/ad-request and pass the returned VAST XML to playBreak.
```

### Video quality and startup fallback

The session prefers native HLS on Safari and DASH on compatible MSE browsers.
It checks progressive files against the browser's container and codec support,
then ranks MP4 renditions by player size in device pixels, aspect fit, HTTPS and
bitrate. A hidden mid-roll and later ads in a pod are checked again before they
start. A URL is tried at most once per creative.

Use the same optional settings in the Video.js adapter or in a standalone
session. This example sets a 720p and 3 Mbps limit. Both limits default to
`null`. The other values shown are the defaults.

```ts
import { VastAdSession, type VastMediaSelectionPolicy } from '@kinodaran/vast-kit'

const mediaSelectionPolicy: VastMediaSelectionPolicy = {
  preferAdaptiveStreaming: true,
  automaticBandwidthDetection: true,
  maximumBitrate: 3000, // kbps
  maximumResolution: { width: 1280, height: 720 },
  dataSaver: 'auto',
  enableFallback: true,
  maximumFallbackAttempts: 2,
}
const session = new VastAdSession({
  container: playerBox,
  configuration: { mediaSelectionPolicy },
})
```

- When available, `navigator.connection.downlink` supplies a passive bandwidth
  estimate. Selection uses 80% of that estimate. The SDK sends no speed test.
  With no estimate it relies on the player and the VAST metadata.
- Data Saver follows `navigator.connection.saveData` in `'auto'` mode. Override
  it with `'on'` or `'off'`. It targets up to 854 × 480 pixels (rotated in
  portrait) and 1,500 kbps for progressive files. A single larger file remains
  eligible unless it exceeds an explicit limit.
- Explicit limits exclude known oversized files. DASH evaluates individual
  video representations, leaving audio alone. dash.js adapts to the size of the
  player and the available bandwidth, with a 1,500 kbps preference in Data
  Saver. Native HLS uses the browser's own adaptation. Only limits on declared
  VAST metadata can be checked for native HLS or files with missing metadata.
- Set `preferAdaptiveStreaming` to `false` to try progressive files first.
  By default up to two additional URLs share the creative's original
  `mediaLoadTimeoutSeconds` budget. Fallback stops at the first displayed
  frame or an autoplay refusal. Retries keep the same measurement run and
  tracking state. One exhausted creative reports one terminal error.

### Without Video.js

```ts
import { VastAdSession, VastAdOverlay, htmlVideoContent } from '@kinodaran/vast-kit'

const session = new VastAdSession({ container: playerBox, content: htmlVideoContent(video) })
new VastAdOverlay(session)
playButton.addEventListener('click', () => session.prepare())
```

`content` is any `VastContentPlayer` — two methods, `pauseForBreak()` and
`resumeAfterBreak()`; the optional `videoElement` and `borrowVideoForPiP()` are
what Picture-in-Picture needs. Leave it out and the host pauses and resumes its
own player around `playBreak`.

### Breaks on demand

Calling `playBreak` while a break is on screen queues the new one. Breaks asked
for together play one after another, in order, and **the content comes back once,
after the last** — two breaks asked for together are one interruption to the
viewer. `pendingBreakCount` in the snapshot says how many are waiting.

A `preroll` holds the content from the moment it is asked for. Any other break
leaves the content playing while its response comes back and stops it only once
there is an ad to show: nothing should look as though it stopped for a break that
turns out empty.

## Replacing IMA on kinodaran.com

kinodaran.com today runs Video.js 8 with VHS and contrib-eme (Widevine and
FairPlay), and plays ads through the `videojs-ima` plugin from its own ad
controller. The controller's scheduling stays as it is — the backend's
`preroll`/`midroll`/`endroll` config, `max_count`, `ad_frequency` and the
"rewarded seconds" budget are Kinodaran's rules, not the SDK's. Only the calls
into IMA change:

| Today (`videojs-ima`) | With VastSDK |
|---|---|
| `player.ima(player, { disableCustomPlaybackForIOS10Plus: true, … })` | `const vast = createVastVideojs(player, { overlay: false, configuration: { skipPresentation: 'host' } })` |
| `player.initializeAdDisplayContainer()` | nothing — the adapter calls `prepare()` on every gesture |
| `player.setContentWithAdTag(null, url)` + `requestAds()`, `max_count` times | `for (let i = 0; i < max_count; i++) vast.session.playBreak(url, { position })` |
| `adsManager` events (`STARTED`, `COMPLETE`, `ALL_ADS_COMPLETED`, `AD_ERROR`) | `session.on('adStarted' \| 'adFinished' \| 'allAdsFinished' \| 'adFailed', …)` |
| `getCurrentAd().data.skipTimeOffset`, `getRemainingTime()` | `session.getSnapshot()` — `timeUntilSkip`, `canSkip`, `remainingTime`, `adPosition` |
| `adsManager.stop()` (the skip button) | `session.skip()` |
| `AdsRenderingSettings.bitrate = 6506` | nothing — the session picks the rendition for the player's size |
| `player.currentTime(lastTime)` after the break | nothing — the adapter restores it |
| loading `ima3.js` before the player starts | removed |

Kinodaran's React overlay — the skip button with its countdown and the "ad 1 of
3" counter — can stay. React reads the session directly:

```tsx
const snapshot = useSyncExternalStore(vast.session.subscribe, vast.session.getSnapshot)
// snapshot.canSkip, snapshot.timeUntilSkip, snapshot.remainingTime, snapshot.currentAd …
<button disabled={!snapshot.canSkip} onClick={() => vast.session.skip()}>…</button>
```

With `skipPresentation: 'host'` the SDK leaves the skip control to that button;
without it, drop `overlay: false` and the SDK's own overlay draws everything, in
Armenian on an Armenian page.

kinodaran.com sets `vhs.overrideNative: true` for Safari, so the film plays
through a `MediaSource` there: in Safari's PiP window the ad takes the window
over from its own element, with the jump described under
[Picture-in-Picture](#picture-in-picture), rather than playing in the film's.

Two things to confirm on the live site before switching: that Kinodaran's own ad
server answers credentialed CORS requests (the loader retries without cookies if
it does not, at the cost of a round trip), and that its tracking hosts are all
https (an https page cannot send an http beacon at all).

## The ad UI

```ts
new VastAdOverlay(session, { strings: 'hy', onClickThrough: (url) => open(url) })
```

The overlay draws the badge, the countdown, the skip control, the click layer, a
"Learn more" button and — when the browser refused sound — an unmute control. Two
of those are requirements, not decoration: a skippable ad must be offered a skip
control (§2.3), and the ad must be clickable (§3.10.1).

It draws in the session's layer, above the ad's video and inside the player, so
it follows the player into fullscreen and cannot end up under the host's skin.
Every element has a stable class (`vast-badge`, `vast-skip`, `vast-learn-more`,
`vast-unmute`, `vast-click`) and the look comes from CSS custom properties
(`--vast-fg`, `--vast-chip-bg`, `--vast-skip-bg`, `--vast-skip-ready-bg`,
`--vast-skip-border`, `--vast-skip-bottom`, `--vast-inset`, `--vast-focus`,
`--vast-font`), so the host owns the style while
the SDK owns the behaviour. Strings ship in English and Armenian, the same as the
Apple SDK's.

The skip control is measured where it is drawn: a host stylesheet that hides or
shrinks it below 24×24 px (WCAG 2.5.8) is reported through
`skipControlUnavailable` rather than silently leaving a skippable ad unskippable.

Who draws the skip control is `skipPresentation`: `'sdk'` (the default), `'host'`
— the host reads `canSkip` and `timeUntilSkip` and calls `skip()` — or
`'unsupported'`, which refuses a skippable ad with error 200 rather than playing
it without one. A response carrying the `uiSettings` UI-hidden key hands the
whole UI to the host, but only when the host has set `allowsHiddenUi`: a vendor
key cannot take the §2.3 promise away from a host that never agreed to keep it.

## What the session holds the line on

- **No seeking, no speed-up.** The ad element has no controls or remote
  playback, Picture in Picture only to take over a window the film already has
  open, and the content's control bar is gone for the break.
  `permitsPlaybackControls` in the snapshot is `false` throughout — and in the
  gap between two queued breaks. What no viewer can reach, devtools or a
  "skip ads" extension still can, so a seek the session did not make is put
  back where playback had reached and a playback rate goes back to 1× — the
  web's version of Media3 refusing seeks during an ad. A seek on the hidden film
  is undone when the break ends.
- **Nothing unwatched.** A hidden tab keeps decoding video with sound, so the
  session holds the ad while the page is hidden and resumes it when it is back —
  not reported as a pause, because nobody paused. An ad in a PiP window is seen,
  and plays on. A mid-roll asked for on a hidden page waits to start until it
  can be seen. Clicking through to the advertiser opens a tab, which hides the
  page, which holds the ad.
- **Autoplay.** Where the browser refuses sound, the ad starts muted and the
  overlay offers to unmute. A muted start is not a §3.14.1 `mute` — the viewer
  chose nothing — and unmuting is reported as `unmute`. Where it refuses even
  muted playback, the ad fails with 405 and the content plays.
- **The system's media controls.** Media keys, a headset, the lock screen and the
  OS media hub name the ad while it plays, and cannot seek past it
  (`mediaSession: 'describesAd'`, the default). The actions that would get past
  it have no handler rather than one that does nothing, because Chrome draws a
  button for every action with a handler. `skipad` gets the real skip once the
  ad's skip control is due.
- **iPhone fullscreen.** iPhone Safari plays `<video>` fullscreen in a layer the
  page cannot draw over, so a break leaves it first — as IMA does on iOS.

## Television

On a smart-TV browser the overlay's skip control takes focus when it unlocks. A
transparent click layer under a remote can never take focus, so on a TV with
`clickPresentation: 'surface'` the session reports `clickThroughUnavailable`. Use
`'host'` with a focusable control of your own, or `'disabled'` to opt out
knowingly.

## Knowing what was reported

```ts
session.on('reported', (kind, ad) => { /* … */ })
```

Called once per distinct kind, in the order the beacons went out, whether or not
the network accepted them. A response with three `<Impression>` URLs is three
beacons and one impression. The rest of the state is in `getSnapshot()`, which
returns the same object until something changes — `useSyncExternalStore`-ready.

## Measurement

Pass a `VastMeasurementV1` adapter to `createVastVideojs` or `VastAdSession`.
A presentation receives one stream of playback events regardless of the
number of tracking URLs. Host measurements can report one viewability outcome
per ad independently of verification. Vendor code execution stays in the host.

See the [integration guide](docs/measurement.md) for migration, first-frame
handling, macro values, PiP and controls, and the
[local mock adapter](examples/MockMeasurementAdapter.ts) for a runnable example.

## Delivery and privacy

Beacons go out as `fetch` with `keepalive`, so a tab closing the moment an ad
completes does not take the `complete` request down with it. What fails is kept
in a `localStorage` retry queue — Android's format — and sent again on a later
flush, across page loads. Retries are rationed: one batch of at most 50, at most
every 30 seconds per page, and a beacon that fails five of them is let go. An
ad blocker turns every tracker it knows into one that never answers; unrationed,
that backlog went out again with every new beacon.

**A browser knows less about delivery than an app does.** Tracking hosts send no
CORS headers, so beacons go out `no-cors` and their responses are opaque: the
page learns that a server answered, never which status. The native SDKs retry a
5xx; here any answer is final and only a request that got none is retried. A host
with its own pipeline supplies a `VastBeaconTransport`.

The SDK collects nothing of its own; [PRIVACY.md](PRIVACY.md) has what leaves the
browser, what is stored, and for how long.

## Building

```bash
npm install
npm test            # every package, under jsdom
npm run typecheck   # the whole repository as one program
npm run build       # ESM + CJS + .d.ts for each package, and the demo
npm run demo        # http://localhost:5173
```

Node 20 or later. Packages import each other from source in tests, typecheck and
the demo, so a change in `vast-core` is checked against `vast-kit` before
anything is built.

## Known issues

**HLS creatives play only where the browser plays HLS itself** — Safari. The ad
element has no hls.js behind it, so an ad offering only an `.m3u8` is a 403 in
Chrome and Firefox; one offering an `.mp4` too plays the `.mp4`.

**The AdChoices icon is parsed but not drawn.** As on Apple and Android.

## License

MIT — see [LICENSE](LICENSE).
