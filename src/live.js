/**
 * Live data sources: the store behind a `live-chart` block.
 *
 * **Why this exists outside the fold.** A board is the fold of its own `board_apply` calls, which
 * buys replay, resume and fork for free — and costs one property that a training metric cannot
 * live with: every block has to be traceable to a call, and the projection state is checkpointed.
 * A value that changes every training step would mean either a call per step or a checkpoint per
 * step. Neither is affordable, and neither is what the fold is for.
 *
 * So live values live here instead, addressed by name, in memory, outside the document. The block
 * carries only **how to draw** — series keys, axes, a source name — and this store carries the
 * numbers. That split is the one idea worth taking from A2UI: the agent describes structure, the
 * data arrives on its own channel.
 *
 * **The store never transforms a value.** Moving averages, log transforms and smoothing all belong
 * on the data side, where the person writing the training loop already knows what they want. A
 * board that smoothed would be a board that lied about what it was given, and every consumer would
 * have to know the exact smoothing parameters to read the picture.
 *
 * @module dsh-superboard/live
 */

/** Points kept per source. A long run would otherwise grow without bound in the host process. */
export const DEFAULT_CAPACITY = 2000

/**
 * The longest accepted field name.
 *
 * Keys become JSON properties and column names in the chart, so they are restricted to a shape
 * that is safe in both. This is a wire contract, not a style rule: a key with a space in it would
 * survive the round trip and then be unreadable in a legend.
 */
const KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/

/** A source name has to survive being a URL path segment. */
const SOURCE_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/

/**
 * How many sources may exist at once.
 *
 * Global sources are shared by every session, so this is the only bound keeping a stray script
 * from filling memory: each source can hold `capacity` points on its own.
 */
export const MAX_SOURCES = 64

/** @returns whether `name` may be used as a source name. */
export function isSourceName(name) {
  return typeof name === 'string' && SOURCE_PATTERN.test(name)
}

/** @returns whether `key` may be used as a data field name. */
export function isFieldKey(key) {
  return typeof key === 'string' && KEY_PATTERN.test(key)
}

/**
 * Coerce one incoming row into `{x, values}`.
 *
 * Rows are flat objects: one key is the x axis (`step` by default, but the block decides and the
 * store does not care), every other numeric key becomes a series value. A non-numeric value is
 * dropped rather than turned into `null`: a chart that silently plots a gap is harder to read
 * than one that plots the points it actually received.
 *
 * @param row - the caller's object.
 * @param xKey - which key carries the x value.
 * @returns `{x, values}` or `undefined` when the row has no usable x.
 */
export function normaliseRow(row, xKey = 'step') {
  if (row === null || typeof row !== 'object' || Array.isArray(row)) return undefined
  const rawX = row[xKey]
  const x = typeof rawX === 'number' ? rawX : Number(rawX)
  if (typeof rawX === 'boolean' || !Number.isFinite(x)) return undefined
  const values = {}
  let any = false
  for (const [key, raw] of Object.entries(row)) {
    if (key === xKey) continue
    if (!isFieldKey(key)) continue
    // `null` is the one explicit "no measurement here" a training loop can emit, so it is kept as
    // an absence rather than dropped — the difference between a gap and a missing column matters
    // when two series share an x.
    if (raw === null) {
      values[key] = null
      any = true
      continue
    }
    if (typeof raw === 'boolean') continue
    const value = typeof raw === 'number' ? raw : Number(raw)
    if (!Number.isFinite(value)) continue
    values[key] = value
    any = true
  }
  if (!any) return undefined
  return { x, values }
}

/**
 * One named data source: an appendable ring of points plus its SSE listeners.
 *
 * Ring, not array: `shift()` on a long run is O(n) per point and a training loop can emit faster
 * than that comfortably drains. The buffer is fixed at `capacity` and overwrites in place, with
 * `start` marking the oldest live slot.
 */
export class LiveSource {
  /**
   * @param name - the source name.
   * @param capacity - how many points to keep.
   */
  constructor(name, capacity = DEFAULT_CAPACITY) {
    this.name = name
    this.capacity = capacity
    /** @type {Array<{x: number, values: Record<string, number|null>}>} */
    this.points = []
    /** Index of the oldest live point in `points`. */
    this.start = 0
    /** Monotonic counter, so a client can tell "nothing new" from "everything replaced". */
    this.revision = 0
    /** Set when the source was written whole, so a listener can drop what it has. */
    this.replaced = false
    this.updatedAt = 0
    /** @type {Set<(event: object) => void>} */
    this.listeners = new Set()
  }

  /** The points in order, oldest first. Allocates, so callers that can stream should not. */
  snapshot() {
    if (this.start === 0) return this.points
    return this.points.slice(this.start).concat(this.points.slice(0, this.start))
  }

  /** Push one point in place, overwriting the oldest slot once full. */
  push(point) {
    this.revision += 1
    this.updatedAt = Date.now()
    if (this.points.length < this.capacity) {
      this.points.push(point)
      return
    }
    this.points[this.start] = point
    this.start = (this.start + 1) % this.capacity
  }

  /** Replace every point. */
  replace(points) {
    this.revision += 1
    this.replaced = true
    this.updatedAt = Date.now()
    // Only the tail is kept: the chart shows a window anyway, and a PUT with a million rows is a
    // client bug that should cost bounded memory rather than a crash.
    const keep = points.length > this.capacity ? points.slice(points.length - this.capacity) : points
    this.points = keep
    this.start = 0
  }

  /**
   * Announce appended points to the listeners.
   *
   * Called **once per request**, not once per point: a batch of two thousand rows would otherwise
   * serialise two thousand events, and the browser redraws per event.
   *
   * @param points - the points added in this request.
   */
  broadcast(points) {
    if (this.listeners.size === 0) return
    const event = this.replaced
      ? { kind: 'replace', revision: this.revision, points: this.snapshot() }
      : { kind: 'append', revision: this.revision, points }
    this.replaced = false
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch {
        // A dead listener is a closed tab. Dropping it is the whole handling: the alternative is
        // one broken client stopping every other client's feed.
        this.listeners.delete(listener)
      }
    }
  }

  /** @returns an unsubscribe function. */
  subscribe(listener) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
}

/**
 * The process-wide set of live sources.
 *
 * **Global, not per session, by request.** A training loop runs once; the person watching it may
 * have the board open in three sessions. Keying by session would make the loop post three times
 * and know which sessions exist, which is exactly the coupling this is meant to avoid.
 */
export class LiveSources {
  /** @param capacity - points per source. */
  constructor(capacity = DEFAULT_CAPACITY) {
    this.capacity = capacity
    /** @type {Map<string, LiveSource>} */
    this.byName = new Map()
  }

  /**
   * Get or create a source.
   *
   * @param name - validated source name.
   * @returns the source, or `undefined` when the name is unusable or the table is full.
   */
  get(name) {
    if (!isSourceName(name)) return undefined
    const existing = this.byName.get(name)
    if (existing !== undefined) return existing
    if (this.byName.size >= MAX_SOURCES) return undefined
    const created = new LiveSource(name, this.capacity)
    this.byName.set(name, created)
    return created
  }

  /** Peek without creating. */
  peek(name) {
    return isSourceName(name) ? this.byName.get(name) : undefined
  }

  /** Every source name, for the tool text that tells the Agent what already exists. */
  names() {
    return [...this.byName.keys()].sort()
  }
}

/**
 * Parse a write body into rows.
 *
 * Two shapes are accepted, and the difference is the whole write semantics:
 *
 *   - a bare array, or `{rows: [...]}`, is a **whole series** — everything the caller has
 *   - a bare object is **one point**
 *
 * `{rows: []}` is legal and means "this source is now empty". Treating an empty array as a no-op
 * would make clearing a chart impossible.
 *
 * @param body - the parsed JSON body.
 * @returns `{rows, whole}` or `undefined` when the shape is not one of the two.
 */
export function readWriteBody(body) {
  if (Array.isArray(body)) return { rows: body, whole: true }
  if (body === null || typeof body !== 'object') return undefined
  if (Array.isArray(body.rows)) return { rows: body.rows, whole: true }
  return { rows: [body], whole: false }
}
