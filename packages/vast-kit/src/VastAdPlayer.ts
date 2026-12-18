import { mediaContainerType, VastError, type VastMediaSelectionPolicy } from '@kinodaran/vast-core'
import type { MediaPlayerClass } from 'dashjs'
import { setSourceQuietly } from './VastLentVideo.js'
import { VastLog } from './VastLog.js'
import { DASH_MIME } from './VastWebVideoFormats.js'

/** Hints for the manifest player. Explicit limits also filter advertised video tracks. */
export interface VastDashOptions extends Pick<VastMediaSelectionPolicy, 'maximumResolution' | 'maximumBitrate'> {
  readonly initialBitrate?: number | null
  readonly saveData?: boolean
}

function configureDash(player: MediaPlayerClass, options: VastDashOptions): void {
  const { maximumResolution: size, maximumBitrate, initialBitrate, saveData } = options
  const ceiling = Math.min(maximumBitrate ?? Infinity, saveData ? 1500 : Infinity)
  player.updateSettings({
    streaming: {
      abr: {
        limitBitrateByPortal: true,
        usePixelRatioInLimitBitrateByPortal: true,
        ...(Number.isFinite(ceiling) && { maxBitrate: { video: ceiling } }),
        ...(initialBitrate != null && { initialBitrate: { video: Math.min(initialBitrate, ceiling) } }),
      },
    },
  })
  if (size || maximumBitrate != null) {
    player.registerCustomCapabilitiesFilter((track) => {
      if (!track.mimeType?.startsWith('video/') && !(track.width > 0 || track.height > 0)) return true
      if (size && (track.width > size.width || track.height > size.height)) return false
      return maximumBitrate == null || !(track.bandwidth > maximumBitrate * 1000)
    })
  }
}

/** What the ad element tells the session about the creative it was handed. */
export interface VastAdPlayerListener {
  /** Enough of the creative is buffered to render: what `loaded` means (§3.14.1). */
  loaded(): void
  /** The first frame is on screen and the playhead is moving. */
  started(): void
  /** The element started or stopped, by anyone. */
  playbackChanged(wantsPlayback: boolean): void
  /** The creative played to its end. */
  ended(): void
  failed(error: VastError): void
}

/**
 * How the creative got going.
 *
 * - `started` — playing, as loud as it was asked to be (muted too, if the content was).
 * - `mutedByPolicy` — the browser refused sound, so it plays muted and the
 *   viewer is offered an unmute control.
 * - `refused` — the browser refused playback even muted; the page has no
 *   gesture to its name and autoplay is off.
 * - `interrupted` — something else stopped it (a later load, an unplayable
 *   source); the element's `error` event, or the load timeout, says what.
 */
export type VastStartResult = 'started' | 'mutedByPolicy' | 'refused' | 'interrupted'

/**
 * The element a break plays in: one `<video>` inside one layer, laid over the
 * host's player and shown only while a break is on screen.
 *
 * It is created once per session and reused for every creative, because on
 * iOS Safari the right to start playback programmatically belongs to the
 * element a user gesture touched — a fresh element per ad would have to be
 * unlocked again, and there is no gesture to unlock it with in the middle of a
 * film. {@link prepare} is that unlock.
 *
 * The session draws skip, click and unmute controls over the video. Native
 * controls and remote playback are disabled. Picture-in-Picture is available
 * during a handoff from content already playing in Picture-in-Picture.
 *
 * Nor does it take a seek or a speed it did not ask for. With no controls no
 * viewer can reach either, but devtools, a browser extension or a "skip ads"
 * script can set `currentTime` or `playbackRate` directly. The tracking engine
 * already refuses to credit what such a jump passes over, so nothing would be
 * mis-billed; the viewer would still have got past the ad. So a seek is put
 * back where playback had reached, and a rate is put back to 1× — the web's
 * version of Media3 refusing seeks during an ad.
 */
export class VastAdPlayer {
  /** Absolutely positioned over the host's player; the overlay mounts here, above the video. */
  readonly layer: HTMLDivElement
  private readonly ownedVideo: HTMLVideoElement
  private borrowedVideo: HTMLVideoElement | null = null
  /** Lets the lender's player hear its element again. */
  private returnMediaEvents: (() => void) | null = null

  private listener: VastAdPlayerListener | null = null
  private dashPlayer: MediaPlayerClass | null = null
  private cancelDashLoad: (() => void) | null = null
  private source: string | null = null
  private startedSource: string | null = null
  private loadedSource: string | null = null

  /**
   * Where playback — not a seek — had brought the playhead, from `timeupdate`.
   * A refused seek goes back here. Never taken from `seeked`: a run of small
   * seeks, each inside the tolerance, must not walk the ad forward.
   */
  private reachedTime = 0
  private cancelFirstFrame: (() => void) | null = null
  private presented = false
  private playing = false

  /** Set while the element carries out the seek that undoes one; that seek is ours. */
  private restoring = false
  private readonly disposers: Array<() => void> = []

  constructor(readonly container: HTMLElement) {
    const doc = container.ownerDocument
    this.layer = doc.createElement('div')
    this.layer.className = 'vast-ad-layer'
    this.layer.setAttribute('data-vast-ad-layer', '')
    Object.assign(this.layer.style, {
      position: 'absolute',
      inset: '0',
      top: '0',
      left: '0',
      width: '100%',
      height: '100%',
      display: 'none',
      background: '#000',
      // Above anything a player skin draws over its own video, and within the
      // container's stacking context, so it follows the container into fullscreen.
      zIndex: '2147483000',
      overflow: 'hidden',
    } satisfies Partial<CSSStyleDeclaration>)

    const video = doc.createElement('video')
    video.className = 'vast-ad-video'
    video.playsInline = true
    video.setAttribute('playsinline', '')
    video.setAttribute('webkit-playsinline', '')
    video.setAttribute('x-webkit-airplay', 'deny')
    video.preload = 'auto'
    video.controls = false
    setFlag(video, 'disablePictureInPicture')
    setFlag(video, 'disableRemotePlayback')
    Object.assign(video.style, {
      position: 'absolute',
      top: '0',
      left: '0',
      width: '100%',
      height: '100%',
      objectFit: 'contain',
      background: '#000',
    } satisfies Partial<CSSStyleDeclaration>)
    this.ownedVideo = video
    this.layer.appendChild(video)

    if (doc.defaultView?.getComputedStyle(container).position === 'static') {
      // The layer is positioned against the container; a static container would
      // let it cover the whole page instead of the player.
      container.style.position = 'relative'
    }
    container.appendChild(this.layer)
    this.observe()
  }

  get video(): HTMLVideoElement {
    return this.borrowedVideo ?? this.ownedVideo
  }

  /**
   * Plays the break in an element lent by the host's player. `hush` keeps
   * the element's media events from that player while it is lent: they are
   * the ad's — see `VastBorrowedVideo.hush`.
   */
  useBorrowedVideo(video: HTMLVideoElement, hush?: () => () => void): void {
    this.stopObserving()
    this.borrowedVideo = video
    this.ownedVideo.style.display = 'none'
    this.layer.style.background = 'transparent'
    this.observe()
    this.returnMediaEvents = hush?.() ?? null
  }

  releaseBorrowedVideo(): void {
    if (!this.borrowedVideo) return
    this.unload()
    this.returnMediaEvents?.()
    this.returnMediaEvents = null
    this.stopObserving()
    this.borrowedVideo = null
    this.ownedVideo.style.display = ''
    this.layer.style.background = '#000'
    this.observe()
  }

  /**
   * Call from inside a user gesture — the play button's click handler — before
   * the first break. iOS Safari lets a page start a `<video>` programmatically
   * only once a gesture has touched that element; `load()` here is that touch,
   * and every later creative in this element inherits it. Elsewhere it is
   * harmless. The same job as IMA's `AdDisplayContainer.initialize()`.
   */
  prepare(): void {
    try {
      if (!this.source) this.video.load()
    } catch {
      // Unlocking is best effort; a refused start falls back to muted playback.
    }
  }

  /** Hands the element one creative and starts it. */
  async load(
    url: string,
    listener: VastAdPlayerListener,
    sound: { volume: number; muted: boolean },
    mimeType?: string,
    dashOptions: VastDashOptions = {},
  ): Promise<VastStartResult> {
    this.cancelFirstFrame?.()
    this.cancelFirstFrame = null
    this.presented = false
    this.playing = false
    this.listener = null
    this.releaseDash()
    this.listener = listener
    this.source = url
    this.startedSource = null
    this.loadedSource = null
    this.reachedTime = 0
    this.restoring = false
    this.video.defaultPlaybackRate = 1
    this.video.playbackRate = 1
    this.video.muted = sound.muted
    this.video.volume = clamp(sound.volume)
    if (mimeType && mediaContainerType(mimeType) === DASH_MIME) {
      const ready = !this.borrowedVideo && await this.attachDash(url, listener, dashOptions)
      if (this.listener !== listener) return 'interrupted'
      if (!ready) {
        listener.failed(VastError.MEDIA_FILE_DISPLAY_PROBLEM)
        return 'interrupted'
      }
    } else if (this.borrowedVideo) {
      // Quietly: the player that lent the element must not take the ad for its own source.
      setSourceQuietly(this.video, url)
    } else {
      this.video.src = url
      this.video.load()
    }
    // The compositor may present a low-frame-rate video's only frame before
    // playing. Wait for both signals, in either order, for this exact load.
    const video = this.video
    if (typeof video.requestVideoFrameCallback === 'function') {
      try {
        const handle = video.requestVideoFrameCallback(() => {
          if (this.listener !== listener || video !== this.video) return
          this.cancelFirstFrame = null
          this.presented = true
          this.startIfPresented()
        })
        this.cancelFirstFrame = () => video.cancelVideoFrameCallback?.(handle)
      } catch {
        // Some embedded browsers expose a stub for the compositor API.
        this.presented = true
      }
    } else {
      // Older browsers expose decoded data and playing. The session also
      // requires an advancing clock before an impression can be reported.
      this.presented = true
    }
    return this.start()
  }

  private startIfPresented(): void {
    const video = this.video
    if (!this.source || !this.playing || !this.presented || this.startedSource === this.source ||
        video.paused || video.ended || video.seeking || video.readyState < 2) return
    this.startedSource = this.source
    this.listener?.started()
  }

  private async attachDash(url: string, listener: VastAdPlayerListener, options: VastDashOptions): Promise<boolean> {
    try {
      const { MediaPlayer } = await import('dashjs')
      // The host can lend its element while the dynamic import is pending.
      if (this.listener !== listener || this.borrowedVideo) return false
      const player = MediaPlayer().create()
      this.dashPlayer = player
      configureDash(player, options)
      const events = MediaPlayer.events
      return await new Promise<boolean>((resolve) => {
        const ready = () => {
          player.off(events.STREAM_INITIALIZED, ready)
          this.cancelDashLoad = null
          // An audio adaptation may survive after every video track was excluded.
          resolve(player.getTracksFor('video').length > 0)
        }
        this.cancelDashLoad = () => resolve(false)
        player.on(events.STREAM_INITIALIZED, ready)
        player.on(events.ERROR, () => {
          // dash.js completes stream activation through promise continuations after
          // ERROR. Destroying it in a microtask can clear its active stream too early.
          setTimeout(() => {
            if (this.listener === listener && this.dashPlayer === player) {
              listener.failed(VastError.MEDIA_FILE_DISPLAY_PROBLEM)
            }
          }, 0)
        })
        player.initialize(this.ownedVideo, url, false)
      })
    } catch {
      return false
    }
  }

  private releaseDash(): void {
    const player = this.dashPlayer
    this.dashPlayer = null
    this.cancelDashLoad?.()
    this.cancelDashLoad = null
    try {
      player?.destroy()
    } catch (error) {
      VastLog.warning(`could not release DASH playback: ${String(error)}`)
    }
  }

  /**
   * `play()`, falling back to muted when the browser's autoplay policy refuses
   * sound. A muted start is not a §3.14.1 `mute` — the viewer chose nothing —
   * so it is returned for the session to show, not reported.
   */
  private async start(): Promise<VastStartResult> {
    const source = this.source
    try {
      await this.video.play()
      return 'started'
    } catch (error) {
      if (source !== this.source) return 'interrupted'
      // Anything but a policy refusal — no playable source, an abort by a later
      // load — is reported through the element's `error` event, not from here.
      if (!isAutoplayRefusal(error)) return 'interrupted'
      if (this.video.muted) return 'refused'
    }
    try {
      this.video.muted = true
      await this.video.play()
      VastLog.notice('autoplay with sound refused; the ad started muted')
      return 'mutedByPolicy'
    } catch (error) {
      if (source !== this.source || !isAutoplayRefusal(error)) return 'interrupted'
      return 'refused'
    }
  }

  get wantsPlayback(): boolean {
    return this.source !== null && !this.video.paused
  }

  play(): void {
    if (!this.source) return
    void this.video.play().catch(() => undefined)
  }

  pause(): void {
    if (this.source) this.video.pause()
  }

  setMuted(muted: boolean): void {
    this.video.muted = muted
    if (!muted && this.video.volume === 0) this.video.volume = 1
  }

  show(): void {
    this.layer.style.display = 'block'
  }

  hide(): void {
    this.layer.style.display = 'none'
  }

  /** Lets go of the creative, so the element stops buffering it. */
  unload(): void {
    this.cancelFirstFrame?.()
    this.cancelFirstFrame = null
    this.presented = false
    this.playing = false
    this.listener = null
    this.releaseDash()
    this.source = null
    this.startedSource = null
    this.loadedSource = null
    this.reachedTime = 0
    this.restoring = false
    this.video.pause()
    if (this.borrowedVideo) return
    this.video.removeAttribute('src')
    try {
      this.video.load()
    } catch {
      // Detached or already torn down.
    }
  }

  destroy(): void {
    this.unload()
    this.returnMediaEvents?.()
    this.returnMediaEvents = null
    this.stopObserving()
    this.layer.remove()
  }

  private stopObserving(): void {
    for (const dispose of this.disposers.splice(0)) dispose()
  }

  private observe(): void {
    const video = this.video
    const on = (name: string, handler: () => void): void => {
      video.addEventListener(name, handler)
      this.disposers.push(() => video.removeEventListener(name, handler))
    }
    const current = (): VastAdPlayerListener | null => (this.source ? this.listener : null)

    on('loadeddata', () => {
      if (!this.source || this.loadedSource === this.source) return
      this.loadedSource = this.source
      current()?.loaded()
    })
    on('playing', () => {
      if (!this.source || this.startedSource === this.source) return
      if (this.loadedSource !== this.source) {
        this.loadedSource = this.source
        current()?.loaded()
      }
      this.playing = true
      this.startIfPresented()
    })
    on('play', () => current()?.playbackChanged(true))
    on('pause', () => {
      // The element pauses itself on reaching the end; that is `ended`, not a pause.
      if (!this.video.ended) current()?.playbackChanged(false)
    })
    on('ended', () => current()?.ended())

    on('timeupdate', () => {
      if (this.source && !this.video.seeking && !this.restoring) this.reachedTime = this.video.currentTime
    })
    on('seeking', () => {
      if (!this.source || this.restoring) return
      const target = this.video.currentTime
      if (Math.abs(target - this.reachedTime) <= SEEK_TOLERANCE_SECONDS) return
      this.restoring = true
      VastLog.notice(`refused a seek to ${target.toFixed(1)} s inside the ad; back to ${this.reachedTime.toFixed(1)} s`)
      this.video.currentTime = this.reachedTime
    })
    on('seeked', () => {
      this.restoring = false
    })
    on('ratechange', () => {
      if (!this.source) return
      const video = this.video
      if (video.playbackRate === 1 && video.defaultPlaybackRate === 1) return
      // Watched time is measured from the playhead, so a creative played at 2×
      // is watched in half the time and every quartile still fires.
      VastLog.notice(`refused playback rate ${video.playbackRate} inside the ad`)
      video.defaultPlaybackRate = 1
      video.playbackRate = 1
    })

    on('error', () => {
      const listener = current()
      if (!listener) return
      listener.failed(errorFor(this.video.error))
    })
  }
}

/**
 * The element's `MediaError`, as the VAST table names it.
 *
 * `MEDIA_ERR_SRC_NOT_SUPPORTED` is what browsers raise for a 404 as much as for
 * an undecodable file. The session only hands the element files that
 * `canPlayType` already accepted, so by then it is far more likely the file is
 * not there — 401, as the Android SDK reports an HTTP failure — than a format
 * the browser has just said it plays.
 */
export function errorFor(error: MediaError | null): VastError {
  switch (error?.code) {
    case 2: // MEDIA_ERR_NETWORK
    case 4: // MEDIA_ERR_SRC_NOT_SUPPORTED
      return VastError.MEDIA_FILE_NOT_FOUND
    default: // MEDIA_ERR_DECODE, or an error with no code at all
      return VastError.MEDIA_FILE_DISPLAY_PROBLEM
  }
}

function isAutoplayRefusal(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'NotAllowedError'
}

function setFlag(video: HTMLVideoElement, name: 'disablePictureInPicture' | 'disableRemotePlayback'): void {
  try {
    ;(video as unknown as Record<string, boolean>)[name] = true
  } catch {
    // Older engines: the attribute below is what they read, if anything.
  }
  video.setAttribute(name.toLowerCase(), '')
}

function clamp(volume: number): number {
  return Number.isFinite(volume) ? Math.min(1, Math.max(0, volume)) : 1
}

/**
 * How far a seek nobody asked for may move the playhead before it is put back.
 * Wide enough for the small corrections some engines make on their own — a
 * nudge to the nearest keyframe, a seek to the start on load — and too narrow
 * to get past anything: the reference point only moves with playback, so a
 * run of small seeks cannot add up.
 */
const SEEK_TOLERANCE_SECONDS = 0.5
