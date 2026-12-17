import { afterEach, describe, expect, it, vi } from 'vitest'
import { VastNotExecutedReason as Reason } from '@kinodaran/vast-core'
import { MockMeasurementAdapter } from '../../../examples/MockMeasurementAdapter.js'
import type { VastMeasurementEvent } from '../src/VastMeasurement.js'
import { VastAdOverlay } from '../src/VastAdOverlay.js'
import type { VastMeasurementEventV1, VastMeasurementSurface } from '../src/VastMeasurement.js'
import { disposeHarnesses, FakeMeasurement, harness, inLine, MEDIA_ERR, TAG, wrapper } from './harness.js'

afterEach(() => {
  disposeHarnesses()
  vi.restoreAllMocks()
})

function verification(vendor: string, framework = 'omid'): string {
  const tracking = '<Tracking event="verificationNotExecuted">https://verify.test/' + vendor + '?reason=[REASON]</Tracking>'
  return '<Verification vendor="' + vendor + '">' +
    '<JavaScriptResource apiFramework="' + framework + '">https://verify.test/code.js</JavaScriptResource>' +
    '<VerificationParameters>opaque</VerificationParameters>' +
    '<TrackingEvents>' + tracking + tracking + '</TrackingEvents></Verification>'
}

const verificationTag = '<AdVerifications>' + verification('one') + verification('two') + '</AdVerifications>'
const viewabilityTag = '<ViewableImpression><Viewable>https://view.test/yes</Viewable>' +
  '<Viewable>https://view.test/yes</Viewable><NotViewable>https://view.test/no</NotViewable>' +
  '<ViewUndetermined>https://view.test/unknown</ViewUndetermined></ViewableImpression>'

function fixture(copies: number): string {
  const tag = inLine({ id: 'creative', duration: '00:00:20', clickThrough: 'https://shop.test/', skipOffset: '00:00:01' })
  return tag.replace(/<(Tracking |Impression>|ClickTracking>)(.*?)<\/(Tracking|Impression|ClickTracking)>/g,
    (node) => Array.from({ length: copies }, (_, index) => node.replace('ads.test/', 'ads.test/' + index + '/')).join(''))
}

describe('measurement per presentation', () => {
  it.each([0, 3])('emits a single semantic event with %i tracker URLs', async (copies) => {
    const measurement = new FakeMeasurement()
    const h = harness({ measurement })
    const done = h.session.playBreak({ xml: fixture(copies) })
    await h.settle()
    h.play(0, 5)
    expect(measurement.recorded).toEqual(['begin creative', 'loaded', 'impression', 'start 20', 'quartile firstQuartile'])
    h.session.reportCustomClick()
    expect(h.session.click()).toBe('https://shop.test/')
    h.play(5, 10)
    expect(measurement.recorded.slice(-2)).toEqual(['clicked', 'quartile midpoint'])
    h.play(10, 15)
    expect(measurement.recorded.slice(-1)[0]).toBe('quartile thirdQuartile')
    h.play(15, 20)
    expect(measurement.recorded).not.toContain('quartile complete')
    h.ad.reachEnd()
    await done
    expect(measurement.recorded.slice(-2)).toEqual(['quartile complete', 'finish'])
    for (const event of ['start', 'impression', 'firstQuartile', 'midpoint', 'thirdQuartile', 'complete', 'click']) {
      expect(h.transport.urls.filter((url) => url.endsWith('/' + event))).toHaveLength(copies)
    }
  })

  it('does not turn a late skip into a completion, even with no tracking URLs', async () => {
    const measurement = new FakeMeasurement()
    const h = harness({ measurement })
    const done = h.session.playBreak({ xml: fixture(0) })
    await h.settle()
    h.play(0, 19.4, 0.2)
    h.session.skip()
    await done
    expect(measurement.recorded).not.toContain('quartile complete')
    expect(measurement.recorded.slice(-2)).toEqual(['skipped', 'finish'])
  })

  it('waits for a presented frame when the browser provides a compositor callback', async () => {
    const measurement = new FakeMeasurement()
    const h = harness({ measurement })
    let frame!: VideoFrameRequestCallback
    h.ad.video.requestVideoFrameCallback = (callback) => { frame = callback; return 1 }
    const done = h.session.playBreak({ xml: inLine('a') })
    await h.settle()
    expect(measurement.recorded).toEqual(['begin a', 'loaded'])
    expect(h.tick(0)).toBe(false)
    frame(0, {} as VideoFrameCallbackMetadata)
    h.tick(0)
    expect(measurement.recorded.slice(-2)).toEqual(['impression', 'start 10'])
    h.session.destroy()
    await done
    expect(measurement.recorded.slice(-1)[0]).toBe('finish')
  })

  it('cancels before the first frame without charging or accepting a late callback', async () => {
    const measurement = new FakeMeasurement()
    const h = harness({ measurement })
    let frame!: VideoFrameRequestCallback
    h.ad.video.requestVideoFrameCallback = (callback) => { frame = callback; return 42 }
    h.ad.video.cancelVideoFrameCallback = vi.fn()
    const done = h.session.playBreak({ xml: inLine({ id: 'a', verifications: viewabilityTag }) })
    await h.settle()
    h.session.destroy()
    h.session.destroy()
    frame(0, {} as VideoFrameCallbackMetadata)
    await done
    expect(h.ad.video.cancelVideoFrameCallback).toHaveBeenCalledWith(42)
    expect(measurement.recorded).toEqual(['begin a', 'loaded', 'finish'])
    expect(h.reported).toEqual(['loaded'])
  })

  it('distinguishes buffering, pause and volume and unregisters media observers on failure', async () => {
    const events: VastMeasurementEventV1[] = []
    const measurement = new FakeMeasurement()
    const original = measurement.record.bind(measurement)
    measurement.record = (event) => { events.push(event); original(event) }
    const h = harness({ measurement })
    const done = h.session.playBreak({ xml: inLine({ id: 'a', withError: false }) })
    await h.settle()
    h.tick(0)
    const send = (type: string) => h.ad.video.dispatchEvent(new Event(type))
    send('waiting')
    send('waiting')
    send('playing')
    h.session.pause()
    await h.settle()
    h.session.resume()
    await h.settle()
    h.ad.video.volume = 0.35
    send('volumechange')
    h.session.setMuted(true)
    send('volumechange')
    h.ad.fail(MEDIA_ERR.DECODE)
    await done
    send('waiting')
    send('playing')
    expect(events.slice(3)).toEqual([
      { type: 'bufferStart' }, { type: 'bufferFinish' }, { type: 'pause' }, { type: 'resume' },
      { type: 'volumeChange', volume: 0.35 }, { type: 'volumeChange', volume: 0 },
      { type: 'failed', error: 405 },
    ])
    expect(measurement.recorded.slice(-1)[0]).toBe('finish')
  })

  it('reports actual controls and drops page controls in PiP', async () => {
    const surfaces: VastMeasurementSurface[] = []
    const measurement = Object.assign(new FakeMeasurement(), {
      surfaceChanged: (surface: VastMeasurementSurface) => surfaces.push(surface),
    })
    const h = harness({ measurement })
    const overlay = new VastAdOverlay(h.session)
    const done = h.session.playBreak({ xml: inLine({ id: 'a', skipOffset: '00:00:01' }) })
    await h.settle()
    h.tick(0)
    const button = document.createElement('button')
    h.container.appendChild(button)
    const remove = h.session.registerMeasurementControl(button, 'closeAd')
    const controls = surfaces.slice(-1)[0]!.controls.map((c) => c.element)
    expect(controls).toContain(button)
    expect(controls).toContain(overlay.root.querySelector('.vast-skip'))
    expect(controls).not.toContain(overlay.root)
    expect(controls).not.toContain(overlay.root.querySelector('.vast-click'))
    remove()
    expect(surfaces.slice(-1)[0]!.controls.map((c) => c.element)).not.toContain(button)
    Object.defineProperty(document, 'pictureInPictureElement', { configurable: true, value: h.ad.video })
    try {
      h.ad.video.dispatchEvent(new Event('enterpictureinpicture'))
      expect(surfaces.slice(-1)[0]?.playerState).toBe('pictureInPicture')
      expect(surfaces.slice(-1)[0]?.controls).toEqual([])
      expect(surfaces.slice(-1)[0]?.videoElement).toBe(h.ad.video)
    } finally {
      Reflect.deleteProperty(document, 'pictureInPictureElement')
    }
    h.ad.video.dispatchEvent(new Event('leavepictureinpicture'))
    expect(surfaces.slice(-1)[0]?.playerState).toBe('normal')
    expect(measurement.recorded.filter((s) => s === 'playerStateChange')).toHaveLength(2)
    overlay.destroy()
    h.session.destroy()
    await done
  })

  it('isolates late results and retains the original adapter through teardown', async () => {
    const first = Object.assign(new FakeMeasurement(), { verificationVendors: ['one', 'two'] })
    const second = Object.assign(new FakeMeasurement(), { verificationVendors: ['one', 'two'] })
    const h = harness({ measurement: first })
    const xml = inLine({ id: 'same', verifications: verificationTag + viewabilityTag })
    const previous = h.session.playBreak({ xml })
    await h.settle()
    const old = first.contexts[0]!
    h.session.measurement = second
    await h.finishAd()
    await previous
    const next = h.session.playBreak({ xml })
    await h.settle()
    h.tick(0)
    const current = second.contexts[0]!
    expect(current.token).not.toBe(old.token)
    expect(old.reportVerificationNotExecuted(old.verifications[0]!, 3)).toBe(false)
    expect(current.reportVerificationNotExecuted(old.verifications[0]!, 3)).toBe(false)
    expect(old.reportViewability('viewable')).toBe(false)
    expect(h.session.reportViewability(old.token, 'viewable')).toBe(false)
    expect(h.transport.urlsFor('https://verify.test/')).toEqual([])
    expect(h.transport.urlsFor('https://view.test/')).toEqual(['https://view.test/unknown'])
    expect(first.recorded.slice(-1)[0]).toBe('finish')
    h.session.destroy()
    await next
    expect(second.recorded.slice(-1)[0]).toBe('finish')
  })

  it.each(['begin', 'record', 'finish'] as const)('isolates a throwing %s method', async (method) => {
    const measurement = new FakeMeasurement()
    measurement[method] = () => { throw new Error('adapter failure') }
    const finish = vi.spyOn(measurement, 'finish')
    const h = harness({ measurement })
    const done = h.session.playBreak({ xml: inLine('a') })
    await h.settle()
    await h.finishAd()
    expect((await done).outcome.type).toBe('completed')
    expect(h.reported).toContain('complete')
    expect(finish).toHaveBeenCalledTimes(1)
  })

  it.each(['viewable', 'notViewable', 'viewUndetermined'] as const)('only sends %s once, without requiring OMID', async (result) => {
    const h = harness()
    const done = h.session.playBreak({ xml: inLine({ id: 'a', verifications: viewabilityTag }) })
    await h.settle()
    const token = h.session.measurementToken!
    expect(h.session.reportViewability(token, result)).toBe(false)
    h.tick(0)
    expect(h.session.reportViewability(token, result)).toBe(true)
    expect(h.session.reportViewability(token, 'viewable')).toBe(false)
    expect(h.transport.urlsFor('https://view.test/')).toHaveLength(result === 'viewable' ? 1 : 0)
    h.session.destroy()
    await done
    const path = { viewable: 'yes', notViewable: 'no', viewUndetermined: 'unknown' }[result]
    expect(h.transport.urlsFor('https://view.test/')).toEqual(['https://view.test/' + path])
  })

  it('accepts an independent host result at the end of an ad without OMID', async () => {
    const h = harness()
    const done = h.session.playBreak({ xml: inLine({ id: 'a', verifications: viewabilityTag }) })
    await h.settle()
    const token = h.session.measurementToken!
    h.session.on('adFinished', () => h.session.reportViewability(token, 'notViewable'))
    await h.finishAd()
    await done
    expect(h.transport.urlsFor('https://view.test/')).toEqual(['https://view.test/no'])
    expect(h.session.reportViewability(token, 'viewable')).toBe(false)
  })

  it('reports one result per verification and unique URL, independently from viewability', async () => {
    const measurement = Object.assign(new FakeMeasurement(), {
      verificationVendors: ['good', 'failed', 'rejected', 'unsupported'],
      acceptsVerification: (v: { vendor: string | null }) => v.vendor !== 'rejected',
    })
    const h = harness({ measurement })
    const verifications = '<AdVerifications>' + verification('rejected') + verification('unsupported', 'vpaid') +
      verification('good') + verification('failed') + '</AdVerifications>'
    const done = h.session.playBreak({ xml: inLine({ id: 'a', verifications: verifications + viewabilityTag }) })
    await h.settle()
    const context = measurement.contexts[0]!
    expect(context.resources.map(({ verification }) => verification.vendor)).toEqual(['good', 'failed'])
    const good = context.resources[0]!.verification
    const failed = context.resources[1]!.verification
    expect(context.reportVerificationExecuted(good)).toBe(true)
    expect(context.reportVerificationNotExecuted(good, 3)).toBe(false)
    h.tick(0)
    expect(context.reportVerificationNotExecuted(failed, Reason.RESOURCE_LOAD_ERROR)).toBe(true)
    expect(context.reportVerificationNotExecuted(failed, 3)).toBe(false)
    expect(context.reportViewability('viewable')).toBe(true)
    h.session.destroy()
    await done
    expect(h.transport.urlsFor('https://verify.test/')).toEqual([
      'https://verify.test/rejected?reason=1', 'https://verify.test/unsupported?reason=2', 'https://verify.test/failed?reason=3',
    ])
    expect(h.transport.urlsFor('https://view.test/')).toEqual(['https://view.test/yes'])
  })

  it('passes only supported vendors to the adapter and defers unsupported reports until impression', async () => {
    const measurement = Object.assign(new FakeMeasurement(), { verificationVendors: [' one ', 'one'] })
    const h = harness({ measurement })
    const done = h.session.playBreak({ xml: inLine({ id: 'a', verifications: verificationTag }) })
    await h.settle()
    const context = measurement.contexts[0]!
    expect(context.resources.map(({ verification }) => verification.vendor)).toEqual(['one'])
    expect(context.reportVerificationExecuted(context.verifications[1]!)).toBe(false)
    expect(h.transport.urlsFor('https://verify.test/')).toEqual([])
    h.tick(0)
    h.session.destroy()
    await done
    expect(h.transport.urlsFor('https://verify.test/')).toEqual(['https://verify.test/two?reason=2'])
  })

  it('suppresses measurement at request time without suppressing ordinary tracking', async () => {
    const measurement = new FakeMeasurement()
    const xml = inLine({ id: 'a', verifications: verificationTag + viewabilityTag })
    const h = harness({ measurement, documents: { [TAG + '?api=-1']: xml } })
    h.session.measurementReportingEnabled = false
    const done = h.session.playBreak(TAG + '?api=[APIFRAMEWORKS]')
    await h.settle()
    expect(h.session.measurementToken).toBeNull()
    await h.finishAd()
    expect((await done).outcome.type).toBe('completed')
    expect(h.loader.requests).toEqual([TAG + '?api=-1'])
    expect(measurement.recorded).toEqual([])
    expect(h.transport.urlsFor('https://verify.test/')).toEqual([])
    expect(h.transport.urlsFor('https://view.test/')).toEqual([])
    expect(h.reported).toContain('impression')
  })

  it.each([true, false])('revokes a run and drops pending results, pending first frame %s', async (pending) => {
    const measurement = Object.assign(new FakeMeasurement(), { verificationVendors: ['one', 'two'] })
    const h = harness({ measurement })
    let frame!: VideoFrameRequestCallback
    if (pending) h.ad.video.requestVideoFrameCallback = (callback) => { frame = callback; return 1 }
    const done = h.session.playBreak({ xml: inLine({ id: 'a', verifications: verificationTag + viewabilityTag }) })
    await h.settle()
    const ctx = measurement.contexts[0]!
    if (pending) {
      expect(ctx.reportVerificationNotExecuted(ctx.verifications[0]!, 3)).toBe(true)
    } else {
      h.tick(0)
      expect(ctx.reportViewability('notViewable')).toBe(true)
    }
    h.session.measurementReportingEnabled = false
    expect(h.session.measurementToken).toBeNull()
    expect(ctx.reportVerificationNotExecuted(ctx.verifications[1]!, 3)).toBe(false)
    expect(ctx.reportViewability('viewable')).toBe(false)
    h.session.measurementReportingEnabled = true
    if (pending) frame(0, {} as VideoFrameCallbackMetadata)
    await h.finishAd()
    expect((await done).outcome.type).toBe('completed')
    expect(measurement.recorded.filter((event) => event === 'finish')).toHaveLength(1)
    expect(h.transport.urlsFor('https://verify.test/')).toEqual([])
    expect(h.transport.urlsFor('https://view.test/')).toEqual([])
  })

  it('withdraws lost readiness before impression and expires adapter callbacks', async () => {
    const measurement = Object.assign(new FakeMeasurement(), { verificationVendors: ['one', 'two'] })
    const h = harness({ measurement })
    const xml = inLine({ id: 'a', verifications: verificationTag, impressions: ['https://imp.test/[APIFRAMEWORKS]'] })
    const done = h.session.playBreak({ xml })
    await h.settle()
    const ctx = measurement.contexts[0]!
    measurement.isReady = () => false
    h.tick(0)
    expect(ctx.reportVerificationExecuted(ctx.verifications[0]!)).toBe(false)
    expect(ctx.reportViewability('viewable')).toBe(false)
    expect(h.transport.urlsFor('https://imp.test/')).toEqual(['https://imp.test/-1'])
    expect(h.transport.urlsFor('https://verify.test/')).toEqual(['https://verify.test/one?reason=2', 'https://verify.test/two?reason=2'])
    await h.finishAd()
    await done
    expect(measurement.recorded).toEqual(['begin a', 'loaded', 'finish'])
  })

  it.each([true, false])('gates initial, wrapper and tracker macros on explicit readiness %s', async (ready) => {
    const measurement = new FakeMeasurement()
    measurement.isReady = () => ready
    const macros = '?p=[OMIDPARTNER]&v=%5BVERIFICATIONVENDORS%5D&a=[APIFRAMEWORKS]&r=[REASON]'
    const expanded = ready ? '?p=Kinodaran%2F1.0&v=measure.test-omid&a=7&r=-1' : '?p=-1&v=-1&a=-1&r=-1'
    const next = 'https://ads.test/sub.xml'
    const h = harness({
      measurement,
      configuration: { macroValues: { custom: { APIFRAMEWORKS: '7', REASON: '3' } } },
      documents: {
        [TAG + expanded]: wrapper({ id: 'outer', tagUri: next + macros }),
        [next + expanded]: inLine({ id: 'a', verifications: verificationTag, impressions: ['https://imp.test/' + macros] }),
      },
    })
    const done = h.session.playBreak(TAG + macros)
    await h.settle()
    h.tick(0)
    expect(h.loader.requests).toEqual([TAG + expanded, next + expanded])
    expect(h.transport.urlsFor('https://imp.test/')).toEqual(['https://imp.test/' + expanded])
    expect(measurement.contexts).toHaveLength(ready ? 1 : 0)
    h.session.destroy()
    await done
  })
})

describe('measurement compatibility and ordering', () => {
  it('runs the example without advertising or loading any third-party service', async () => {
    const measurement = new MockMeasurementAdapter()
    const h = harness({ measurement })
    const done = h.session.playBreak({ xml: inLine({ id: 'a', verifications: viewabilityTag }) })
    await h.settle()
    h.play(0, 2)
    expect(measurement.reportMeasuredResult('viewable')).toBe(true)
    h.session.destroy()
    await done
    expect(measurement.finishes).toBe(1)
    expect(measurement.surface).toBeNull()
    expect(measurement.reportMeasuredResult('viewable')).toBe(false)
  })

  it('retains the old event union and start object for a legacy observer', async () => {
    const events: VastMeasurementEvent[] = []
    const h = harness({ measurement: {
      begin() {}, record(event: VastMeasurementEvent) { events.push(event) }, finish() {}, omidPartner: 'legacy/1',
    } })
    const done = h.session.playBreak({ xml: inLine({ id: 'a', impressions: ['https://imp.test/[APIFRAMEWORKS]'] }) })
    await h.settle()
    h.tick(0)
    h.session.setMuted(true)
    expect(events).toEqual([{ type: 'impression' }, { type: 'start', duration: 10, isMuted: false }])
    expect(h.transport.urls).toContain('https://imp.test/-1')
    h.session.destroy()
    await done
  })

  it('accepts a frame presented before playing, without an impression until playback starts', async () => {
    const measurement = new FakeMeasurement()
    const h = harness({ measurement, autoStart: false })
    let frame!: VideoFrameRequestCallback
    h.ad.video.requestVideoFrameCallback = (callback) => { frame = callback; return 5 }
    const done = h.session.playBreak({ xml: inLine('a') })
    await h.settle()
    frame(0, {} as VideoFrameCallbackMetadata)
    expect(measurement.recorded).toEqual(['begin a'])
    h.ad.startPlayback()
    h.tick(0)
    expect(measurement.recorded.slice(-3)).toEqual(['loaded', 'impression', 'start 10'])
    h.session.destroy()
    await done
  })

  it('allows local measurement without claiming OMID and rejects old callbacks after an adapter fault', async () => {
    const measurement = new FakeMeasurement()
    Reflect.deleteProperty(measurement, 'omidPartner')
    const h = harness({ measurement })
    const done = h.session.playBreak({ xml: inLine({
      id: 'a', verifications: viewabilityTag, impressions: ['https://imp.test/[APIFRAMEWORKS]/[VERIFICATIONVENDORS]'],
    }) })
    await h.settle()
    h.tick(0)
    const context = measurement.contexts[0]!
    expect(h.transport.urls).toContain('https://imp.test/-1/-1')
    expect(measurement.recorded).toContain('impression')
    measurement.record = async () => { throw new Error('late failure') }
    h.play(0, 3)
    await h.settle()
    expect(context.reportViewability('viewable')).toBe(false)
    expect(h.session.reportViewability(context.token, 'notViewable')).toBe(true)
    h.session.destroy()
    await done
    expect(measurement.recorded.filter((s) => s === 'finish')).toHaveLength(1)
    expect(h.transport.urlsFor('https://view.test/')).toEqual(['https://view.test/no'])
  })

  it('reports a premature end once before finish even without error trackers', async () => {
    const measurement = new FakeMeasurement()
    const h = harness({ measurement })
    const done = h.session.playBreak({ xml: inLine({ id: 'a', withError: false }) })
    await h.settle()
    h.play(0, 1)
    h.ad.reachEnd()
    expect((await done).outcome.type).toBe('failed')
    expect(measurement.recorded.slice(-2)).toEqual(['failed 405', 'finish'])
  })
})
