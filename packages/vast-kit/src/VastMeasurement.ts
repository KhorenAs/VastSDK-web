import type {
  VastAd,
  VastError,
  VastNotExecutedReason,
  VastTrackingEvent,
  VastVerification,
  VastVerificationResource,
} from '@kinodaran/vast-core'

/**
 * Original observer API. Kept for source compatibility with exhaustive switches.
 * Use VastMeasurementV1 for explicit readiness, extended media events and results.
 */
export interface VastMeasurement {
  begin(context: VastMeasurementContext): void
  record(event: VastMeasurementEvent): void
  finish(): void
  readonly omidPartner?: string | null
}

export interface VastMeasurementContext {
  readonly ad: VastAd
  readonly verifications: readonly VastVerification[]
  readonly videoElement: HTMLVideoElement
  readonly slotElement: HTMLElement
}

export type VastMeasurementAdapter = VastMeasurement | VastMeasurementV1

/** The host owns vendor execution. This library never runs VAST JavaScript. */
export interface VastMeasurementV1 {
  /** Synchronous readiness. Legacy observers without this method never advertise OMID. */
  isReady(): boolean
  /** An explicit refusal yields VAST reason 1 for that verification. */
  acceptsVerification?(verification: VastVerification, resource: VastVerificationResource): boolean
  /** The actual OM Partner name/version. Both this value and positive readiness are required. */
  readonly omidPartner?: string | null
  /** Vendor keys supported by this integration, independent of any particular tag. */
  readonly verificationVendors?: readonly string[]
  begin(context: VastMeasurementContextV1): void
  record(event: VastMeasurementEventV1): void
  /** Updated bindings, including controls that appeared after the first frame. */
  surfaceChanged?(surface: VastMeasurementSurface): void
  /** Called once per begin, including teardown and errors. */
  finish(): void
}

export type VastViewability = 'viewable' | 'notViewable' | 'viewUndetermined'
export type VastPlayerState = 'normal' | 'fullscreen' | 'pictureInPicture' | 'hidden'

/** A control identified by the UI. The integrator decides how to register it. */
export interface VastMeasurementControl {
  readonly element: HTMLElement
  readonly purpose: 'videoControls' | 'closeAd' | 'other'
}

export interface VastMeasurementSurface {
  readonly videoElement: HTMLVideoElement
  readonly slotElement: HTMLElement
  readonly playerState: VastPlayerState
  readonly controls: readonly VastMeasurementControl[]
}

export interface VastMeasurementContextV1 extends VastMeasurementContext, VastMeasurementSurface {
  /** Unique to one presentation, even if two ads share a VAST id. */
  readonly token: symbol
  /** Only supported resources accepted for this presentation. */
  readonly resources: readonly {
    readonly verification: VastVerification
    readonly resource: VastVerificationResource
  }[]
  /** These callbacks expire at finish. Use them for asynchronous results. */
  reportVerificationExecuted(verification: VastVerification): boolean
  reportVerificationNotExecuted(verification: VastVerification, reason: VastNotExecutedReason): boolean
  reportViewability(result: VastViewability): boolean
}

export type VastMeasurementEvent =
  | { readonly type: 'impression' }
  | { readonly type: 'start'; readonly duration: number; readonly isMuted: boolean }
  /** The original API represents completion as the final quartile. */
  | { readonly type: 'quartile'; readonly event: VastTrackingEvent }
  | { readonly type: 'progress'; readonly offset: number }
  | { readonly type: 'pause' }
  | { readonly type: 'resume' }
  | { readonly type: 'skipped' }
  | { readonly type: 'clicked' }
  | { readonly type: 'failed'; readonly error: VastError }

export type VastMeasurementEventV1 =
  | Exclude<VastMeasurementEvent, { type: 'start' }>
  | { readonly type: 'start'; readonly duration: number; readonly isMuted: boolean; readonly volume: number }
  | { readonly type: 'loaded' }
  | { readonly type: 'bufferStart' }
  | { readonly type: 'bufferFinish' }
  | { readonly type: 'volumeChange'; readonly volume: number }
  | { readonly type: 'playerStateChange'; readonly state: VastPlayerState }
