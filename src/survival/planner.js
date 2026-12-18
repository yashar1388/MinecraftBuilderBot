'use strict'
// Survival mode planner: decides where the bot stands, where it walks, when it
// builds a temporary pillar ("tower") to reach high blocks, and when it takes
// that pillar down again. See docs/survival-mode.md, section 3.
//
// It is a pure simulation over a PlanWorld, so it is tested without a server
// and re-run from the real world whenever something goes differently.

const { PlanWorld, key, unkey, cellOf } = require('./world')
const { placementRule, DIRS } = require('./orient')
const { itemFor, baseOf, AIR } = require('./materials')

const EYE = 1.62
const STAGE_NORMAL = 1; const STAGE_GRAVITY = 2; const STAGE_ATTACHED = 3

function dist (ax, ay, az, bx, by, bz) { const dx = ax - bx; const dy = ay - by; const dz = az - bz; return Math.sqrt(dx * dx + dy * dy + dz * dz) }

/**
 * Plans a list of steps for the bot. Options:
 *   reach        max distance from the eyes to the clicked face (default 4)
 *   sectionSize  footprint squares worked one at a time (default 6)
 *   scaffold     scaffold block name (default 'dirt')
 *   unavailable  Set of item names not to use (missing from the chests)
 *   maxTower     tallest pillar allowed (default 64)
 *
 * Returns { steps, stats, remaining: Map(key -> {block, reason}) }.
 * Steps: { type: 'walk', path: [[x,y,z]...] }
 *        { type: 'place', pos, block, item, refDir, stand, double }
 *        { type: 'dig', pos, block, stand }
 *        { type: 'pillar', column: [x, z], from, to }    (feet height from -> to)
 *        { type: 'unpillar', column: [x, z], from, to }  (feet height from -> to)
 *        { type: 'section', index, of, bounds }
 */
function planSurvival ({ world, targets, start, opts = {} }) {
  const P = new Planner(world, targets, start, opts)
  P.run()
  return P.result()
}

class Planner {
  constructor (world, targets, start, opts) {
    this.world = world
    this.reach = opts.reach || 4
    this.sectionSize = opts.sectionSize || 6
    this.scaffold = opts.scaffold || 'dirt'
    this.unavailable = opts.unavailable || new Set()
    this.maxTower = opts.maxTower || 64
    this.maxScaffold = opts.maxScaffold ?? Infinity // scaffold blocks the bot can get hold of
    this.maxActions = opts.maxActions || 200000
    this.deadline = opts.deadline || 0 // Date.now() value: give up (throw PLAN_TIMEOUT) after it, for estimates
    this.bot = start.slice()
    this.steps = []
    this.tower = null
    this.scaffoldNow = 0
    this.stats = { placements: 0, digs: 0, towers: 0, scaffoldPlaced: 0, scaffoldPeak: 0, sections: [], walks: 0 }
    this.info = new Map() // key -> { state, rule, stage, item, x, y, z }
    this.pending = new Set()
    this.remaining = new Map()
    let lo = [Infinity, Infinity, Infinity]; let hi = [-Infinity, -Infinity, -Infinity]
    for (const [k, state] of targets) {
      const [x, y, z] = unkey(k)
      lo = [Math.min(lo[0], x), Math.min(lo[1], y), Math.min(lo[2], z)]
      hi = [Math.max(hi[0], x), Math.max(hi[1], y), Math.max(hi[2], z)]
      const it = itemFor(state)
      if (it.auto) continue
      if (it.unsupported) { this.remaining.set(k, { block: state, reason: it.unsupported }); continue }
      const rule = it.air ? null : placementRule(state)
      const stage = it.air ? 0 : rule.support ? STAGE_ATTACHED : rule.gravity ? STAGE_GRAVITY : STAGE_NORMAL
      // Doors and similar get in the bot's way once placed: they wait for the very end.
      const closer = !it.air && stage === STAGE_ATTACHED && !cellOf(state).pass
      this.info.set(k, { state, rule, stage, closer, item: it.air ? null : it.item, count: it.count || 0, air: Boolean(it.air), x, y, z, base: baseOf(state) })
      this.pending.add(k)
    }
    this.lo = lo; this.hi = hi
    // Several bots: the whole build's box (for "can I still get out?"), cells
    // pillars must not use, cells other bots stand in, doors left for the end.
    this.box = opts.box || { lo, hi }
    this.noScaffold = opts.noScaffold || null
    this.avoid = opts.avoid && opts.avoid.size ? opts.avoid : null
    this.deferClosers = Boolean(opts.deferClosers)
    this.wideRegion = Boolean(opts.wideRegion)
    this.othersFeet = opts.othersFeet || [] // other bots: never shut them in either
    this.targets = targets
    // Scaffolding already standing (from the record). If the bot is on top of a
    // column of it, that column is its current tower.
    for (const k of opts.scaffoldCells || []) { const [x, y, z] = unkey(k); this.world.scaffold.add(key(x, y, z)) }
    const [bx, by, bz] = this.bot
    if (this.world.isScaffold(bx, by - 1, bz)) {
      let base = by - 1
      while (this.world.isScaffold(bx, base - 1, bz)) base--
      this.tower = { col: [bx, bz], base, top: by }
      this.scaffoldNow = by - base
      this.stats.scaffoldPeak = this.scaffoldNow
    }
  }

  // ---------- world questions ----------

  isDone (k) {
    const t = this.info.get(k)
    const cur = this.world.get(t.x, t.y, t.z)
    if (cur === null || cur === undefined) return false
    if (t.air) return this.world.cell(t.x, t.y, t.z).pass
    if (baseOf(cur) !== t.base) return false
    if (t.rule.double && !/type=double/.test(cur)) return false
    return true
  }

  // Is there something in the way that has to be dug out first?
  inTheWay (k) {
    const t = this.info.get(k)
    const cur = this.world.get(t.x, t.y, t.z)
    if (cur === null || cur === undefined) return false
    const c = this.world.cell(t.x, t.y, t.z)
    if (t.air) return !c.pass
    if (t.rule.double && baseOf(cur) === t.base) return false // second half of a double slab goes into it
    return !c.replace
  }

  isSolidSupport (x, y, z) {
    const c = this.world.cell(x, y, z)
    return (c.stand || c.click) && !this.world.isScaffold(x, y, z)
  }

  // Reference directions that work right now for target k, or null.
  refsFor (k) {
    const t = this.info.get(k)
    if (t.rule.double && baseOf(this.world.get(t.x, t.y, t.z) || '') === t.base) return ['self']
    const dirs = t.rule.refDirs || ['down', 'north', 'south', 'east', 'west', 'up']
    const out = []
    for (const d of dirs) {
      const v = DIRS[d]
      const x = t.x + v[0]; const y = t.y + v[1]; const z = t.z + v[2]
      const c = this.world.cell(x, y, z)
      if (!c.click) continue
      if (t.stage === STAGE_ATTACHED && t.rule.support === d && this.world.isScaffold(x, y, z)) continue
      out.push(d)
    }
    if (!out.length && this.relaxed && t.rule.refDirs && !t.rule.support) {
      // last resort: any face, even if the rotation comes out different (reported)
      for (const d of ['down', 'north', 'south', 'east', 'west', 'up']) {
        const v = DIRS[d]
        if (this.world.cell(t.x + v[0], t.y + v[1], t.z + v[2]).click) out.push(d)
      }
    }
    return out.length ? out : null
  }

  // What can be done with target k now: { kind: 'dig' } | { kind: 'place', refs } | null
  status (k) {
    const t = this.info.get(k)
    if (this.isDone(k)) return { kind: 'done' }
    if (this.inTheWay(k)) return { kind: 'dig' }
    if (t.air) return { kind: 'done' }
    if (this.unavailable.has(t.item)) return null
    if (t.rule.support) {
      const v = DIRS[t.rule.support]
      if (!this.isSolidSupport(t.x + v[0], t.y + v[1], t.z + v[2])) return null
    }
    if (t.rule.gravity && !this.isSolidSupport(t.x, t.y - 1, t.z)) return null
    for (const d of t.rule.needsFree) {
      const v = DIRS[d]
      if (!this.world.cell(t.x + v[0], t.y + v[1], t.z + v[2]).replace) return null
    }
    const refs = this.refsFor(k)
    if (!refs) return null
    return { kind: 'place', refs }
  }

  // Can the bot standing at s (feet cell) do action a on target k?
  canDo (s, k, a) {
    const t = this.info.get(k)
    if (t.x === s[0] && t.z === s[2] && (t.y === s[1] || t.y === s[1] + 1 || t.y === s[1] - 1)) return false
    if (this.avoid && a.kind !== 'dig' && this.avoid.has(key(t.x, t.y, t.z))) return false
    for (const d of (t.rule && t.rule.needsFree) || []) {
      const v = DIRS[d]
      const x = t.x + v[0]; const y = t.y + v[1]; const z = t.z + v[2]
      if (x === s[0] && z === s[2] && (y === s[1] || y === s[1] + 1)) return false
    }
    const ex = s[0] + 0.5; const ey = s[1] + EYE; const ez = s[2] + 0.5
    if (a.kind === 'dig') return dist(ex, ey, ez, t.x + 0.5, t.y + 0.5, t.z + 0.5) <= this.reach
    for (const d of a.refs) {
      if (d === 'self') { if (dist(ex, ey, ez, t.x + 0.5, t.y + 0.5, t.z + 0.5) <= this.reach) return d; continue }
      const v = DIRS[d]
      if (dist(ex, ey, ez, t.x + 0.5 + v[0] * 0.5, t.y + 0.5 + v[1] * 0.5, t.z + 0.5 + v[2] * 0.5) <= this.reach) return d
    }
    return false
  }

  // ---------- walking ----------

  // Every standing spot reachable from `from` inside region. Map key -> previous key.
  reachable (from, region, extra = null) {
    const w = this.world
    const pass = (x, y, z) => (extra && extra.has(key(x, y, z))) || w.pass(x, y, z)
    const av = this.avoid
    const stand = (x, y, z) => w.cell(x, y - 1, z).stand && !(extra && extra.has(key(x, y - 1, z))) && pass(x, y, z) && pass(x, y + 1, z) &&
      !(av && (av.has(key(x, y, z)) || av.has(key(x, y + 1, z))))
    const prev = new Map([[key(...from), null]])
    const queue = [from]
    const inside = (x, y, z) => x >= region.x0 && x <= region.x1 && y >= region.y0 && y <= region.y1 && z >= region.z0 && z <= region.z1
    for (let qi = 0; qi < queue.length; qi++) {
      const [x, y, z] = queue[qi]
      const here = key(x, y, z)
      const visit = (nx, ny, nz) => {
        const nk = key(nx, ny, nz)
        if (prev.has(nk) || !inside(nx, ny, nz)) return
        prev.set(nk, here); queue.push([nx, ny, nz])
      }
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nx = x + dx; const nz = z + dz
        if (stand(nx, y, nz)) { visit(nx, y, nz); continue }
        if (pass(x, y + 2, z) && stand(nx, y + 1, nz)) { visit(nx, y + 1, nz); continue }
        if (pass(nx, y, nz) && pass(nx, y + 1, nz)) {
          for (let d = 1; d <= 3; d++) {
            if (!pass(nx, y - d, nz)) break
            if (stand(nx, y - d, nz)) { visit(nx, y - d, nz); break }
          }
        }
      }
    }
    return prev
  }

  pathTo (prev, goalKey) {
    const path = []
    for (let k = goalKey; k !== null && k !== undefined; k = prev.get(k)) path.push(unkey(k))
    return path.reverse()
  }

  regionFor (b) {
    const m = 6
    // end pass of a multi-bot build: few targets, but the way to them may lead around the whole build
    if (this.wideRegion) b = { x0: Math.min(b.x0, this.box.lo[0]), x1: Math.max(b.x1, this.box.hi[0]), y0: Math.min(b.y0, this.box.lo[1]), y1: Math.max(b.y1, this.box.hi[1]), z0: Math.min(b.z0, this.box.lo[2]), z1: Math.max(b.z1, this.box.hi[2]) }
    return {
      x0: Math.min(b.x0 - m, this.bot[0] - 2), x1: Math.max(b.x1 + m, this.bot[0] + 2),
      y0: Math.min(b.y0 - 6, this.bot[1] - 3), y1: Math.max(b.y1 + 4, this.bot[1] + 3),
      z0: Math.min(b.z0 - m, this.bot[2] - 2), z1: Math.max(b.z1 + m, this.bot[2] + 2)
    }
  }

  // Would the bot (standing at s, or at the foot of its tower) still be able to
  // walk out of the build's box if k were filled?
  canEscape (s, k) {
    const inBox = (x, z) => x >= this.box.lo[0] && x <= this.box.hi[0] && z >= this.box.lo[2] && z <= this.box.hi[2]
    const from = this.tower ? [this.tower.col[0], this.tower.base, this.tower.col[1]] : s
    if (!inBox(from[0], from[2]) && !this.othersFeet.some(f => inBox(f[0], f[2]))) return true
    const t = this.info.get(k)
    const saved = this.world.get(t.x, t.y, t.z)
    const extra = new Set()
    if (this.tower) for (let y = this.tower.base; y < this.tower.top; y++) extra.add(key(this.tower.col[0], y, this.tower.col[1]))
    this.world.set(t.x, t.y, t.z, t.state)
    const region = { x0: this.box.lo[0] - 1, x1: this.box.hi[0] + 1, y0: this.box.lo[1] - 4, y1: this.box.hi[1] + 3, z0: this.box.lo[2] - 1, z1: this.box.hi[2] + 1 }
    const escapes = (start, ex) => {
      if (!inBox(start[0], start[2])) return true
      for (const kk of this.reachable(start, region, ex).keys()) { const [x, , z] = unkey(kk); if (!inBox(x, z)) return true }
      return false
    }
    let ok = escapes(from, extra)
    // other bots inside the build must still be able to get out too (if they can now)
    const stuck = []
    for (const f of this.othersFeet) { if (!ok) break; if (!escapes(f, null)) stuck.push(f) }
    this.world.set(t.x, t.y, t.z, saved)
    if (ok && stuck.length) ok = !stuck.some(f => escapes(f, null))
    return ok
  }

  // ---------- actions ----------

  emit (step) { this.steps.push(step) }

  walk (path) {
    if (path.length < 2) return
    this.emit({ type: 'walk', path })
    this.bot = path[path.length - 1].slice()
    this.stats.walks++
  }

  act (k, a, refDir) {
    const t = this.info.get(k)
    if (a.kind === 'dig') {
      this.emit({ type: 'dig', pos: [t.x, t.y, t.z], block: this.world.get(t.x, t.y, t.z), stand: this.bot.slice() })
      this.world.set(t.x, t.y, t.z, 'air')
      this.stats.digs++
      return
    }
    const second = refDir === 'self'
    this.emit({ type: 'place', pos: [t.x, t.y, t.z], block: t.state, item: t.item, refDir, stand: this.bot.slice(), double: t.rule.double && !second, secondHalf: second })
    this.stats.placements++
    if (t.rule.double && !second) this.world.set(t.x, t.y, t.z, t.base + '[type=bottom]')
    else this.world.set(t.x, t.y, t.z, t.state)
    // doors and beds bring their other half
    for (const d of t.rule.needsFree) {
      const v = DIRS[d]
      this.world.set(t.x + v[0], t.y + v[1], t.z + v[2], t.base + '[half=upper]')
    }
  }

  // Can column cell (x, y, z) hold scaffolding (or the bot) right now?
  columnCellFree (x, y, z, forBot) {
    const k = key(x, y, z)
    const c = this.world.cell(x, y, z)
    if (forBot ? !c.pass : !(c.replace && c.pass)) return false
    if (this.noScaffold && this.noScaffold(x, y, z)) return false
    if (this.avoid && this.avoid.has(k)) return false
    const t = this.info.get(k)
    if (t && this.pending.has(k) && !t.air) return false
    if (!t && this.targets.has(k) && !AIR.has(baseOf(this.targets.get(k)))) return false
    return true
  }

  pillar (to) {
    const tw = this.tower
    for (let y = tw.top; y < to; y++) this.world.addScaffold(tw.col[0], y, tw.col[1], this.scaffold)
    this.emit({ type: 'pillar', column: tw.col.slice(), from: tw.top, to })
    const h = to - tw.top
    this.scaffoldNow += h
    this.stats.scaffoldPlaced += h
    this.stats.scaffoldPeak = Math.max(this.stats.scaffoldPeak, this.scaffoldNow)
    this.sectionPeak = Math.max(this.sectionPeak, this.scaffoldNow)
    tw.top = to
    this.bot = [tw.col[0], to, tw.col[1]]
  }

  unpillar () {
    const tw = this.tower
    for (let y = tw.base; y < tw.top; y++) this.world.removeScaffold(tw.col[0], y, tw.col[1])
    this.emit({ type: 'unpillar', column: tw.col.slice(), from: tw.top, to: tw.base })
    this.scaffoldNow -= tw.top - tw.base
    this.bot = [tw.col[0], tw.base, tw.col[1]]
    this.tower = null
  }

  // ---------- the loop ----------

  run () {
    const S = this.sectionSize
    if (!this.pending.size) { if (this.tower) this.unpillar(); return }
    const cols = Math.ceil((this.hi[0] - this.lo[0] + 1) / S)
    const rows = Math.ceil((this.hi[2] - this.lo[2] + 1) / S)
    const sections = []
    for (let r = 0; r < rows; r++) {
      for (let j = 0; j < cols; j++) {
        const c = r & 1 ? cols - 1 - j : j
        const x0 = this.lo[0] + c * S; const z0 = this.lo[2] + r * S
        sections.push({ x0, x1: Math.min(this.hi[0], x0 + S - 1), z0, z1: Math.min(this.hi[2], z0 + S - 1), y0: this.lo[1], y1: this.hi[1] })
      }
    }
    sections.forEach((b, i) => {
      const own = [...this.pending].filter(k => { const t = this.info.get(k); return t.x >= b.x0 && t.x <= b.x1 && t.z >= b.z0 && t.z <= b.z1 })
      if (!own.length) return
      // blocks left over from earlier sections that this section's towers may reach
      const near = [...this.pending].filter(k => { const t = this.info.get(k); return t.x >= b.x0 - 3 && t.x <= b.x1 + 3 && t.z >= b.z0 - 3 && t.z <= b.z1 + 3 })
      this.emit({ type: 'section', index: i + 1, of: sections.length, bounds: b })
      this.runSection(new Set(near), b, i + 1)
    })
    if (this.pending.size) {
      const b = { x0: this.lo[0], x1: this.hi[0], z0: this.lo[2], z1: this.hi[2], y0: this.lo[1], y1: this.hi[1] }
      this.emit({ type: 'section', index: sections.length + 1, of: sections.length + 1, bounds: b, final: true })
      this.runSection(new Set(this.pending), b, 'final')
      if (this.pending.size) { this.relaxed = true; this.runSection(new Set(this.pending), b, 'final') }
    }
    for (const k of this.pending) {
      const t = this.info.get(k)
      const s = this.status(k)
      let reason = 'nothing to place it against'
      if (this.unavailable.has(t.item)) reason = 'missing from the chests'
      else if (this.deferClosers && t.closer) reason = 'saved for the end'
      else if (s && s.kind !== 'done') reason = this.maxScaffold < Infinity ? 'needs more scaffold blocks' : 'could not reach it'
      else if (t.rule && (t.rule.support || t.rule.gravity)) reason = 'what it rests on is missing'
      this.remaining.set(k, { block: t.state, reason })
    }
  }

  runSection (keys, bounds, label) {
    this.sectionPeak = this.scaffoldNow
    const region = () => this.regionFor(bounds)
    // Blocks the bot went to but still couldn't do (e.g. placing them would shut
    // it in). Skipped until something else gets placed, so the loop always ends.
    const blocked = new Set()
    const shutsIn = new Set() // would shut the bot in: only from outside the build
    const inBox = (x, z) => x >= this.box.lo[0] && x <= this.box.hi[0] && z >= this.box.lo[2] && z <= this.box.hi[2]
    let moves = 0
    for (let guard = 0; guard < this.maxActions; guard++) {
      if (this.deadline && Date.now() > this.deadline) throw Object.assign(new Error('planning took too long'), { code: 'PLAN_TIMEOUT' })
      const ready = []
      for (const k of keys) {
        if (!this.pending.has(k)) { keys.delete(k); continue }
        const s = this.status(k)
        if (!s) continue
        if (s.kind === 'done') { this.pending.delete(k); keys.delete(k); continue }
        if (blocked.has(k)) continue
        ready.push([k, s])
      }
      // doors etc. only once nothing else is left to do
      const notCloser = ready.filter(([k]) => !this.info.get(k).closer)
      // ...and not while something else still waits for blocks from the chests
      // (a door placed now could shut the way to it)
      const waitingForItems = this.unavailable.size && [...this.pending].some(k => { const t = this.info.get(k); return !t.closer && !t.air && this.unavailable.has(t.item) })
      if (notCloser.length || label !== 'final' || this.deferClosers || waitingForItems) ready.splice(0, ready.length, ...notCloser)
      if (!ready.length) break
      const order = (a, b) => {
        const ta = this.info.get(a[0]); const tb = this.info.get(b[0])
        return (a[1].kind === 'dig' ? 0 : 1) - (b[1].kind === 'dig' ? 0 : 1) || ta.stage - tb.stage || ta.y - tb.y ||
          (Math.abs(ta.x - this.bot[0]) + Math.abs(ta.z - this.bot[2])) - (Math.abs(tb.x - this.bot[0]) + Math.abs(tb.z - this.bot[2]))
      }
      // 1. from where the bot stands
      let done = false
      for (const [k, s] of ready.sort(order)) {
        const ref = this.canDo(this.bot, k, s)
        if (!ref) continue
        if (s.kind === 'place' && !this.canEscape(this.bot, k)) { shutsIn.add(k); continue }
        this.act(k, s, ref)
        if (s.kind === 'place' && this.info.get(k).rule.double && ref !== 'self') { /* second click comes next loop */ } else if (s.kind === 'place') this.pending.delete(k)
        done = true
        break
      }
      if (done) { blocked.clear(); shutsIn.clear(); moves = 0; continue }
      // Moved around a lot without placing anything: give up on what's left here.
      if (++moves > 40) break

      // 2. walk to a better spot (not while on a tower)
      if (!this.tower) {
        const prev = this.reachable(this.bot, region())
        const score = new Map()
        for (const [k, s] of ready) {
          const t = this.info.get(k)
          for (let dx = -4; dx <= 4; dx++) {
            for (let dz = -4; dz <= 4; dz++) {
              for (let dy = -3; dy <= 2; dy++) {
                const sk = key(t.x + dx, t.y + dy, t.z + dz)
                if (!prev.has(sk) || sk === key(...this.bot)) continue
                if (shutsIn.has(k) && inBox(t.x + dx, t.z + dz)) continue
                if (this.canDo(unkey(sk), k, s)) score.set(sk, (score.get(sk) || 0) + (s.kind === 'dig' ? 2 : 1) + (t.stage === STAGE_NORMAL ? 0.5 : 0))
              }
            }
          }
        }
        if (score.size) {
          let best = null; let bestPath = null
          for (const [sk, n] of score) {
            const path = this.pathTo(prev, sk)
            if (!best || n > best[1] || (n === best[1] && path.length < bestPath.length)) { best = [sk, n]; bestPath = path }
          }
          this.walk(bestPath)
          continue
        }
      }

      // 3. extend the tower, 4. take it down, 5. build one
      if (this.tower) {
        if (this.tryExtend(ready)) continue
        this.unpillar()
        continue
      }
      if (this.tryTower(ready, region())) continue
      break
    }
    if (this.tower) this.unpillar()
    this.stats.sections.push({ section: label, scaffoldPeak: this.sectionPeak })
  }

  tryExtend (ready) {
    const tw = this.tower
    for (let to = tw.top + 1; to <= tw.top + 6 && to - tw.base <= this.maxTower && to - tw.base <= this.maxScaffold; to++) {
      if (!this.columnCellFree(tw.col[0], to, tw.col[1], true) || !this.columnCellFree(tw.col[0], to + 1, tw.col[1], true)) return false
      const s = [tw.col[0], to, tw.col[1]]
      if (ready.some(([k, a]) => this.canDo(s, k, a))) { this.pillar(to); return true }
    }
    return false
  }

  tryTower (ready, region) {
    const prev = this.reachable(this.bot, region)
    const targets = ready.map(([k, s]) => [k, s, this.info.get(k)]).sort((a, b) => a[2].y - b[2].y)
    const inBox = (x, z) => x >= this.box.lo[0] && x <= this.box.hi[0] && z >= this.box.lo[2] && z <= this.box.hi[2]
    const tried = new Set()
    for (const [k, s, t] of targets.slice(0, 12)) {
      let best = null
      for (let cx = t.x - 3; cx <= t.x + 3; cx++) {
        for (let cz = t.z - 3; cz <= t.z + 3; cz++) {
          let base = null
          for (let y = t.y + 1; y >= region.y0; y--) if (prev.has(key(cx, y, cz))) { base = y; break }
          if (base === null) continue
          for (let top = Math.max(base + 1, t.y - 3); top <= t.y + 1 && top - base <= this.maxTower && top - base <= this.maxScaffold; top++) {
            const ck = cx + ',' + cz + ',' + top
            if (tried.has(ck)) continue
            tried.add(ck)
            let ok = true
            for (let y = base; y <= top + 1 && ok; y++) ok = this.columnCellFree(cx, y, cz, y >= top)
            if (!ok) break // higher tops need the same cells
            const stand = [cx, top, cz]
            if (!this.canDo(stand, k, s)) continue
            // escape check from the foot of the tower if it's inside the build
            if (inBox(cx, cz) && !this.canEscapeFrom([cx, base, cz])) break
            let reached = 0
            for (const [k2, s2] of ready) if (this.canDo(stand, k2, s2)) reached++
            const h = top - base
            const score = reached / h * (inBox(cx, cz) ? 0.7 : 1)
            if (!best || score > best.score) best = { score, cx, cz, base, top }
            break
          }
        }
      }
      if (best) {
        this.walk(this.pathTo(prev, key(best.cx, best.base, best.cz)))
        this.tower = { col: [best.cx, best.cz], base: best.base, top: best.base }
        this.stats.towers++
        this.pillar(best.top)
        return true
      }
    }
    return false
  }

  canEscapeFrom (s) {
    const inBox = (x, z) => x >= this.box.lo[0] && x <= this.box.hi[0] && z >= this.box.lo[2] && z <= this.box.hi[2]
    const region = { x0: this.box.lo[0] - 1, x1: this.box.hi[0] + 1, y0: this.box.lo[1] - 4, y1: this.box.hi[1] + 3, z0: this.box.lo[2] - 1, z1: this.box.hi[2] + 1 }
    for (const kk of this.reachable(s, region).keys()) { const [x, , z] = unkey(kk); if (!inBox(x, z)) return true }
    return false
  }

  result () {
    return { steps: this.steps, stats: this.stats, remaining: this.remaining, bot: this.bot }
  }
}

/** Shortest walk from `from` to any standing spot for which goal(x, y, z) is true. */
function findPath (world, from, goal, region) {
  const P = new Planner(world, new Map(), from, {})
  const prev = P.reachable(from, region)
  let best = null
  for (const k of prev.keys()) {
    const [x, y, z] = unkey(k)
    if (!goal(x, y, z)) continue
    const path = P.pathTo(prev, k)
    if (!best || path.length < best.length) best = path
  }
  return best
}

/**
 * Estimate without a server: assumes flat ground just under the build's lowest
 * layer and nothing else around. Gives the scaffold peak for the material list.
 */
function estimateSurvival (targets, opts = {}) {
  let lo = Infinity; let minX = Infinity; let minZ = Infinity
  for (const k of targets.keys()) { const [x, y, z] = unkey(k); if (y < lo) lo = y; if (x < minX) minX = x; if (z < minZ) minZ = z }
  const ground = opts.groundY ?? lo - 1
  const world = new PlanWorld((x, y, z) => y <= ground ? (y === ground ? 'grass_block' : 'dirt') : 'air')
  return planSurvival({ world, targets, start: [minX - 2, ground + 1, minZ - 2], opts })
}

module.exports = { planSurvival, estimateSurvival, findPath, Planner }
