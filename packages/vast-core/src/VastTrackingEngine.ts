import { skipOffsetSeconds } from './VastAd.js'
import type { VastAd } from './VastAd.js'
import type { VastBeacon, VastBeaconKind } from './VastBeacon.js'
import { VastError } from './VastError.js'
import type { VastTick } from './VastTick.js'
import { VastTrackingEvent } from './VastTrackingEvent.js'
import { VastNotExecutedReason } from './VastVerification.js'

/** Where each quartile falls, as a fraction of the creative, in the order they fire. */
const QUARTILES: readonly (readonly [number, VastTrackingEvent])[] = [
  [0.25, 'firstQuartile'],
  [0.5, 'midpoint'],
  [0.75, 'thirdQuartile'],
]

/**
 * Decides which beacons a playback session owes, from a stream of ticks.
 *
 * Pure and deterministic: no IO, no player, no wall-clock reads of its own. Feed
 * it a tick sequence and it returns the beacons — which is exactly how the seek
 * and asset-swap rules are tested.
 *
 * Holds mutable state; a session drives one engine and nothing else touches it.
 */
export class VastTrackingEngine {
  /**
   * A jump larger than this, relative to what elapsed wall-clock allows, is
   * treated as a seek rather than playback.
   */
  static readonly SEEK_TOLERANCE: number = 0.75

  /** @deprecated Kept for existing clients. A percentage cannot establish a natural end. */
  static readonly COMPLETION_THRESHOLD: number = 0.97

  /** Maximum unsampled tail accepted on a natural end (200 ms clock and 100 ms jitter). */
  static readonly SELF_COMPLETION_MARGIN: number = 0.3

  private _duration: number
  private _watched = 0
  private _isFinished = false
  private _completed = false

  private readonly fired = new Set<VastTrackingEvent>()
  private readonly firedProgress = new Set<number>()
  private firedImpression = false
  private previous: VastTick | null = null

  /** True when the caller pinned the duration, in which case reported values are ignored. */
  private readonly durationIsPinned: boolean

  /**
   * @param duration Pins the duration; the player's reported figure is then ignored.
   * @param measurementWillRun Whether something is going to execute the ad's
   *   verification resources.
   *
   *   The engine cannot know this — running verification code means an Open
   *   Measurement integration, which lives above this layer — so it is stated by
   *   whoever built the engine. When nothing will run them, the vendors are owed
   *   `verificationNotExecuted` rather than silence.
   */
  constructor(
    private readonly ad: VastAd,
    duration: number | null = null,
    private readonly measurementWillRun: boolean = false,
    /** One semantic transition, independent of how many tracker URLs exist. */
    private readonly onEvent?: (event: VastBeaconKind) => void,
    /** The browser can distinguish a full-duration sample from an actual ended event. */
    private readonly waitForEnd = false,
  ) {
    this._duration = duration ?? ad.linear.duration
    this.durationIsPinned = duration !== null
  }

  /**
   * Starts from `<Duration>` and is replaced by the player's own figure as soon
   * as one is available: the declared value is advisory, and quartiles computed
   * against the wrong length land in the wrong places.
   */
  get duration(): number {
    return this._duration
  }

  /**
   * How far into the creative the viewer has actually got, in seconds.
   *
   * A high-water mark over *covered* timeline, which is the distinction §3.14.1
   * is really drawing with "played continuously": buffering does not skip any
   * of the creative, whereas seeking does.
   *
   * - A stall leaves the playhead where it was; when it resumes, the next
   *   position is still contiguous, so coverage continues.
   * - A forward seek lands beyond what wall-clock time could account for, so it
   *   never extends coverage — and cannot afterwards, because the mark only
   *   moves within reach of where it already was.
   */
  get watched(): number {
    return this._watched
  }

  get isFinished(): boolean {
    return this._isFinished
  }

  /** Distinguishes a natural end from an error or a skip. */
  get completed(): boolean {
    return this._completed
  }

  // MARK: - Input

  advance(tick: VastTick): VastBeacon[] {
    if (this._isFinished) return []

    // The host replaced the player item mid-ad. Nothing after this point can
    // be attributed to our creative, so stop and report.
    if (tick.itemIsOurs === false) return this.fail(VastError.MEDIA_FILE_DISPLAY_PROBLEM)

    const beacons: VastBeacon[] = []
    try {
      const reported = tick.duration
      if (!this.durationIsPinned && reported !== null && reported > 0) {
        this._duration = reported
      }

      if (tick.rate > 0) {
        beacons.push(...this.startIfNeeded())
        this.advanceWatched(tick)
      }

      beacons.push(...this.quartileBeacons())
      beacons.push(...this.progressBeacons())

      // A reported full-duration sample also works for clock-only users.
      // A near-end sample, even 99%, can still be followed by a skip or a stall.
      if (!this.waitForEnd && this._duration > 0 && this._watched >= this._duration) {
        beacons.push(...this.finish())
      }
    } finally {
      this.previous = tick
    }
    return beacons
  }

  /**
   * The creative is ready and playback is about to begin (§3.14.1 `loaded`).
   *
   * Not host-reportable, and not derivable from a tick either — readiness is
   * something only whoever loaded the media knows.
   */
  creativeDidLoad(): VastBeacon[] {
    if (this._isFinished) return []
    return this.fire('loaded')
  }

  /**
   * The player reported that the item played to its end.
   *
   * This is the authoritative end of the creative. Accumulated watch time cannot
   * be used on its own: every buffering stall is excluded from it by design, so
   * on a stuttering connection the threshold is never reached and the ad would
   * hang on its last frame forever.
   *
   * `complete` still requires the creative to have actually been watched
   * through — reaching the end by seeking is not completion (§3.14.1).
   */
  playbackDidReachEnd(): VastBeacon[] {
    if (this._isFinished) return []
    // A 2 s clip often ends between the samples at 1.8 and 2 s. Conversely,
    // even 97% of a long clip can leave seconds of playback unaccounted for.
    if (!this.firedImpression || !(this._duration > 0 && this._watched >= this._duration * 0.75) ||
        this._watched < this._duration - VastTrackingEngine.SELF_COMPLETION_MARGIN) {
      return this.fail(VastError.MEDIA_FILE_DISPLAY_PROBLEM)
    }
    this._watched = this._duration
    return [...this.quartileBeacons(), ...this.progressBeacons(), ...this.finish()]
  }

  /** A stalled playhead is never evidence of the final frame. */
  playbackDidStall(): VastBeacon[] {
    return this.fail(VastError.MEDIA_FILE_TIMEOUT)
  }

  userDidSkip(): VastBeacon[] {
    if (this._isFinished) return []
    this._isFinished = true
    // A skipped ad may still owe progress beacons that its watched time
    // already earned (§3.14.1), so those are emitted before `skip`.
    return [...this.progressBeacons(), ...this.fire('skip')]
  }

  /**
   * Reports a player-operation event the engine cannot observe from ticks —
   * mute, pause, fullscreen and friends (§3.14.1 "Player Operation Metrics").
   *
   * Quartile and lifecycle events are derived from playback instead and are not
   * accepted here, so a host cannot fabricate a billable impression.
   */
  report(event: VastTrackingEvent): VastBeacon[] {
    if (this._isFinished || !VastTrackingEvent.isHostReportable(event)) return []
    return this.fire(event)
  }

  fail(error: VastError): VastBeacon[] {
    if (this._isFinished) return []
    this._isFinished = true
    this.onEvent?.({ type: 'error', error })
    return this.ad.errors.map((url) => this.beacon({ type: 'error', error }, url))
  }

  /** `<CustomClick>` — an interaction the host saw and the engine cannot. */
  reportCustomClick(): VastBeacon[] {
    if (this._isFinished) return []
    return this.ad.linear.customClicks.map((url) => this.beacon({ type: 'customClick' }, url))
  }

  // MARK: - Rules

  /**
   * Extends coverage to this tick's position when the position is within reach
   * of the mark — that is, when elapsed wall-clock time at the current rate
   * could plausibly have carried the playhead there.
   *
   * A rewind lands below the mark and leaves it untouched. A forward seek lands
   * above what elapsed time allows and is refused, permanently: the mark can
   * only ever advance from where it already is, so no later tick can smuggle
   * the skipped span back in.
   */
  private advanceWatched(tick: VastTick): void {
    const previous = this.previous
    if (previous === null) {
      this._watched = Math.max(this._watched, Math.min(tick.adTime, VastTrackingEngine.SEEK_TOLERANCE))
      return
    }
    const elapsed = Math.max(0, tick.wallClock - previous.wallClock) * tick.rate
    // A jump directly onto the last frame must not consume the normal
    // seek tolerance to turn an unwatched tail into a completion.
    const tolerance = tick.adTime >= this._duration - VastTrackingEngine.SELF_COMPLETION_MARGIN
      ? Math.min(VastTrackingEngine.SELF_COMPLETION_MARGIN, this._duration * 0.25)
      : VastTrackingEngine.SEEK_TOLERANCE
    const reachable = this._watched + elapsed + tolerance
    if (tick.adTime > reachable) return
    this._watched = Math.max(this._watched, tick.adTime)
  }

  private startIfNeeded(): VastBeacon[] {
    const beacons: VastBeacon[] = []
    if (!this.firedImpression) {
      this.firedImpression = true
      this.onEvent?.({ type: 'impression' })
      beacons.push(...this.ad.impressions.map((url) => this.beacon({ type: 'impression' }, url)))
      // Reported with the impression, not later: the vendor is deciding right
      // now whether this session counts as measured.
      beacons.push(...this.verificationsNotExecuted())
      beacons.push(...this.viewabilityUndetermined())
      beacons.push(...this.fire('creativeView'))
    }
    beacons.push(...this.fire('start'))
    return beacons
  }

  /** A standalone engine with no adapter cannot run verification code. */
  private verificationsNotExecuted(): VastBeacon[] {
    if (this.measurementWillRun) return []
    const beacons: VastBeacon[] = []
    for (const verification of this.ad.adVerifications) {
      for (const url of new Set(verification.notExecutedTrackers)) {
        beacons.push(this.beacon({ type: 'verificationNotExecuted', reason: VastNotExecutedReason.RESOURCE_NOT_SUPPORTED }, url))
      }
    }
    return beacons
  }

  /**
   * The only viewability outcome this player can honestly claim.
   *
   * §3.6 offers three, and a player with no viewability measurement can report
   * exactly one of them. Sending nothing at all is the tempting option and the
   * wrong one: an unmeasured impression left silent is counted as measured by
   * whoever asked.
   */
  private viewabilityUndetermined(): VastBeacon[] {
    if (this.measurementWillRun) return []
    const asked = this.ad.viewableImpression
    if (asked === null) return []
    return asked.viewUndetermined.map((url) => this.beacon({ type: 'viewUndetermined' }, url))
  }

  private quartileBeacons(): VastBeacon[] {
    if (this._duration <= 0) return []
    const progress = this._watched / this._duration
    const beacons: VastBeacon[] = []
    for (const [fraction, event] of QUARTILES) {
      if (progress >= fraction) beacons.push(...this.fire(event))
    }
    return beacons
  }

  private progressBeacons(): VastBeacon[] {
    const beacons: VastBeacon[] = []
    const offsets = new Set<number>()
    this.ad.linear.progressEvents.forEach((event, index) => {
      const offset = skipOffsetSeconds(event.offset, this._duration)
      if (this._watched < offset || this.firedProgress.has(index)) return
      this.firedProgress.add(index)
      if (!offsets.has(offset)) this.onEvent?.({ type: 'progress', offset })
      offsets.add(offset)
      beacons.push(this.beacon({ type: 'progress', offset }, event.url))
    })
    return beacons
  }

  private finish(): VastBeacon[] {
    this._isFinished = true
    this._completed = true
    return this.fire('complete')
  }

  /** Emits an event's URIs at most once when the event is once-only. */
  private fire(event: VastTrackingEvent): VastBeacon[] {
    if (VastTrackingEvent.isOnce(event)) {
      if (this.fired.has(event)) return []
      this.fired.add(event)
    }
    this.onEvent?.({ type: 'tracking', event })
    const beacons: VastBeacon[] = []
    for (const equivalent of VastTrackingEvent.equivalents(event)) {
      for (const url of this.ad.linear.trackingEvents[equivalent] ?? []) {
        beacons.push(this.beacon({ type: 'tracking', event }, url))
      }
    }
    return beacons
  }

  private beacon(kind: VastBeaconKind, url: string): VastBeacon {
    return { kind, url, adId: this.ad.id }
  }
}
