// Hybrid logical clock (docs/SYNC_PLAN.md section 3; Forge #299). Pure module.
//
// Every local change is stamped with an HLC: wall time in ms + a counter + the device id. It never
// goes backwards on a device and never falls behind the newest stamp the device has seen from the
// server, so "the later edit wins" stays sane even when a phone's clock is a few minutes off.
// Text form `<ms, 13 digits>.<counter, 4 base-36 digits>.<device>` sorts in time order as plain text
// for stamps of the same device id length; use compareHlc() to be safe.

export interface Hlc {
  ms: number
  counter: number
  node: string
}

const COUNTER_MAX = 36 ** 4 - 1

export function formatHlc(h: Hlc): string {
  return `${String(Math.max(0, Math.floor(h.ms))).padStart(13, '0')}.${h.counter.toString(36).padStart(4, '0')}.${h.node}`
}

export function parseHlc(s: string): Hlc | null {
  const m = /^(\d{13})\.([0-9a-z]{4})\.(.+)$/.exec(s ?? '')
  return m ? { ms: Number(m[1]), counter: parseInt(m[2], 36), node: m[3] } : null
}

/** Negative when a is earlier, positive when later, 0 when equal (ms, then counter, then device id). */
export function compareHlc(a: Hlc | string, b: Hlc | string): number {
  const x = typeof a === 'string' ? parseHlc(a) : a
  const y = typeof b === 'string' ? parseHlc(b) : b
  if (!x || !y) return x ? 1 : y ? -1 : 0
  return x.ms - y.ms || x.counter - y.counter || (x.node < y.node ? -1 : x.node > y.node ? 1 : 0)
}

/** The stamp for a local event at wall time `now`, after `last` (null = none yet). */
export function hlcTick(last: Hlc | null, now: number, node: string): Hlc {
  if (!last || now > last.ms) return { ms: now, counter: 0, node }
  if (last.counter < COUNTER_MAX) return { ms: last.ms, counter: last.counter + 1, node }
  return { ms: last.ms + 1, counter: 0, node }
}

/** After seeing `remote` (e.g. from a pull): the clock moves to at least that stamp. */
export function hlcReceive(last: Hlc | null, remote: Hlc, now: number, node: string): Hlc {
  const base = last && compareHlc(last, remote) > 0 ? last : remote
  if (now > base.ms) return { ms: now, counter: 0, node }
  return hlcTick({ ...base, node }, base.ms, node)
}

/** A clock for one device (in memory; the sync engine persists `last` in sync_state). */
export class HlcClock {
  private last: Hlc | null
  readonly node: string
  private readonly wall: () => number

  constructor(node: string, last: string | null = null, wall: () => number = Date.now) {
    this.node = node
    this.last = last ? parseHlc(last) : null
    this.wall = wall
  }

  now(): string {
    this.last = hlcTick(this.last, this.wall(), this.node)
    return formatHlc(this.last)
  }

  observe(remote: string): void {
    const r = parseHlc(remote)
    if (r) this.last = hlcReceive(this.last, r, this.wall(), this.node)
  }

  peek(): string | null {
    return this.last ? formatHlc(this.last) : null
  }
}
