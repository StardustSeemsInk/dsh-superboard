/**
 * Chart geometry tests.
 *
 * The picture is the one artifact in this plugin whose bugs do not announce themselves: a line
 * drawn against the wrong domain, a gap turned into a straight segment, or a log axis that silently
 * drops the zero is still a chart, still looks plausible, and still says something false. So the
 * pure half is pinned here and the render smoke test covers the mount.
 *
 * Run with `node --test`.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import vm from 'node:vm'

const CLIENT_PATH = new URL('../src/client.js', import.meta.url)

/** The smallest React stand-in the factory needs to load; nothing here renders. */
const fakeReact = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  Fragment: Symbol('react.fragment'),
  useRef: (initial) => ({ current: initial }),
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  useEffect: () => {},
  useMemo: (compute) => compute(),
  useCallback: (callback) => callback,
  useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
}

const sandbox = {
  window: { __ModuleLoader__: { load: (definition) => (registered = definition) } },
  requestAnimationFrame: (callback) => {
    callback()
    return 1
  },
  cancelAnimationFrame: () => {},
  fetch: () => ({ catch: () => {} }),
  ResizeObserver: undefined,
  localStorage: { getItem: () => null, setItem: () => {} },
  Math,
  JSON,
  String,
  Number,
  Object,
  Array,
  Set,
  Map,
  Boolean,
  Error,
  Date,
}
let registered
sandbox.globalThis = sandbox
vm.createContext(sandbox)
new vm.Script(readFileSync(CLIENT_PATH, 'utf8'), { filename: 'client.js' }).runInContext(sandbox)
const client = registered.factory((specifier) => {
  if (specifier === 'react') return fakeReact
  throw new Error(`unexpected require(${JSON.stringify(specifier)})`)
})

const { chartGeometry, latestValue, formatMetric, formatAxisNumber, tickValue } = client

/** A block with one or more series, defaulting to the ordinary loss/acc pair. */
function chart(overrides = {}) {
  return {
    kind: 'live-chart',
    source: 'train',
    series: [{ key: 'loss' }],
    ...overrides,
  }
}

/** A run of points where every value is `value(step)`. */
function run(steps, values) {
  return steps.map((step) => ({ x: step, values: values(step) }))
}

// ---------------------------------------------------------------------------
// Empty and degenerate
// ---------------------------------------------------------------------------

test('nothing to draw is undefined rather than an axis around nothing', () => {
  assert.equal(chartGeometry(chart(), [], []), undefined)
  assert.equal(chartGeometry(chart({ series: [] }), run([1, 2], () => ({ loss: 1 })), []), undefined)
})

test('points whose x is not a number are not plotted', () => {
  const points = [{ x: 'nope', values: { loss: 1 } }, { x: 1, values: { loss: 2 } }]
  const geometry = chartGeometry(chart(), points, [])
  assert.equal(geometry.xMin, 0.5)
  assert.equal(geometry.xMax, 1.5)
})

test('a single point is centred rather than dividing by zero', () => {
  const geometry = chartGeometry(chart(), [{ x: 5, values: { loss: 1 } }], [])
  assert.equal(geometry.xMin, 4.5)
  assert.equal(geometry.xMax, 5.5)
  const path = geometry.paths[0].d
  // One move, no line: the point exists but says nothing about a trend.
  assert.match(path, /^M[\d.]+ [\d.]+$/)
})

test('a flat run gets padding so the line does not sit on an edge', () => {
  const points = run([1, 2, 3], () => ({ loss: 2 }))
  const geometry = chartGeometry(chart(), points, [])
  assert.equal(geometry.left.min < 2, true)
  assert.equal(geometry.left.max > 2, true)
  const ys = [...geometry.paths[0].d.matchAll(/[ML]([\d.]+) ([\d.]+)/g)].map((match) => Number(match[2]))
  // Every y is the same, and it is strictly inside the plot box rather than on its border.
  assert.equal(new Set(ys).size, 1)
  assert.equal(ys[0] > geometry.plot.top, true)
  assert.equal(ys[0] < geometry.plot.bottom, true)
})

// ---------------------------------------------------------------------------
// Domains
// ---------------------------------------------------------------------------

test('the value domain comes from the data, not from zero', () => {
  const points = run([1, 2, 3], (step) => ({ loss: 2 + step }))
  const geometry = chartGeometry(chart(), points, [])
  assert.equal(geometry.left.min, 3)
  assert.equal(geometry.left.max, 5)
})

test('a right-axis series does not widen the left domain', () => {
  const points = run([1, 2], () => ({ loss: 1.2, acc: 0.9 }))
  const geometry = chartGeometry(
    chart({ series: [{ key: 'loss' }, { key: 'acc', axis: 'right' }] }),
    points,
    ['#f00', '#0f0'],
  )
  // Both domains are built from their own columns only. If the right-hand series leaked into the
  // left domain, `left` would span both values instead of centring on 1.2.
  assert.equal(geometry.left.min < 1.2 && geometry.left.max > 1.2, true)
  assert.equal(geometry.left.max - geometry.left.min < 1, true)
  assert.equal(geometry.right.min < 0.9 && geometry.right.max > 0.9, true)
})

test('a series whose column is never present is dropped rather than drawn empty', () => {
  const points = run([1, 2], () => ({ loss: 1 }))
  const geometry = chartGeometry(
    chart({ series: [{ key: 'loss' }, { key: 'missing' }] }),
    points,
    ['#f00'],
  )
  // Spread into a local array: the geometry is built inside the vm sandbox, so its arrays have a
  // different prototype and `deepEqual` would fail on identity rather than on content.
  assert.deepEqual([...geometry.paths.map((path) => path.key)], ['loss'])
})

test('when every series is absent there is nothing to draw', () => {
  const points = run([1, 2], () => ({ other: 1 }))
  assert.equal(chartGeometry(chart(), points, []), undefined)
})

// ---------------------------------------------------------------------------
// Gaps
// ---------------------------------------------------------------------------

test('a null breaks the line instead of interpolating across it', () => {
  const points = [
    { x: 1, values: { loss: 3 } },
    { x: 2, values: { loss: null } },
    { x: 3, values: { loss: 1 } },
  ]
  const geometry = chartGeometry(chart(), points, [])
  const path = geometry.paths[0].d
  // Two moves, one command each — no `L` bridging the missing measurement.
  assert.equal((path.match(/M/g) ?? []).length, 2)
  assert.equal(path.includes('L'), false)
})

test('a missing key breaks the line the same way a null does', () => {
  const points = [{ x: 1, values: { loss: 3 } }, { x: 2, values: {} }, { x: 3, values: { loss: 1 } }]
  const geometry = chartGeometry(chart(), points, [])
  assert.equal(geometry.paths[0].d.includes('L'), false)
})

test('a run with no gap draws one continuous path', () => {
  const geometry = chartGeometry(chart(), run([1, 2, 3], (step) => ({ loss: step })), [])
  const path = geometry.paths[0].d
  assert.equal((path.match(/M/g) ?? []).length, 1)
  assert.equal((path.match(/L/g) ?? []).length, 2)
})

// ---------------------------------------------------------------------------
// Log scale
// ---------------------------------------------------------------------------

test('a log axis drops non-positive values rather than clamping them', () => {
  const points = [
    { x: 1, values: { loss: 0 } },
    { x: 2, values: { loss: 1 } },
    { x: 3, values: { loss: 10 } },
  ]
  const geometry = chartGeometry(chart({ logScale: true }), points, [])
  assert.equal(geometry.logScale, true)
  assert.equal(geometry.left.min, 1)
  assert.equal(geometry.left.max, 10)
  // The zero is skipped, so the path starts at the first real value.
  assert.equal((geometry.paths[0].d.match(/M/g) ?? []).length, 1)
})

test('a negative value never reaches a log axis', () => {
  const points = run([1, 2], () => ({ loss: -5 }))
  assert.equal(chartGeometry(chart({ logScale: true }), points, []), undefined)
})

test('a log axis spaces by ratio, not by difference', () => {
  const points = [
    { x: 1, values: { loss: 1 } },
    { x: 2, values: { loss: 10 } },
    { x: 3, values: { loss: 100 } },
  ]
  const geometry = chartGeometry(chart({ logScale: true }), points, [])
  const ys = [...geometry.paths[0].d.matchAll(/[ML]([\d.]+) ([\d.]+)/g)].map((match) => Number(match[2]))
  // 1 and 100 are the ends; 10 is half way — which is the visible property of a log axis, and the
  // one that a linear mapping would get wrong (it would put 10 at 9% of the way down).
  assert.equal(Math.abs(ys[1] - (ys[0] + ys[2]) / 2) < 0.5, true)
})

test('logScale is a display choice: the numbers in the path come from the data', () => {
  // Three points, not two: with only the two ends of the domain, a linear and a log mapping put
  // them in exactly the same places, and the test would pass without testing anything.
  const points = run([1, 2, 4], (step) => ({ loss: step }))
  const linear = chartGeometry(chart(), points, [])
  const logged = chartGeometry(chart({ logScale: true }), points, [])
  assert.notEqual(linear.paths[0].d, logged.paths[0].d)
  // And the values themselves are untouched: a log axis moves where a number sits, never what it
  // is. Both domains still span the data the writer sent.
  assert.equal(linear.left.min, 1)
  assert.equal(linear.left.max, 4)
  assert.equal(logged.left.min, 1)
  assert.equal(logged.left.max, 4)
  // The middle point is half way down a log axis (1 → 10 → 100 spacing) and a third of the way
  // down a linear one.
  const yOf = (geometry) => [...geometry.paths[0].d.matchAll(/[ML][\d.]+ ([\d.]+)/g)].map((m) => Number(m[1]))[1]
  assert.equal(Math.abs(yOf(logged) - (yOf(linear))) > 10, true)
})

// ---------------------------------------------------------------------------
// Colours
// ---------------------------------------------------------------------------

test('a block colour wins, and the palette fills in the rest', () => {
  const points = run([1, 2], () => ({ loss: 1, acc: 2 }))
  const geometry = chartGeometry(
    chart({ series: [{ key: 'loss', color: '#123456' }, { key: 'acc' }] }),
    points,
    ['#aaa', '#bbb'],
  )
  assert.equal(geometry.paths[0].color, '#123456')
  assert.equal(geometry.paths[1].color, '#bbb')
})

test('an empty palette does not produce the string "undefined"', () => {
  const points = run([1, 2], () => ({ loss: 1 }))
  const geometry = chartGeometry(chart(), points, [])
  // A stroke of `undefined` is not a stroke: the line would be invisible with no error anywhere.
  assert.equal(geometry.paths[0].color, undefined)
})

// ---------------------------------------------------------------------------
// Readouts
// ---------------------------------------------------------------------------

test('the latest value skips gaps and finds the most recent real measurement', () => {
  const points = [
    { x: 1, values: { acc: 0.5 } },
    { x: 2, values: { acc: 0.7 } },
    { x: 3, values: { acc: null } },
  ]
  assert.equal(latestValue(points, 'acc'), 0.7)
  assert.equal(latestValue([], 'acc'), undefined)
  assert.equal(latestValue([{ x: 1, values: {} }], 'acc'), undefined)
})

test('percent is a unit, not a transform of what was stored', () => {
  assert.equal(formatMetric(0.612, { format: 'percent' }), '61.2%')
  // Without the flag the same number prints as itself — the store is never rescaled.
  assert.equal(formatMetric(0.612, {}), '0.612')
})

test('a metric stays short enough for the readout', () => {
  assert.equal(formatMetric(2.34567, {}), '2.35')
  assert.equal(formatMetric(1234567, {}), '1.23M')
})

test('a value just above one keeps three significant figures', () => {
  // `round2` would turn 1.2345 into 1.23; that is fine, but 1.0009 must not become "1".
  assert.equal(formatMetric(1.2345, {}), '1.23')
  assert.equal(formatMetric(1.0009, {}), '1')
})

// ---------------------------------------------------------------------------
// Axis labels
// ---------------------------------------------------------------------------

test('axis numbers carry a unit suffix rather than a wall of digits', () => {
  assert.equal(formatAxisNumber(0), '0')
  assert.equal(formatAxisNumber(1234), '1.23k')
  assert.equal(formatAxisNumber(1234567), '1.23M')
  assert.equal(formatAxisNumber(0.0012), '1.2e-3')
  assert.equal(formatAxisNumber(2.345), '2.35')
  assert.equal(formatAxisNumber(Number.NaN), undefined)
})

test('a tick reads the domain at its own fraction', () => {
  const domain = { min: 0, max: 10 }
  assert.equal(tickValue(domain, 0, false), '0')
  assert.equal(tickValue(domain, 0.5, false), '5')
  assert.equal(tickValue(domain, 1, false), '10')
  assert.equal(tickValue(undefined, 0.5, false), undefined)
})

test('a log tick is the geometric interpolation of its ends', () => {
  const domain = { min: 1, max: 100 }
  assert.equal(tickValue(domain, 0, true), '1')
  assert.equal(tickValue(domain, 0.5, true), '10')
  assert.equal(tickValue(domain, 1, true), '100')
})
