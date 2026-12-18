import { describe, expect, it } from 'vitest'
import { createMediaFile, type VastDelivery, type VastMediaFile } from '../src/VastAd.js'
import { VastError, VastException } from '../src/VastError.js'
import { createMediaCapabilities, mediaSelectionTargets, VastMediaFileSelector } from '../src/VastMediaFileSelector.js'

/**
 * Foundation's `URL.lastPathComponent`. A copy of the helper in `support.ts`,
 * which imports the parser this file has no other use for.
 */
function lastPathComponent(url: string): string {
  const path = url.split('#')[0]!.split('?')[0]!.replace(/\/+$/, '')
  return path.substring(path.lastIndexOf('/') + 1)
}

/**
 * Selection is a ranking rather than a filter wherever the spec allows it: an ad
 * with one poorly-fitting media file should still play.
 */
describe('VastMediaFileSelector', () => {
  const selector = new VastMediaFileSelector()
  const capabilities = createMediaCapabilities({ width: 1280, height: 720 })

  function file(
    url: string,
    {
      type = 'video/mp4',
      delivery = 'progressive',
      width = null,
      height = null,
    }: { type?: string; delivery?: VastDelivery; width?: number | null; height?: number | null } = {},
  ): VastMediaFile {
    return createMediaFile({ url, mimeType: type, delivery, width, height })
  }

  // MARK: - Transport security

  /** A response offering both renditions must not have the http one chosen and then refused as cleartext. */
  it('httpsIsPreferredOverAnOtherwiseIdenticalHttpFile', () => {
    const chosen = selector.select(
      [file('http://ads.test/a.mp4', { width: 854, height: 480 }), file('https://ads.test/a.mp4', { width: 854, height: 480 })],
      capabilities,
    )
    expect(chosen.url.startsWith('https:')).toBe(true)
  })

  /** The preference only decides between otherwise equal files. */
  it('theHttpsPreferenceDoesNotOverrideAMuchBetterFit', () => {
    const chosen = selector.select(
      [file('http://ads.test/fits.mp4', { width: 854, height: 480 }), file('https://ads.test/huge.mp4', { width: 3840, height: 2160 })],
      capabilities,
    )
    expect(lastPathComponent(chosen.url)).toBe('fits.mp4')
  })

  /** An http-only response still plays: refusing it would be the SDK deciding the advertiser loses the delivery. */
  it('anHttpOnlyResponseIsStillPlayed', () => {
    expect(lastPathComponent(selector.select([file('http://ads.test/only.mp4', { width: 854, height: 480 })], capabilities).url)).toBe(
      'only.mp4',
    )
  })

  // MARK: - Fit

  it('theClosestResolutionWins', () => {
    const chosen = selector.select(
      [
        file('https://ads.test/small.mp4', { width: 320, height: 180 }),
        file('https://ads.test/right.mp4', { width: 1280, height: 720 }),
        file('https://ads.test/huge.mp4', { width: 3840, height: 2160 }),
      ],
      capabilities,
    )
    expect(lastPathComponent(chosen.url)).toBe('right.mp4')
  })

  /** The penalty for undershooting rises twice as fast as the one for overshooting. */
  it('undershootingIsPenalisedMoreThanOvershooting', () => {
    const chosen = selector.select(
      [file('https://ads.test/under.mp4', { width: 960, height: 540 }), file('https://ads.test/over.mp4', { width: 1600, height: 900 })],
      capabilities,
    )
    expect(lastPathComponent(chosen.url)).toBe('over.mp4')
  })

  /** Half and double really are equal, so the response's own order decides. */
  it('equalDistanceLeavesTheResponseOrderToDecide', () => {
    const files = [file('https://ads.test/half.mp4', { width: 640, height: 360 }), file('https://ads.test/double.mp4', { width: 2560, height: 1440 })]

    expect(lastPathComponent(selector.select(files, capabilities).url)).toBe('half.mp4')
    expect(lastPathComponent(selector.select([...files].reverse(), capabilities).url)).toBe('double.mp4')
  })

  // MARK: - What is refused

  /** One file the player cannot decode must not lose the ad when another can. */
  it('anUndecodableContainerIsSkippedRatherThanChosen', () => {
    const chosen = selector.select(
      [file('https://ads.test/flash.flv', { type: 'video/x-flv', width: 1280, height: 720 }), file('https://ads.test/ok.mp4', { width: 320, height: 180 })],
      capabilities,
    )
    expect(lastPathComponent(chosen.url)).toBe('ok.mp4')
  })

  it('nothingPlayableIsReportedAs403', () => {
    let thrown: unknown = null
    try {
      selector.select([file('https://ads.test/x.flv', { type: 'video/x-flv' })], capabilities)
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(VastException)
    const error = (thrown as VastException).error
    expect(error).toBe(VastError.NO_SUPPORTED_MEDIA_FILE)
    expect(error).toBe(403)
  })

  /** A player with no streaming pipeline cannot take a streaming delivery, however well it fits. */
  it('streamingIsRefusedWhereItCannotBePlayed', () => {
    const chosen = selector.select(
      [
        file('https://ads.test/live.m3u8', { type: 'application/x-mpegurl', delivery: 'streaming', width: 1280, height: 720 }),
        file('https://ads.test/file.mp4', { width: 320, height: 180 }),
      ],
      { ...capabilities, supportsStreaming: false },
    )
    expect(lastPathComponent(chosen.url)).toBe('file.mp4')
  })

  /** MIME types arrive in any case; matching them exactly would refuse playable files. */
  it('mimeTypeMatchingIgnoresCase', () => {
    expect(lastPathComponent(selector.select([file('https://ads.test/a.mp4', { type: 'Video/MP4' })], capabilities).url)).toBe('a.mp4')
  })
})

describe('media selection policy', () => {
  const selector = new VastMediaFileSelector()
  const box = createMediaCapabilities({ width: 1280, height: 720 })
  const large = createMediaFile({ url: 'https://cdn.test/hd.mp4', mimeType: 'video/mp4', width: 1280, height: 720, bitrate: 3000 })
  const small = { ...large, url: 'https://cdn.test/sd.mp4', width: 854, height: 480, bitrate: 900 }
  const stream = { ...large, url: 'https://cdn.test/master.m3u8', mimeType: 'application/x-mpegURL', delivery: 'streaming' as const }

  it('keeps one entry per URL and respects the adaptive preference and actual streaming support', () => {
    const files = [large, small, { ...large }, stream]
    expect(selector.rank(files, box)).toEqual([stream, large, small])
    expect(selector.select(files, box, { preferAdaptiveStreaming: false })).toBe(large)
    expect(selector.rank(files, { ...box, supportsStreaming: false })).toEqual([large, small])
  })

  it('tries a compatible MP4 before another manifest and normalizes container parameters', () => {
    const otherStream = { ...stream, url: 'https://cdn.test/other.m3u8' }
    const mp4 = { ...large, mimeType: 'VIDEO/MP4; codecs="avc1.42E01E"' }
    expect(selector.rank([stream, otherStream, mp4], box)).toEqual([stream, mp4, otherStream])
  })

  it('accepts an exact codec-qualified MIME without allowing other codecs in that container', () => {
    const avc = { ...large, mimeType: 'Video/MP4; codecs="avc1.42E01E"' }
    const hevc = { ...small, mimeType: 'video/mp4; codecs="hvc1.1.6.L93.B0"' }
    const restricted = { ...box, supportedMimeTypes: new Set(['video/mp4; codecs="avc1.42e01e"']) }
    expect(selector.rank([hevc, avc, small], restricted)).toEqual([avc])
    expect(selector.select([avc], box)).toBe(avc)
  })

  it('accounts for letterboxing, even if the square file fits one axis exactly', () => {
    const square = { ...large, width: 720 }
    const wide = { ...small, width: 1152, height: 648 }
    expect(selector.select([square, wide], box)).toBe(wide)
    expect(selector.select([square], box)).toBe(square)
  })

  it('keeps 20% headroom when a passive estimate exists and ignores absent or invalid observations', () => {
    const slow = { ...box, estimatedBandwidthKbps: 1250 }
    expect(mediaSelectionTargets(slow).preferredBitrate).toBe(1000)
    expect(selector.select([large, small], slow)).toBe(small)
    expect(selector.select([large, small], slow, { automaticBandwidthDetection: false })).toBe(large)
    for (const value of [0, null, NaN, Infinity, -1]) {
      expect(selector.select([large, small], { ...box, estimatedBandwidthKbps: value })).toBe(large)
    }
    expect(selector.select([large], slow)).toBe(large)
  })

  it('follows Data Saver in either orientation and allows an explicit opt-out', () => {
    const saving = { ...box, saveData: true }
    expect(selector.select([large, small], saving)).toBe(small)
    expect(selector.select([large, small], box, { dataSaver: 'on' })).toBe(small)
    expect(selector.select([large, small], saving, { dataSaver: 'off' })).toBe(large)
    expect(selector.select([large], saving)).toBe(large)
    expect(mediaSelectionTargets({ ...saving, width: 720, height: 1280 })).toMatchObject({
      width: 480, height: 854, preferredBitrate: 1500,
    })
  })

  it('applies explicit limits to all progressive alternatives, including declared ranges', () => {
    const ranged = { ...small, bitrate: null, minBitrate: 600, maxBitrate: 1500 }
    expect(selector.rank([large, small], box, { maximumResolution: { width: 854, height: 480 } })).toEqual([small])
    expect(selector.rank([large, ranged], box, { maximumBitrate: 1000 })).toEqual([])
    expect(selector.select([large, small], box, { maximumBitrate: 900 })).toBe(small)
    expect(() => selector.select([large], box, { maximumBitrate: 100 })).toThrow(VastException)
  })
})
