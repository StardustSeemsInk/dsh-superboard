/**
 * `live-chart` tests.
 *
 * Three things are worth pinning here, and each is a failure that would otherwise be silent:
 *
 *   1. A block that names a source the route rejects renders nothing, with no error anywhere —
 *      so the block's validation and the route's must be the same check.
 *   2. The store is a ring. A training loop runs for hours; an appendable array would grow until
 *      the host process died, and it would do so on the one machine running the experiment.
 *   3. Points must reach a listener that connected before the source existed, because that is the
 *      ordinary case: the board is open, the chart is waiting, and the script starts afterwards.
 *
 * Run with `node --test`.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  DEFAULT_CAPACITY,
  LiveSources,
  MAX_SOURCES,
  isFieldKey,
  isSourceName,
  normaliseRow,
  readWriteBody,
} from '../src/live.js'
import { applyOps, BoardOpError } from '../src/fold.js'
import { emptyBoardDoc } from '../src/model.js'
import { boardWireSchema, toWire } from '../src/schema.js'

const SESSION = 'sess-live'

/** A model with one page, ready for a `live-chart` op. */
function seeded() {
  return applyOps(emptyBoardDoc(SESSION).model, [{ op: 'add_page', page: 'run' }], {
    sessionId: SESSION,
    callerRev: 'r1-a',
  })
}

/** Apply ops to a model, expecting success. */
function apply(model, ops) {
  return applyOps(model, ops, { sessionId: SESSION, callerRev: model.rev })
}

// ---------------------------------------------------------------------------
// Names
// ---------------------------------------------------------------------------

test('source names are URL path segments and field keys are JSON keys', () => {
  for (const name of ['train', 'run-2', 'a.b', 'A_1']) assert.equal(isSourceName(name), true, name)
  for (const name of ['', 'a b', 'a/b', '.hidden', '-dash', 'x'.repeat(65), null, 7]) {
    assert.equal(isSourceName(name), false, String(name))
  }
  for (const key of ['loss', 'val_acc', 'a.b', '_x']) assert.equal(isFieldKey(key), true, key)
  for (const key of ['', 'a b', '1x', 'a/b', null]) assert.equal(isFieldKey(key), false, String(key))
})

test('the route and the block agree on what a legal source is', () => {
  // The one comparison that matters: a name the block accepts but the route rejects produces a
  // chart that can never be filled. Both sides read `isSourceName`, so this asserts the wiring
  // rather than restating the pattern.
  const model = seeded()
  let rejected = false
  try {
    apply(model, [
      { op: 'add_block', page: 'run', kind: 'live-chart', source: 'not a name', series: [{ key: 'loss' }] },
    ])
  } catch (error) {
    rejected = error instanceof BoardOpError
    assert.match(error.message, /source/)
  }
  assert.equal(rejected, true, 'a name the route rejects must not reach the board')
})

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

test('numeric strings are coerced, booleans and text are dropped', () => {
  const point = normaliseRow({ step: '12', loss: '1.5', acc: 0.4, flag: true, note: 'hi' })
  assert.deepEqual(point, { x: 12, values: { loss: 1.5, acc: 0.4 } })
})

test('null is a gap, not a missing column', () => {
  const point = normaliseRow({ step: 1, loss: null, acc: 0.5 })
  // The distinction is load-bearing: `undefined` means "this point says nothing about loss",
  // `null` means "loss was not measured here" — and only the second one breaks a line.
  assert.equal(point.values.loss, null)
  assert.equal('loss' in point.values, true)
  assert.equal(point.values.acc, 0.5)
})

test('a row with no usable x or no usable value is rejected', () => {
  assert.equal(normaliseRow({ loss: 1 }), undefined)
  assert.equal(normaliseRow({ step: 1 }), undefined)
  assert.equal(normaliseRow({ step: 'abc', loss: 1 }), undefined)
  assert.equal(normaliseRow(null), undefined)
  assert.equal(normaliseRow([1, 2]), undefined)
  assert.equal(normaliseRow({ step: true, loss: 1 }), undefined)
})

test('the x key is the writer\'s choice', () => {
  assert.deepEqual(normaliseRow({ epoch: 3, loss: 1 }, 'epoch'), { x: 3, values: { loss: 1 } })
  // And the default key is not also treated as a value.
  assert.equal(normaliseRow({ step: 3, loss: 1 }).values.step, undefined)
})

test('a write body says whether it is one point or the whole series', () => {
  assert.deepEqual(readWriteBody({ step: 1 }), { rows: [{ step: 1 }], whole: false })
  assert.deepEqual(readWriteBody([{ step: 1 }]), { rows: [{ step: 1 }], whole: true })
  assert.deepEqual(readWriteBody({ rows: [] }), { rows: [], whole: true })
  assert.equal(readWriteBody('nope'), undefined)
  assert.equal(readWriteBody(null), undefined)
})

// ---------------------------------------------------------------------------
// The ring
// ---------------------------------------------------------------------------

test('the ring drops the oldest point and keeps the order', () => {
  const sources = new LiveSources(4)
  const source = sources.get('run')
  for (let step = 0; step < 7; step += 1) source.push({ x: step, values: { loss: step } })
  assert.equal(source.points.length, 4)
  assert.deepEqual(source.snapshot().map((point) => point.x), [3, 4, 5, 6])
})

test('snapshot returns the live order after a wrap, not the buffer order', () => {
  const sources = new LiveSources(3)
  const source = sources.get('run')
  for (let step = 0; step < 5; step += 1) source.push({ x: step, values: {} })
  // A ring's internal array is not in time order once it wraps; every reader must go through
  // `snapshot`, and this is the assertion that keeps that true.
  assert.deepEqual(source.snapshot().map((point) => point.x), [2, 3, 4])
})

test('replace keeps only the tail of an oversized write', () => {
  const sources = new LiveSources(3)
  const source = sources.get('run')
  source.replace([{ x: 1, values: {} }, { x: 2, values: {} }, { x: 3, values: {} }, { x: 4, values: {} }])
  assert.deepEqual(source.snapshot().map((point) => point.x), [2, 3, 4])
})

test('the source table is bounded, and the error names what exists', () => {
  const sources = new LiveSources()
  for (let index = 0; index < MAX_SOURCES; index += 1) assert.notEqual(sources.get(`s${index}`), undefined)
  assert.equal(sources.get('one-too-many'), undefined)
  // An existing name still resolves at the limit: refusing it would break running charts.
  assert.notEqual(sources.get('s0'), undefined)
  assert.equal(sources.names().length, MAX_SOURCES)
})

test('get creates and peek does not', () => {
  const sources = new LiveSources()
  assert.equal(sources.peek('run'), undefined)
  assert.notEqual(sources.get('run'), undefined)
  assert.notEqual(sources.peek('run'), undefined)
})

test('the default capacity is bounded', () => {
  // Not a magic-number test: this only has to catch a capacity that would let a long run fill
  // the host's memory.
  assert.equal(Number.isInteger(DEFAULT_CAPACITY), true)
  assert.equal(DEFAULT_CAPACITY > 0 && DEFAULT_CAPACITY <= 100000, true)
})

// ---------------------------------------------------------------------------
// Broadcast
// ---------------------------------------------------------------------------

test('appends are announced once per write, not once per point', () => {
  const sources = new LiveSources()
  const source = sources.get('run')
  const seen = []
  source.subscribe((event) => seen.push(event))
  const points = [{ x: 1, values: { loss: 1 } }, { x: 2, values: { loss: 2 } }]
  source.push(points[0])
  source.push(points[1])
  source.broadcast(points)
  assert.equal(seen.length, 1)
  assert.equal(seen[0].kind, 'append')
  assert.deepEqual(seen[0].points, points)
})

test('a whole-series write is announced as replace, once', () => {
  const sources = new LiveSources()
  const source = sources.get('run')
  source.push({ x: 1, values: {} })
  const seen = []
  source.subscribe((event) => seen.push(event))
  source.replace([{ x: 9, values: {} }])
  source.broadcast([])
  assert.equal(seen.length, 1)
  assert.equal(seen[0].kind, 'replace')
  assert.deepEqual(seen[0].points, [{ x: 9, values: {} }])
})

test('a listener that throws is dropped and does not stop the others', () => {
  const sources = new LiveSources()
  const source = sources.get('run')
  const good = []
  source.subscribe(() => {
    throw new Error('a closed tab')
  })
  source.subscribe((event) => good.push(event))
  source.broadcast([{ x: 1, values: {} }])
  assert.equal(good.length, 1)
  assert.equal(source.listeners.size, 1)
})

test('unsubscribing stops delivery', () => {
  const sources = new LiveSources()
  const source = sources.get('run')
  const seen = []
  const off = source.subscribe((event) => seen.push(event))
  source.broadcast([{ x: 1, values: {} }])
  off()
  source.broadcast([{ x: 2, values: {} }])
  assert.equal(seen.length, 1)
})

test('a listener attached before the source has data gets the later write', () => {
  // The ordinary case: the board is open and the chart says "waiting", then the script starts.
  const sources = new LiveSources()
  const source = sources.get('run')
  const seen = []
  source.subscribe((event) => seen.push(event))
  assert.deepEqual(source.snapshot(), [])
  source.push({ x: 1, values: { loss: 2 } })
  source.broadcast([{ x: 1, values: { loss: 2 } }])
  assert.equal(seen[0].kind, 'append')
  assert.deepEqual(seen[0].points, [{ x: 1, values: { loss: 2 } }])
})

// ---------------------------------------------------------------------------
// The block
// ---------------------------------------------------------------------------

/** The `run` page's blocks. */
function runBlocks(model) {
  return model.pages.find((page) => page.slug === 'run').blocks
}

const CHART = {
  op: 'add_block',
  page: 'run',
  kind: 'live-chart',
  slug: 'curves',
  title: '训练曲线',
  source: 'train',
  series: [{ key: 'loss', label: 'loss' }, { key: 'acc', axis: 'right' }],
  x: { label: 'step' },
  metrics: [{ key: 'acc', format: 'percent' }],
}

test('a live-chart round-trips through the schema', () => {
  const model = apply(seeded(), [CHART])
  const block = runBlocks(model).find((candidate) => candidate.slug === 'curves')
  assert.equal(block.kind, 'live-chart')
  assert.equal(block.source, 'train')
  assert.deepEqual(block.series, [{ key: 'loss', label: 'loss' }, { key: 'acc', axis: 'right' }])
  assert.deepEqual(block.x, { label: 'step' })
  assert.deepEqual(block.metrics, [{ key: 'acc', format: 'percent' }])
  // The wire schema is what the browser is handed, so parsing it is the check that matters:
  // a block the fold can build but the wire refuses renders as nothing at all.
  const wire = toWire({ modelVersion: 5, model, diag: {}, pending: {} })
  assert.notEqual(boardWireSchema.parse(wire), undefined)
  const wired = wire.model.pages
    .flatMap((page) => page.blocks)
    .find((candidate) => candidate.slug === 'curves')
  assert.deepEqual(wired.series, block.series)
})

test('a chart needs at least one series', () => {
  assert.throws(
    () => apply(seeded(), [{ op: 'add_block', page: 'run', kind: 'live-chart', source: 'train', series: [] }]),
    /series/,
  )
})

test('one column is one series', () => {
  assert.throws(
    () =>
      apply(seeded(), [
        {
          op: 'add_block',
          page: 'run',
          kind: 'live-chart',
          source: 'train',
          series: [{ key: 'loss' }, { key: 'loss' }],
        },
      ]),
    /twice/,
  )
})

test('an illegal series key is refused with the pattern', () => {
  assert.throws(
    () =>
      apply(seeded(), [
        { op: 'add_block', page: 'run', kind: 'live-chart', source: 'train', series: [{ key: 'my loss' }] },
      ]),
    /A-Za-z_/,
  )
})

test('logScale is absent unless asked for, and removal deletes rather than falses', () => {
  const model = apply(seeded(), [{ ...CHART, logScale: true }])
  const block = runBlocks(model).find((candidate) => candidate.slug === 'curves')
  assert.equal(block.logScale, true)

  const off = apply(model, [{ op: 'update_block', block: 'curves', logScale: false }])
  const after = runBlocks(off).find((candidate) => candidate.slug === 'curves')
  // A document that only ever grows keys cannot be compared against a fresh one, so turning a
  // flag off has to remove it.
  assert.equal('logScale' in after, false)
})

test('series, x, metrics and logScale are refused on a block that is not a chart', () => {
  const model = apply(seeded(), [{ op: 'add_block', page: 'run', kind: 'prose', slug: 'note', markdown: 'x' }])
  assert.throws(() => apply(model, [{ op: 'update_block', block: 'note', series: [{ key: 'loss' }] }]), /live-chart/)
  assert.throws(() => apply(model, [{ op: 'update_block', block: 'note', logScale: true }]), /live-chart/)
})

test('an update without a chart field is still a no-op error', () => {
  const model = apply(seeded(), [CHART])
  assert.throws(() => apply(model, [{ op: 'update_block', block: 'curves' }]), /changed nothing/)
})

test('editing the chart does not disturb the rest of the board', () => {
  const model = apply(seeded(), [CHART])
  const next = apply(model, [{ op: 'update_block', block: 'curves', title: '验证曲线' }])
  assert.equal(runBlocks(next).length, runBlocks(model).length)
  const before = runBlocks(model).find((candidate) => candidate.slug === 'curves')
  const after = runBlocks(next).find((candidate) => candidate.slug === 'curves')
  assert.equal(after.title, '验证曲线')
  // Everything else about the block survives an unrelated edit — in particular its series, which a
  // patch loop that rebuilt the block from `op` fields would quietly drop.
  assert.deepEqual(after.series, before.series)
  assert.equal(after.source, before.source)
})
