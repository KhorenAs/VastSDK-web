export const DASH_MIME = 'application/dash+xml'
export const HLS_MIMES: readonly string[] = ['application/vnd.apple.mpegurl', 'application/x-mpegurl']
export type VastWebVideoFormat = 'hls' | 'dash' | 'mp4'

export function supportsDashPlayback(): boolean {
  return typeof MediaSource !== 'undefined' &&
    MediaSource.isTypeSupported('video/mp4; codecs="avc1.4d401e"')
}

export function preferredWebVideoFormat(
  userAgent: string | null,
  canPlayType: (mimeType: string) => boolean,
  supportsDash: boolean,
): VastWebVideoFormat | null {
  const safari = /\bVersion\/[\d.]+.*\bSafari\//.test(userAgent ?? '') &&
    !/\b(?:Chrome|Chromium|CriOS|Firefox|FxiOS|Edg|EdgiOS|OPR|OPiOS)\//.test(userAgent ?? '')
  if (safari) return HLS_MIMES.some(canPlayType) ? 'hls' : null
  return supportsDash ? 'dash' : null
}

/** Formats to put in the ad request's video_formats field. */
export function webVideoFormats(): VastWebVideoFormat[] {
  if (typeof document === 'undefined') return ['mp4']
  const video = document.createElement('video')
  const preferred = preferredWebVideoFormat(
    document.defaultView?.navigator.userAgent ?? null,
    (mimeType) => video.canPlayType(mimeType) !== '',
    supportsDashPlayback(),
  )
  return preferred ? [preferred, 'mp4'] : ['mp4']
}

/** Network Information is optional. Reading the current estimate never starts a transfer. */
export function browserNetworkHints(): { estimatedBandwidthKbps: number | null; saveData: boolean } {
  const connection = typeof navigator === 'undefined' ? undefined :
    (navigator as Navigator & { connection?: { downlink?: number; saveData?: boolean } }).connection
  const speed = connection?.downlink
  return {
    estimatedBandwidthKbps: speed && Number.isFinite(speed) && speed > 0 ? speed * 1000 : null,
    saveData: connection?.saveData === true,
  }
}

/** Only probe RFC 6381 strings. Descriptive labels like H.264 carry no profile information. */
export function canPlayCodec(type: string, codec: string | null, probe: (mime: string) => boolean): boolean {
  if (!codec || type === DASH_MIME || HLS_MIMES.includes(type)) return true
  const codecs = codec.split(',').map((part) => part.trim())
  if (!codecs.every((value) => /^(?:(?:avc1|avc3|av01|vp09|hvc1|hev1|mp4a|mp4v)(?:\.[a-z0-9]+)+|vp8|vp9|opus|vorbis)$/i.test(value))) return true
  return probe(type + '; codecs="' + codecs.join(', ') + '"')
}
