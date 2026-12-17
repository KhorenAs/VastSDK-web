import type {
  VastMeasurementContextV1,
  VastMeasurementEventV1,
  VastMeasurementSurface,
  VastMeasurementV1,
  VastViewability,
} from '@kinodaran/vast-kit'

/**
 * Local lifecycle probe. Uses no partner identity, vendor scripts or requests.
 * A host may explicitly supply a result from its own independent measurement.
 */
export class MockMeasurementAdapter implements VastMeasurementV1 {
  readonly events: VastMeasurementEventV1[] = []
  private context: VastMeasurementContextV1 | null = null
  surface: VastMeasurementSurface | null = null
  finishes = 0

  isReady(): boolean {
    return true
  }

  begin(context: VastMeasurementContextV1): void {
    this.events.length = 0
    this.context = context
    this.surface = context
  }

  surfaceChanged(surface: VastMeasurementSurface): void {
    this.surface = surface
  }

  record(event: VastMeasurementEventV1): void {
    this.events.push(event)
  }

  reportMeasuredResult(result: VastViewability): boolean {
    return this.context?.reportViewability(result) ?? false
  }

  finish(): void {
    this.context = null
    this.surface = null
    this.finishes++
  }
}
