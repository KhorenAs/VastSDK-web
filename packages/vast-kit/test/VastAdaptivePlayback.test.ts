import { afterEach, describe, expect, it, vi } from 'vitest'
import { VastError, type VastMediaSelectionPolicy } from '@kinodaran/vast-core'
import {
  disposeHarnesses, FakeContent, FakeMeasurement, harness, inLine, MEDIA_ERR, mediaUrl, ScriptedMedia, TAG, useFakeTimers,
} from './harness.js'

const dash = vi.hoisted(() => ({
  manifest: null as string | null,
  fail: false,
  destroy: vi.fn(),
  settings: vi.fn(),
  filter: vi.fn(),
}))
vi.mock('dashjs', () => {
  const MediaPlayer = Object.assign(() => ({
    create() {
      const handlers = new Map<string, () => void>()
      return {
        on: (event: string, handler: () => void) => handlers.set(event, handler),
        off: (event: string) => handlers.delete(event),
        initialize(video: HTMLVideoElement, manifest: string) {
          dash.manifest = manifest
          if (dash.fail) {
            handlers.get('error')?.()
            return
          }
          video.src = 'blob:https://player.test/dash'
          video.load()
          handlers.get('ready')?.()
        },
        destroy: dash.destroy,
        updateSettings: dash.settings,
        registerCustomCapabilitiesFilter: dash.filter,
        getTracksFor: () => [{}],
      }
    },
  }), { events: { STREAM_INITIALIZED: 'ready', ERROR: 'error' } })
  return { MediaPlayer }
})

const HLS = 'https://cdn.test/master.m3u8'
const DASH = 'https://cdn.test/master.mpd'
const MP4 = mediaUrl('adaptive')
const XML = inLine('adaptive').replace('</MediaFiles>',
  `<MediaFile delivery="streaming" type="application/vnd.apple.mpegurl" width="1280" height="720">${HLS}</MediaFile>
   <MediaFile delivery="streaming" type="application/dash+xml" width="1280" height="720">${DASH}</MediaFile></MediaFiles>`)

afterEach(() => {
  disposeHarnesses()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  dash.manifest = null
  dash.fail = false
  dash.destroy.mockClear()
  dash.filter.mockClear()
  dash.settings.mockClear()
})

describe('adaptive VAST playback', () => {
  it.each([
    ['Version/26.0 Safari/605.1.15', true, true, HLS],
    ['Chrome/149.0.0.0 Safari/537.36', true, true, 'blob:https://player.test/dash'],
    ['Firefox/151.0', false, true, 'blob:https://player.test/dash'],
    ['Firefox/151.0', false, false, MP4],
    ['Version/26.0 Safari/605.1.15', false, true, MP4],
  ])('chooses the playable format for %s', async (userAgent, nativeHls, supportsDash, source) => {
    const h = harness({
      documents: { [TAG]: XML },
      environment: { userAgent, supportsDash, canPlayType: (mime) => mime === 'video/mp4' || nativeHls },
    })
    void h.session.playBreak(TAG)
    await vi.waitFor(() => expect(h.ad.source).toBe(source))
    await h.settle()
    expect(h.snapshot.state.type).toBe('playing')
    if (source.startsWith('blob:')) {
      expect(dash.manifest).toBe(DASH)
      h.session.destroy()
      expect(dash.destroy).toHaveBeenCalledTimes(1)
    }
  })

  it('retries MP4 once when DASH fails before the first frame, tracking one ad', async () => {
    dash.fail = true
    const h = harness({
      documents: { [TAG]: XML },
      environment: { userAgent: 'Firefox/151.0', supportsDash: true, canPlayType: (mime) => mime === 'video/mp4' },
    })
    const done = h.session.playBreak(TAG)
    await vi.waitFor(() => expect(h.ad.source).toBe(MP4))
    await h.settle()
    await h.finishAd()
    await expect(done).resolves.toEqual({ outcome: { type: 'completed' }, adsStarted: 1 })
    expect(dash.manifest).toBe(DASH)
    expect(dash.destroy).toHaveBeenCalledTimes(1)
    expect(h.transport.urls.filter((url) => url.endsWith('/impression'))).toHaveLength(1)
    expect(h.transport.urls.some((url) => url.includes('/error?'))).toBe(false)
  })
})

describe('adaptive media in a borrowed Picture-in-Picture element', () => {
  afterEach(() => {
    Reflect.deleteProperty(document, 'pictureInPictureElement')
  })

  function midroll(xml: string, mediaSelectionPolicy: VastMediaSelectionPolicy = {}) {
    const film = document.createElement('video')
    const media = new ScriptedMedia(film)
    const restore = vi.fn(async () => undefined)
    const h = harness({
      documents: { [TAG]: xml },
      content: Object.assign(new FakeContent(), { videoElement: film, borrowVideoForPiP: () => ({ video: film, restore }) }),
      environment: { userAgent: 'Version/26.0 Safari/605.1.15', supportsDash: true },
      configuration: { mediaSelectionPolicy },
      pageVisible: false,
    })
    h.container.prepend(film)
    Object.defineProperty(document, 'pictureInPictureElement', { configurable: true, value: film })
    const done = h.session.playBreak(TAG, { position: 'midroll' })
    return { h, media, restore, done }
  }

  it('keeps the native HLS mid-roll in the film’s window when an unused backup is DASH', async () => {
    const { h, media, restore, done } = midroll(XML)
    await h.settle()
    expect(media.source).toBe(HLS)
    expect(media.paused).toBe(false)
    expect(h.ad.source).toBeNull()
    h.play(0, 10)
    media.reachEnd()
    await expect(done).resolves.toEqual({ outcome: { type: 'completed' }, adsStarted: 1 })
    expect(restore).toHaveBeenCalledOnce()
    expect(dash.manifest).toBeNull()
  })

  it('skips DASH before counting fallback attempts so later native alternatives remain playable', async () => {
    // Progressive first, then DASH and HLS in VAST order. Only one retry is allowed.
    const xml = inLine('adaptive').replace('</MediaFiles>',
      '<MediaFile delivery="streaming" type="application/dash+xml">' + DASH + '</MediaFile>' +
      '<MediaFile delivery="streaming" type="application/x-mpegURL">' + HLS + '</MediaFile></MediaFiles>')
    const { h, media, done } = midroll(xml, { preferAdaptiveStreaming: false, maximumFallbackAttempts: 1 })
    media.autoStart = false
    await h.settle()
    expect(media.source).toBe(MP4)
    media.video.dispatchEvent(new Event('error'))
    await h.settle()
    expect(media.source).toBe(HLS)
    expect(dash.manifest).toBeNull()
    media.startPlayback()
    h.play(0, 10)
    media.reachEnd()
    await expect(done).resolves.toEqual({ outcome: { type: 'completed' }, adsStarted: 1 })
    expect(h.transport.urls.filter((url) => url.endsWith('/impression'))).toHaveLength(1)
    expect(h.transport.urls.some((url) => url.includes('/error?'))).toBe(false)
  })

  it('refuses a direct DASH load on a borrowed element without changing the film source', async () => {
    const h = harness()
    const film = document.createElement('video')
    new ScriptedMedia(film)
    film.src = 'https://cdn.test/film.mp4'
    const player = h.session.adPlayer
    player.useBorrowedVideo(film)
    const listener = { loaded: vi.fn(), started: vi.fn(), playbackChanged: vi.fn(), ended: vi.fn(), failed: vi.fn() }
    const result = await player.load(DASH, listener, { volume: 1, muted: false }, 'application/dash+xml; profiles="live"')
    expect(result).toBe('interrupted')
    expect(listener.failed).toHaveBeenCalledWith(VastError.MEDIA_FILE_DISPLAY_PROBLEM)
    expect(dash.manifest).toBeNull()
    expect(film.src).toBe('https://cdn.test/film.mp4')
  })
})

const MID = 'https://cdn.test/mid.mp4'
const LOW = 'https://cdn.test/low.mp4'
const PROGRESSIVE = inLine('adaptive').replace('width="1280"', 'bitrate="3000" width="1280"').replace('</MediaFiles>',
  '<MediaFile delivery="progressive" type="video/mp4" width="854" height="480" bitrate="1000">' + MID + '</MediaFile>' +
  '<MediaFile delivery="progressive" type="video/mp4" width="640" height="360" bitrate="500">' + LOW + '</MediaFile></MediaFiles>')

describe('one creative with several MediaFiles', () => {
  it('uses the measured container in device pixels ahead of the screen', async () => {
    vi.stubGlobal('devicePixelRatio', 2)
    const h = harness({ documents: { [TAG]: PROGRESSIVE } })
    h.container.getBoundingClientRect = () => new DOMRect(0, 0, 320, 180)
    void h.session.playBreak(TAG)
    await h.settle()
    expect(h.ad.source).toBe(LOW)
  })

  it('rechecks a hidden mid-roll when the player becomes visible', async () => {
    const h = harness({ documents: { [TAG]: PROGRESSIVE }, pageVisible: false })
    void h.session.playBreak(TAG, { position: 'midroll' })
    await h.settle()
    expect(h.ad.source).toBeNull()
    h.container.getBoundingClientRect = () => new DOMRect(0, 0, 640, 360)
    h.setPageVisible(true)
    await h.settle()
    expect(h.ad.source).toBe(LOW)
  })

  it('tests codecs per file, even when another file has the same MIME type', async () => {
    const xml = PROGRESSIVE.replace('bitrate="3000"', 'codec="hvc1.1.6.L93.B0" bitrate="3000"')
    const h = harness({ documents: { [TAG]: xml }, environment: { canPlayType: (type) => !type.includes('hvc1') } })
    void h.session.playBreak(TAG)
    await h.settle()
    expect(h.ad.source).toBe(MID)
  })

  it('reads the network estimate at selection time, converting Mbps to kbps', async () => {
    const h = harness({ documents: { [TAG]: PROGRESSIVE } })
    vi.stubGlobal('navigator', { connection: { downlink: 1.25 } })
    void h.session.playBreak(TAG)
    await h.settle()
    expect(h.ad.source).toBe(MID)
  })

  it('allows progressive preference even with an available adaptive pipeline', async () => {
    const h = harness({
      documents: { [TAG]: XML },
      environment: { supportsDash: true },
      configuration: { mediaSelectionPolicy: { preferAdaptiveStreaming: false } },
    })
    void h.session.playBreak(TAG)
    await h.settle()
    expect(h.ad.source).toBe(MP4)
    expect(dash.manifest).toBeNull()
  })

  it('limits individual DASH video representations without excluding the whole MPD or audio', async () => {
    const h = harness({
      documents: { [TAG]: XML },
      environment: { supportsDash: true, networkHints: () => ({ estimatedBandwidthKbps: 1000 }) },
      configuration: { mediaSelectionPolicy: { maximumResolution: { width: 640, height: 360 }, maximumBitrate: 900 } },
    })
    void h.session.playBreak(TAG)
    await vi.waitFor(() => expect(dash.manifest).toBe(DASH))
    expect(dash.settings).toHaveBeenCalledWith({ streaming: { abr: {
      initialBitrate: { video: 800 }, maxBitrate: { video: 900 },
      limitBitrateByPortal: true, usePixelRatioInLimitBitrateByPortal: true,
    } } })
    const allow = dash.filter.mock.calls[0]![0]
    expect(allow({ width: 640, height: 360, bandwidth: 900000 })).toBe(true)
    expect(allow({ width: 1280, height: 720, bandwidth: 800000 })).toBe(false)
    expect(allow({ width: 640, height: 360, bandwidth: 900001 })).toBe(false)
    expect(allow({ mimeType: 'audio/mp4', bandwidth: 1000000 })).toBe(true)
  })

  it('recovers twice before startup with one measurement run and one impression', async () => {
    const measurement = new FakeMeasurement()
    const h = harness({ documents: { [TAG]: PROGRESSIVE }, measurement })
    h.ad.failures.set(MP4, MEDIA_ERR.NETWORK)
    h.ad.failures.set(MID, MEDIA_ERR.DECODE)
    const done = h.session.playBreak(TAG)
    await h.settle()
    expect(h.ad.source).toBe(LOW)
    await h.finishAd()
    await expect(done).resolves.toEqual({ outcome: { type: 'completed' }, adsStarted: 1 })
    expect(measurement.recorded).toEqual([
      'begin adaptive', 'loaded', 'impression', 'start 10', 'quartile firstQuartile',
      'quartile midpoint', 'quartile thirdQuartile', 'quartile complete', 'finish',
    ])
    expect(h.transport.urls.filter((url) => url.endsWith('/impression'))).toHaveLength(1)
    expect(h.transport.urls.some((url) => url.includes('/error?'))).toBe(false)
  })

  it.each([
    [{ enableFallback: false }, 1],
    [{ maximumFallbackAttempts: 0 }, 1],
    [{ maximumFallbackAttempts: 1 }, 2],
    [{}, 3],
  ] as const)('honors the attempt limit %o and reports the last failure once', async (mediaSelectionPolicy, plays) => {
    const h = harness({ documents: { [TAG]: PROGRESSIVE }, configuration: { mediaSelectionPolicy } })
    for (const url of [MP4, MID, LOW]) h.ad.failures.set(url, MEDIA_ERR.NETWORK)
    const result = await h.session.playBreak(TAG)
    expect(result.adsStarted).toBe(0)
    expect(h.ad.calls.filter((call) => call === 'play')).toHaveLength(plays)
    expect(h.transport.urls).toEqual(['https://ads.test/adaptive/error?code=401'])
  })

  it('shares one deadline across stalled media files', async () => {
    useFakeTimers()
    const h = harness({ documents: { [TAG]: PROGRESSIVE }, autoStart: false, configuration: { mediaLoadTimeoutSeconds: 8 } })
    const done = h.session.playBreak(TAG)
    await h.settle()
    expect(h.ad.source).toBe(MP4)
    for (const [seconds, url] of [[4, MID], [2, LOW]] as const) {
      h.advance(seconds)
      await vi.advanceTimersByTimeAsync(seconds * 1000)
      expect(h.ad.source).toBe(url)
      expect(h.events).toEqual([])
    }
    h.advance(2)
    await vi.advanceTimersByTimeAsync(2000)
    await expect(done).resolves.toEqual({ outcome: { type: 'failed', error: 402 }, adsStarted: 0 })
    expect(h.transport.urls).toEqual(['https://ads.test/adaptive/error?code=402'])
  })

  it('recovers if the first source ends without presenting a frame', async () => {
    const h = harness({ documents: { [TAG]: PROGRESSIVE }, autoStart: false })
    const done = h.session.playBreak(TAG)
    await h.settle()
    h.ad.reachEnd()
    await h.settle()
    expect(h.ad.source).toBe(MID)
    h.ad.startPlayback()
    await h.finishAd()
    await expect(done).resolves.toEqual({ outcome: { type: 'completed' }, adsStarted: 1 })
    expect(h.transport.urls.filter((url) => url.endsWith('/impression'))).toHaveLength(1)
  })

  it('never restarts an ad once its first frame has been shown', async () => {
    const h = harness({ documents: { [TAG]: PROGRESSIVE } })
    const done = h.session.playBreak(TAG)
    await h.settle()
    expect(h.snapshot.state.type).toBe('playing')
    h.ad.fail(MEDIA_ERR.NETWORK)
    await expect(done).resolves.toEqual({ outcome: { type: 'failed', error: 401 }, adsStarted: 1 })
    expect(h.ad.calls.filter((call) => call === 'play')).toHaveLength(1)
  })
})
