# Integrating Web VAST measurement

The public SDK owns playback, VAST parsing and beacon delivery. The host owns the measurement service, permission checks, vendor policy and viewability calculation. The SDK never downloads or executes vendor JavaScript.

## Enable or withdraw measurement

Set `measurementReportingEnabled: false` when creating a session or Video.js integration if policy prohibits measurement. It defaults to true. Set `session.measurementReportingEnabled = false` to finish an active or loading adapter immediately, expire its callbacks, clear pending results and suppress measurement macros and result URLs. Re-enabling applies to the next creative. Ordinary playback tracking continues. Already dispatched requests cannot be withdrawn.

Returning `false` from `isReady()` withdraws adapter support and capability claims. This still allows independent host viewability and unsupported-verification reports. Use the reporting switch to suppress both. The default transport makes one attempt per verification or viewability result URL and never stores those URLs for retries.

## Try the local example

The [mock adapter](../examples/MockMeasurementAdapter.ts) collects media events in memory and releases its DOM references on finish. Use one instance per player.

~~~ts
import { createVastVideojs } from '@kinodaran/vast-videojs'
import { MockMeasurementAdapter } from './examples/MockMeasurementAdapter.js'

const measurement = new MockMeasurementAdapter()
const vast = createVastVideojs(player, { measurement })
const result = await vast.session.playBreak({ xml }, { position: 'preroll' })
console.log(result.outcome.type, measurement.events.map(event => event.type))
vast.destroy()
~~~

A plain player can pass `measurement` to `new VastAdSession({ container, content, measurement })` or set `session.measurement` before requesting a break. A change of adapter takes effect on the next creative. Destroy the player to terminate current work when permission changes. Enforce network permissions in the host transport as well, including queued retries.

## Migrating from 0.2.0

Existing `VastMeasurement` observers keep the original `begin`, `record` and `finish` signatures, the original `start` object and the original `VastMeasurementEvent` union. Their events now follow observed playback even if the VAST tag has no corresponding URLs. A legacy observer alone cannot advertise OMID. The SDK opens the observation before media loading, so even a pre-frame failure can produce a matching begin and finish.

For the expanded contract implement `VastMeasurementV1`. Its synchronous `isReady()` method opts in. Type `begin` with `VastMeasurementContextV1` and `record` with `VastMeasurementEventV1`. Use `surfaceChanged` for updated player bindings. Consumers switching exhaustively on `VastBeaconKind` should also handle `viewable` and `notViewable` alongside `viewUndetermined`. The existing `reported` listener still describes outbound beacons only.

## Readiness and verification

1. Prepare the host's service and obtain permission before asking for a tag. Return `false` from `isReady()` if the adapter cannot start. Playback continues without it. A ready local observer, such as the mock, omits `omidPartner` and makes no OMID claim.
2. A real OMID integration supplies its partner name/version and the supported `verificationVendors` keys. The player expands `[OMIDPARTNER]`, `[APIFRAMEWORKS]` and `[VERIFICATIONVENDORS]` at initial and Wrapper request time. The per-ad snapshot is checked again at begin and used on tracking requests. Unknown values are `-1`. A ready OMID adapter advertises framework `7`. Vendor keys are individually encoded and separated by literal commas. A tag cannot grant capabilities by naming a vendor.
3. A nonempty `verificationVendors` list restricts selection to those exact vendor keys. An omitted or empty list leaves selection open and advertises no vendor keys. Use `acceptsVerification(verification, resource)` to enforce the publisher's policy. Each `context.resources` entry pairs a verification with its first eligible HTTPS OMID JavaScript resource. Pass the opaque parameters unmodified to the host integration. The raw `context.verifications` list is metadata and can include unsupported resources.
4. Capture the original context in the verifier callback. Use `context.reportVerificationExecuted(verification)` for confirmed success or `context.reportVerificationNotExecuted(verification, reason)` for an observed failure. The result belongs to that verification and presentation. The first result wins. Duplicates, stale callbacks and foreign verification objects return `false`. Never use the current session token to complete an older task.

| VAST 4.3 reason | Meaning | Who supplies it |
| --- | --- | --- |
| 1 | Publisher rejected the resource | Policy callback or adapter |
| 2 | Unsupported framework or language | SDK when support is unavailable, or adapter |
| 3 | Resource load failed | Adapter after an actual load attempt |

Use `VastNotExecutedReason` constants from `@kinodaran/vast-core`. Older numeric values changed. The deprecated `NOT_EXECUTED` alias now means unsupported (2). The SDK expands `[REASON]` only for failure notifications, once per unique URL for that verification after impression. It never guesses whether an external script succeeded.

## First frame and media events

Each attempted creative has its own `context.token` and one matching `finish()`. The same element can serve different pod members. Bind by token, even if the VAST ad ID repeats. Release observers, references and asynchronous work on finish, including failure, cancellation and player disposal. Adapter errors are isolated from playback.

The player reports `loaded` on media readiness. With `requestVideoFrameCallback` it waits for both frame presentation and playback. Older engines use decoded media, the `playing` signal and an advancing clock as a fallback. The first eligible sample yields `impression` followed by `start`. No impression arises from tag resolution, a play request or loading alone.

A continuously played 20-second ad reports quartiles after 5, 10 and 15 seconds. Completion uses `{ type: 'quartile', event: 'complete' }` on a natural end after the third quartile with at most 300 ms since the last covered playback position. A stall or skip at 19.4 seconds cannot cause completion. Pause, resume, buffering transitions, effective volume (0 to 1), player state, click-through, skip and failure are separate events. A custom interaction is distinct from a click-through. An event with three VAST trackers reaches the observer once and the transport three times.

## Surfaces and viewability

Bind to `videoElement` and `slotElement` from the current context. They identify the playing video and the ad layer, including a video borrowed for picture-in-picture (PiP). Follow `surfaceChanged` when player state, Video.js technology or controls change. The default overlay identifies individual visible controls and excludes the full-surface click layer. An integration decides which controls qualify as friendly obstructions. PiP omits page controls.

~~~ts
const remove = session.registerMeasurementControl(skipButton, 'videoControls')
session.refreshMeasurementSurface() // after host UI or layout changes
remove() // when removing the button
~~~

For one independently measured outcome, use `context.reportViewability(result)` or capture `session.measurementToken` at ad start and call `session.reportViewability(token, result)`. The latter works without an adapter. Reports before impression, for other tokens, or after finish are rejected. Supply a final value only when the host has evidence.

| Result | VAST URL group | Delivery |
| --- | --- | --- |
| `viewable` | `Viewable` | Immediately after confirmation |
| `notViewable` | `NotViewable` | At finish, when the full interval was measurable |
| `viewUndetermined` | `ViewUndetermined` | At finish, including when no result arrived |

The first accepted result selects exactly one group. A finished ad, a successful verifier, PiP or a click cannot establish viewability by itself. If the outcome depends on the final event, submit it synchronously from the terminal `record` callback or the host's `adFinished` listener before `finish`. An empty group produces no request.

See the [IAB VAST 4.3 specification](https://iabtechlab.com/wp-content/uploads/2022/09/VAST_4.3.pdf) for verification, macros and viewable impressions.
