import {
  VastNotExecutedReason as Reason,
  omidResource,
  type VastAd,
  type VastBeacon,
  type VastBeaconKind,
  type VastNotExecutedReason,
  type VastMacroContext,
  type VastVerification,
} from '@kinodaran/vast-core'
import type {
  VastMeasurementAdapter,
  VastMeasurementV1,
  VastMeasurementContextV1,
  VastMeasurementEventV1,
  VastMeasurementSurface,
  VastViewability,
} from './VastMeasurement.js'
import { VastLog } from './VastLog.js'

function modern(adapter: VastMeasurementAdapter): adapter is VastMeasurementV1 {
  return 'isReady' in adapter
}

function capabilities(adapter: VastMeasurementV1): VastMacroContext {
  const omidPartner = adapter.omidPartner?.trim()
  if (!omidPartner) return {}
  const verificationVendors = [...new Set((adapter.verificationVendors ?? []).map((key) => key.trim()).filter(Boolean))]
  return { omidPartner, verificationVendors, executesOmid: true }
}

export function measurementCapabilities(adapter: VastMeasurementAdapter | null): VastMacroContext {
  try {
    return adapter && modern(adapter) && adapter.isReady() === true ? capabilities(adapter) : {}
  } catch {
    return {}
  }
}

/** Bound to one creative. No asynchronous result ever looks up a later active ad. */
export class VastMeasurementRun {
  readonly token = Symbol('VAST ad')
  private observer: VastMeasurementAdapter | null = null
  private live = true
  private impressed = false
  private terminal = false
  private buffering = false
  private volume = 0
  private surface: VastMeasurementSurface | null = null
  private outcome: VastViewability | null = null
  private readonly selected = new Set<VastVerification>()
  private readonly results = new Map<VastVerification, VastNotExecutedReason | 'executed'>()
  private readonly notified = new Set<VastVerification>()
  private capabilities: VastMacroContext = {}

  constructor(
    private readonly ad: VastAd,
    private readonly send: (beacons: VastBeacon[]) => void,
  ) {}

  get active(): boolean {
    return this.live
  }

  get observing(): boolean {
    return this.live && this.observer !== null
  }

  get macros(): VastMacroContext {
    this.checkReadiness()
    return this.capabilities
  }

  /** A revoked adapter is never restarted midway through a creative. */
  private checkReadiness(): boolean {
    const adapter = this.observer
    if (!this.live || !adapter) return false
    try {
      if (!modern(adapter)) return true
      if (adapter.isReady() === true) {
        const current = capabilities(adapter)
        if (!this.capabilities.executesOmid || current.executesOmid) return true
      }
    } catch {
      // Treat a failing readiness check as loss of support.
    }
    this.stopAdapter()
    if (!this.impressed) this.unsupported()
    return false
  }

  begin(observer: VastMeasurementAdapter | null, surface: VastMeasurementSurface): void {
    this.surface = surface
    this.volume = this.effectiveVolume()
    const resources: Array<VastMeasurementContextV1['resources'][number]> = []
    try {
      if (observer && (!modern(observer) || observer.isReady() === true)) {
        this.observer = observer
        if (modern(observer)) this.capabilities = capabilities(observer)
      }
      const vendors = this.capabilities.verificationVendors ?? []
      for (const verification of this.ad.adVerifications) {
        const resource = omidResource(verification)
        const supported = vendors.length === 0 || (verification.vendor !== null && vendors.includes(verification.vendor))
        if (!resource || !this.capabilities.executesOmid || !supported) {
          this.results.set(verification, Reason.RESOURCE_NOT_SUPPORTED)
        } else if (observer && modern(observer) && observer.acceptsVerification && !observer.acceptsVerification(verification, resource)) {
          this.results.set(verification, Reason.PUBLISHER_REJECTED)
        } else {
          this.selected.add(verification)
          resources.push({ verification, resource })
        }
      }
    } catch {
      this.observer = null
      this.unsupported()
    }
    this.call((adapter) => adapter.begin({
      ...surface, ad: this.ad, token: this.token, verifications: this.ad.adVerifications, resources,
      reportVerificationExecuted: (v) => this.verification(v, 'executed'),
      reportVerificationNotExecuted: (v, reason) => this.verification(v, reason),
      reportViewability: (result) => this.observer === adapter && this.checkReadiness() && this.viewability(result),
    }), true)
  }

  private unsupported(): void {
    this.capabilities = {}
    for (const v of this.ad.adVerifications) {
      if (!this.results.has(v)) this.results.set(v, Reason.RESOURCE_NOT_SUPPORTED)
    }
  }

  private call(action: (adapter: VastMeasurementAdapter) => unknown, opening = false): void {
    if (!this.live || !this.observer || (!opening && !this.checkReadiness())) return
    const adapter = this.observer
    const failed = (): void => {
      if (!this.live || this.observer !== adapter) return
      this.stopAdapter()
      if (!this.impressed) this.unsupported()
      VastLog.warning('measurement adapter failed')
    }
    try {
      const result = action(adapter)
      if (result) void Promise.resolve(result).catch(failed)
    } catch {
      failed()
    }
  }

  private stopAdapter(): void {
    const adapter = this.observer
    this.observer = null
    this.capabilities = {}
    try {
      const result: unknown = adapter?.finish()
      if (result) void Promise.resolve(result).catch(() => VastLog.warning('measurement adapter could not finish'))
    } catch {
      VastLog.warning('measurement adapter could not finish')
    }
  }

  private effectiveVolume(): number {
    const video = this.surface?.videoElement
    return video && !video.muted && Number.isFinite(video.volume) ? Math.max(0, Math.min(1, video.volume)) : 0
  }

  refresh(surface: VastMeasurementSurface): void {
    if (!this.live || !this.observer) return
    const changed = this.surface?.playerState !== surface.playerState
    this.surface = surface
    this.call((adapter) => modern(adapter) && adapter.surfaceChanged?.(surface))
    if (changed && this.impressed && !this.terminal) this.record({ type: 'playerStateChange', state: surface.playerState })
  }

  volumeChanged(): void {
    const volume = this.effectiveVolume()
    if (volume === this.volume) return
    this.volume = volume
    if (this.impressed && !this.terminal) this.record({ type: 'volumeChange', volume })
  }

  buffer(waiting: boolean): void {
    if (!this.impressed || this.terminal || this.buffering === waiting) return
    this.buffering = waiting
    this.record({ type: waiting ? 'bufferStart' : 'bufferFinish' })
  }

  private record(event: VastMeasurementEventV1): void {
    this.call((adapter) => {
      if (modern(adapter)) return adapter.record(event)
      switch (event.type) {
        case 'loaded':
        case 'bufferStart':
        case 'bufferFinish':
        case 'volumeChange':
        case 'playerStateChange':
          return
        case 'start':
          return adapter.record({ type: 'start', duration: event.duration, isMuted: event.isMuted })
        default:
          return adapter.record(event)
      }
    })
  }

  /** Driven directly by playback transitions, including when the tag has zero trackers. */
  event(kind: VastBeaconKind, duration: number, muted: boolean): void {
    if (!this.live || this.terminal) return
    if (kind.type === 'error' || (kind.type === 'tracking' && (kind.event === 'skip' || kind.event === 'complete'))) {
      this.terminal = true
    }
    switch (kind.type) {
      case 'impression':
        this.checkReadiness()
        this.impressed = true
        this.record({ type: 'impression' })
        for (const [v, result] of this.results) this.notifyFailure(v, result)
        break
      case 'error':
        this.record({ type: 'failed', error: kind.error })
        break
      case 'clickTracking':
        this.record({ type: 'clicked' })
        break
      case 'progress':
        this.record({ type: 'progress', offset: kind.offset })
        break
      case 'tracking':
        switch (kind.event) {
          case 'loaded':
          case 'pause':
          case 'resume':
            this.record({ type: kind.event })
            break
          case 'start':
            this.volume = muted ? 0 : this.effectiveVolume()
            this.record({ type: 'start', duration, isMuted: this.volume === 0, volume: this.volume })
            break
          case 'firstQuartile':
          case 'midpoint':
          case 'thirdQuartile':
          case 'complete':
            this.record({ type: 'quartile', event: kind.event })
            break
          case 'skip':
            this.record({ type: 'skipped' })
        }
    }
  }

  verification(verification: VastVerification, result: VastNotExecutedReason | 'executed'): boolean {
    if (!this.checkReadiness() || !this.selected.has(verification) || this.results.has(verification)) return false
    if (result !== 'executed' && result !== 1 && result !== 2 && result !== 3) return false
    this.results.set(verification, result)
    this.notifyFailure(verification, result)
    return true
  }

  private notifyFailure(v: VastVerification, result: VastNotExecutedReason | 'executed'): void {
    if (!this.live || !this.impressed || result === 'executed' || this.notified.has(v)) return
    this.notified.add(v)
    this.send([...new Set(v.notExecutedTrackers)].map((url) => ({
      kind: { type: 'verificationNotExecuted', reason: result }, url, adId: this.ad.id,
    })))
  }

  viewability(result: VastViewability): boolean {
    if (!this.live || !this.impressed || this.outcome !== null) return false
    if (result !== 'viewable' && result !== 'notViewable' && result !== 'viewUndetermined') return false
    this.outcome = result
    if (result === 'viewable') this.sendViewability(result)
    return true
  }

  private sendViewability(result: VastViewability): void {
    const urls = this.ad.viewableImpression?.[result] ?? []
    this.send([...new Set(urls)].map((url) => ({ kind: { type: result }, url, adId: this.ad.id })))
  }

  /** Policy withdrawal discards all pending outcomes, including the unknown fallback. */
  cancel(): void {
    this.close(false)
  }

  finish(): void {
    this.close(true)
  }

  private close(report: boolean): void {
    if (!this.live) return
    if (report) this.checkReadiness()
    if (!this.live) return
    this.live = false
    if (report && this.impressed && this.outcome !== 'viewable') this.sendViewability(this.outcome ?? 'viewUndetermined')
    this.stopAdapter()
    this.surface = null
  }
}
