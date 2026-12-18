'use strict'
// Survival mode: what's in the supply chests, and what to take on each trip.

const { stackSize } = require('./materials')
const { key } = require('./world')

class ChestIndex {
  constructor () {
    this.candidates = [] // Original selection, including chests we could not open yet.
    this.chests = new Map() // "x,y,z" -> { pos, items: Map(item -> count), seen }
    this.reserved = new Map() // bot -> [{ pos, item, count }]: stacks a bot is on its way to take
  }

  /** Stacks set aside for a bot's trip; other bots plan around them. */
  reserve (owner, take) { this.reserved.set(owner, take.map(t => ({ ...t }))) }
  release (owner) { this.reserved.delete(owner) }
  reservedBy (pos, item, except) {
    let n = 0
    for (const [owner, list] of this.reserved) {
      if (owner === except) continue
      for (const t of list) if (t.item === item && t.pos[0] === pos[0] && t.pos[1] === pos[1] && t.pos[2] === pos[2]) n += t.count
    }
    return n
  }

  update (pos, items) { this.chests.set(key(...pos), { pos: pos.slice(), items: new Map(items), seen: Date.now() }) }
  remove (pos) { this.chests.delete(key(...pos)) }
  positions () { return [...this.chests.values()].map(c => c.pos) }

  totals () {
    const t = new Map()
    for (const c of this.chests.values()) for (const [i, n] of c.items) t.set(i, (t.get(i) || 0) + n)
    return t
  }

  /**
   * Which chests to take `need` (Map item -> count) from, nearest first.
   * Returns { take: [{ pos, item, count }], missing: Map(item -> count short) }
   */
  planWithdraw (need, from = [0, 0, 0], owner = null) {
    const d = p => Math.abs(p[0] - from[0]) + Math.abs(p[1] - from[1]) + Math.abs(p[2] - from[2])
    const chests = [...this.chests.values()].sort((a, b) => d(a.pos) - d(b.pos))
    const take = []; const missing = new Map()
    for (const [item, n] of need) {
      let left = n
      for (const c of chests) {
        if (left <= 0) break
        const have = (c.items.get(item) || 0) - (this.reserved.size ? this.reservedBy(c.pos, item, owner) : 0)
        if (have <= 0) continue
        const t = Math.min(have, left)
        take.push({ pos: c.pos, item, count: t })
        left -= t
      }
      if (left > 0) missing.set(item, left)
    }
    // group by chest so each is opened once
    take.sort((a, b) => d(a.pos) - d(b.pos))
    return { take, missing }
  }

  taken (pos, item, count) {
    const c = this.chests.get(key(...pos))
    if (!c) return
    const left = (c.items.get(item) || 0) - count
    if (left > 0) c.items.set(item, left); else c.items.delete(item)
  }
}

/**
 * Items the next stretch of the plan uses, starting at step i.
 * A stretch ends after a tower comes down (so the bot never climbs without
 * everything it needs) or when the inventory would be full.
 * Returns { need: Map(item -> count), scaffold: peak scaffold blocks needed, end }
 */
function needsAhead (steps, i, { freeSlots = 27, scaffold = 'dirt', registry = null, have = new Map() } = {}) {
  const need = new Map()
  let towerNow = 0; let towerPeak = 0; let inTower = false
  const slotsUsed = () => {
    let s = 0
    for (const [item, n] of need) s += Math.ceil(n / stackSize(item, registry))
    return s + Math.ceil(towerPeak / stackSize(scaffold, registry))
  }
  let j = i
  for (; j < steps.length; j++) {
    const st = steps[j]
    if (st.type === 'pillar') { inTower = true; towerNow += st.to - st.from; towerPeak = Math.max(towerPeak, towerNow) } else if (st.type === 'unpillar') {
      towerNow = 0; inTower = false
      if (j > i) { j++; break }
    } else if (st.type === 'place') {
      const n = st.double ? 2 : (st.secondHalf ? 0 : 1)
      if (n) {
        need.set(st.item, (need.get(st.item) || 0) + n)
        if (!inTower && slotsUsed() > freeSlots) { need.set(st.item, need.get(st.item) - n); if (!need.get(st.item)) need.delete(st.item); break }
      }
    }
  }
  // minus what the bot already carries
  const out = new Map()
  for (const [item, n] of need) { const left = n - (have.get(item) || 0); if (left > 0) out.set(item, left) }
  return { need: out, all: need, scaffold: towerPeak, end: j }
}

module.exports = { ChestIndex, needsAhead }
