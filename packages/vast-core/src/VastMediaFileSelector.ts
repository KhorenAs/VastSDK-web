import type { VastMediaFile } from './VastAd.js'
import { VastError, VastException } from './VastError.js'

/** Optional session settings. All bitrates in the public API are in kbps. */
export interface VastMediaSelectionPolicy {
  readonly preferAdaptiveStreaming?: boolean
  readonly automaticBandwidthDetection?: boolean
  readonly maximumBitrate?: number | null
  readonly maximumResolution?: { readonly width: number; readonly height: number } | null
  readonly dataSaver?: 'auto' | 'on' | 'off'
  readonly enableFallback?: boolean
  /** Additional distinct URLs before the first frame. Defaults to two. */
  readonly maximumFallbackAttempts?: number
}

/**
 * What the player can take, as {@link VastMediaFileSelector.select} weighs it.
 * Build one with {@link createMediaCapabilities}, which supplies the defaults.
 */
export interface VastMediaCapabilities {
  /** The ad surface's size in pixels — not the screen's: an inline player wants an inline rendition. */
  readonly width: number
  readonly height: number
  /**
   * Lowercase container types or exact MIME types with codecs. Files outside this set
   * are rejected outright — playing them would produce error 403 anyway.
   */
  readonly supportedMimeTypes: ReadonlySet<string>
  /** Soft ceiling in kbps. Higher-bitrate files rank lower but stay eligible. */
  readonly preferredBitrate: number | null
  /** Passive network estimate in kbps, when the browser exposes it. */
  readonly estimatedBandwidthKbps?: number | null
  readonly saveData?: boolean
  /** Manifest types to prefer ahead of progressive files on this platform. */
  readonly preferredAdaptiveMimeTypes?: ReadonlySet<string>
  /** Whether the player can consume streaming deliveries. */
  readonly supportsStreaming: boolean
}

/** Baseline containers for standalone core users. VastKit probes the actual browser. */
export const WEB_DEFAULT_MIME_TYPES: ReadonlySet<string> = new Set([
  'video/mp4',
  'video/x-m4v',
  'video/3gpp',
  'video/webm',
  'application/x-mpegurl',
  'application/vnd.apple.mpegurl',
])

export type VastMediaCapabilitiesInit = Partial<VastMediaCapabilities> &
  Pick<VastMediaCapabilities, 'width' | 'height'>

export function createMediaCapabilities(init: VastMediaCapabilitiesInit): VastMediaCapabilities {
  return {
    ...init,
    supportedMimeTypes: init.supportedMimeTypes ?? WEB_DEFAULT_MIME_TYPES,
    preferredBitrate: init.preferredBitrate ?? null,
    supportsStreaming: init.supportsStreaming ?? true,
  }
}

/** Container name without optional parameters such as codecs. */
export function mediaContainerType(mimeType: string): string {
  return mimeType.split(';', 1)[0]!.trim().toLowerCase()
}

const DASH = 'application/dash+xml'
const ADAPTIVE = new Set([DASH, 'application/x-mpegurl', 'application/vnd.apple.mpegurl'])

/** Data Saver and network estimates guide selection without excluding the only playable file. */
export function mediaSelectionTargets(capabilities: VastMediaCapabilities, policy: VastMediaSelectionPolicy = {}) {
  const saveData = policy.dataSaver === 'on' ||
    ((policy.dataSaver ?? 'auto') === 'auto' && capabilities.saveData === true)
  const { width, height, estimatedBandwidthKbps } = capabilities
  const portrait = height > width
  const maxWidth = saveData ? (portrait ? 480 : 854) : Infinity
  const maxHeight = saveData ? (portrait ? 854 : 480) : Infinity
  const bandwidth = policy.automaticBandwidthDetection !== false && estimatedBandwidthKbps &&
    Number.isFinite(estimatedBandwidthKbps) && estimatedBandwidthKbps > 0 ? estimatedBandwidthKbps * 0.8 : Infinity
  const ceiling = Math.min(capabilities.preferredBitrate ?? Infinity, bandwidth, saveData ? 1500 : Infinity)
  return {
    width: Math.max(1, Math.min(width, maxWidth, policy.maximumResolution?.width ?? Infinity)),
    height: Math.max(1, Math.min(height, maxHeight, policy.maximumResolution?.height ?? Infinity)),
    preferredBitrate: Number.isFinite(ceiling) ? Math.max(1, Math.floor(ceiling)) : null,
    saveData,
  }
}

/** Ranks the media of one linear creative. */
export class VastMediaFileSelector {
  /** @throws {VastException} with {@link VastError.NO_SUPPORTED_MEDIA_FILE} (403) when nothing is playable. */
  select(files: readonly VastMediaFile[], capabilities: VastMediaCapabilities, policy?: VastMediaSelectionPolicy): VastMediaFile {
    const best = this.rank(files, capabilities, policy)[0]
    if (!best) throw new VastException(VastError.NO_SUPPORTED_MEDIA_FILE)
    return best
  }

  /** Ordered playable alternatives, one entry per URL. Ties retain VAST order even on older TVs. */
  rank(files: readonly VastMediaFile[], capabilities: VastMediaCapabilities, policy: VastMediaSelectionPolicy = {}): VastMediaFile[] {
    const targets = mediaSelectionTargets(capabilities, policy)
    const preferred = capabilities.preferredAdaptiveMimeTypes ?? ADAPTIVE
    const ranked = files.filter((file) => playable(file, capabilities, policy)).map((file, index) => {
      const type = mediaContainerType(file.mimeType)
      const adaptive = ADAPTIVE.has(type)
      const tier = adaptive
        ? (policy.preferAdaptiveStreaming !== false && preferred.has(type) ? 0 : 3)
        : (type === 'video/mp4' || type === 'video/x-m4v' ? 1 : 2)
      // A manifest's size can describe its largest rendition. The player chooses a track.
      const transport = file.url.toLowerCase().startsWith('https:') ? 0 : CLEARTEXT_COST
      return { file, tier, index, score: transport + (adaptive ? 0 : cost(file, targets)) }
    })
    ranked.sort((a, b) => a.tier - b.tier || a.score - b.score || a.index - b.index)
    const seen = new Set<string>()
    const results: VastMediaFile[] = []
    for (const { file } of ranked) {
      if (seen.has(file.url)) continue
      seen.add(file.url)
      results.push(file)
    }
    // Try a different delivery path before a second copy of the same manifest.
    if (ranked[0]?.tier === 0) {
      const mp4 = results.findIndex((file) => mediaContainerType(file.mimeType) === 'video/mp4')
      if (mp4 > 1) results.splice(1, 0, results.splice(mp4, 1)[0]!)
    }
    return results
  }
}

function playable(file: VastMediaFile, capabilities: VastMediaCapabilities, policy: VastMediaSelectionPolicy): boolean {
  const type = mediaContainerType(file.mimeType)
  if (!file.url.trim()) return false
  const supported = capabilities.supportedMimeTypes
  if (!supported.has(type) && !supported.has(file.mimeType.trim().toLowerCase())) return false
  if ((file.delivery === 'streaming' || ADAPTIVE.has(type)) && !capabilities.supportsStreaming) return false
  // DASH exposes individual representations to the player. Its top-level dimensions
  // may describe the largest variant even when a lower one fits the limit.
  if (type === DASH) return true
  const size = policy.maximumResolution
  if (size && ((file.width ?? 0) > size.width || (file.height ?? 0) > size.height)) return false
  if (policy.maximumBitrate != null &&
      Math.max(file.bitrate ?? 0, file.maxBitrate ?? 0, file.minBitrate ?? 0) > policy.maximumBitrate) return false
  return true
}

/**
 * Lower is better. Resolution dominates because upscaling a small creative is
 * the most visible defect; bitrate breaks ties.
 */
function cost(file: VastMediaFile, capabilities: ReturnType<typeof mediaSelectionTargets>): number {
  let score = 0

  const width = file.width !== null && file.width > 0 ? file.width : null
  const height = file.height !== null && file.height > 0 ? file.height : null
  if (width !== null && height !== null) {
    const widthRatio = width / Math.max(capabilities.width, 1)
    const heightRatio = height / Math.max(capabilities.height, 1)
    const ratio = Math.max(widthRatio, heightRatio)
    // Being too small is penalised roughly twice as hard as being too large,
    // since the player can downscale cleanly but not invent detail.
    score += ratio >= 1 ? ratio - 1 : (1 - ratio) * 2
    // Fraction of the player left empty when the video is fitted without cropping.
    score += 1 - Math.min(widthRatio, heightRatio) / ratio
  } else {
    // Undeclared dimensions are common and are not disqualifying, but a file
    // that states its size is a safer pick when one exists.
    score += UNDECLARED_SIZE_COST
  }

  const ceiling = capabilities.preferredBitrate
  const bitrate = effectiveBitrate(file)
  if (ceiling !== null && bitrate !== null) {
    const ratio = bitrate / Math.max(ceiling, 1)
    score += ratio > 1 ? (ratio - 1) * 2 : 0
  }
  return score
}

/** VAST 4 lets a file declare a range instead of a single bitrate. */
function effectiveBitrate(file: VastMediaFile): number | null {
  if (file.bitrate !== null && file.bitrate > 0) return file.bitrate
  const minimum = file.minBitrate
  const maximum = file.maxBitrate
  if (minimum === null || maximum === null) return minimum ?? maximum
  // Whole kbps, as the other SDKs' integer division gives it.
  return Math.trunc((minimum + maximum) / 2)
}

/** What a file that does not state its size gives up to one that does. */
const UNDECLARED_SIZE_COST = 0.5

/** What an `http` rendition gives up to an `https` one: enough to decide a tie, no more. */
const CLEARTEXT_COST = 0.25
