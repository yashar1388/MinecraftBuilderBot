'use strict'
const crypto = require('crypto')


// Things that hang off other blocks (torches, doors, signs...) go last,
// so whatever they attach to is already there.
const ATTACHED = /torch|lantern|button|lever|ladder|sign|door|rail|carpet|pressure_plate|banner|vine|sapling|flower|tulip|redstone_wire|repeater|comparator|_bed$|bell|chain|pot$|candle|head|skull|tripwire/
// Blocks that fall if nothing is under them. They go after all normal blocks
// (bottom-up), so whatever holds them up is already built.
const GRAVITY = /^(sand|red_sand|suspicious_sand|gravel|suspicious_gravel|[a-z_]+_concrete_powder|anvil|chipped_anvil|damaged_anvil|dragon_egg|scaffolding|pointed_dripstone)$/
const isAir = b => b === 'air' || b === 'cave_air' || b === 'void_air'
const base = b => b.replace(/\[.*/, '')
// 0 = air (clear first), 1 = normal, 2 = falling blocks, 3 = attached (torches etc.)
// Attached things come after falling blocks so a torch on a sand wall has its sand.
const stage = b => isAir(base(b)) ? 0 : ATTACHED.test(base(b)) ? 3 : GRAVITY.test(base(b)) ? 2 : 1

const FILL_LIMIT = 32768 // vanilla /fill limit (gamerule commandModificationBlockLimit)
const REGION = 128 // build in 128x128 regions (8x8 chunks): one teleport each

function boundsOf (absBlocks) {
  const lo = [Infinity, Infinity, Infinity]; const hi = [-Infinity, -Infinity, -Infinity]
  for (const k of absBlocks.keys()) {
    const a = k.indexOf(','); const b = k.lastIndexOf(',')
    const v = [Number(k.slice(0, a)), Number(k.slice(a + 1, b)), Number(k.slice(b + 1))]
    for (let i = 0; i < 3; i++) { if (v[i] < lo[i]) lo[i] = v[i]; if (v[i] > hi[i]) hi[i] = v[i] }
  }
  return { lo, hi }
}

/**
 * Turns Map("x,y,z" -> block) into a list of ops for command mode:
 *   { kind: 'fill'|'setblock', from, to, block, count, region, rbox }
 *
 * - The build is split into 128x128 regions (chunk-aligned). Each region is
 *   finished before the next, so the bot only teleports once per region.
 * - Boxes can be any shape up to 32768 blocks (long walls become one /fill).
 * - Overpainting: a box of a common block may run over spots that belong to a
 *   rarer block, because the rarer block is placed afterwards anyway. That
 *   lets a wall with a few windows still be one big /fill plus a few fixes.
 * - Order inside a region: (optional clear) -> air -> normal blocks (common
 *   first) -> falling blocks bottom-up -> torches/doors etc. last.
 * - clearArea: first set the whole region's footprint, from the build's lowest
 *   to highest y, to air (top-down, so nothing falls into it).
 */
function planCommands (absBlocks, { clearArea = false } = {}) {
  if (!absBlocks.size) return []
  const { lo, hi } = boundsOf(absBlocks)
  const W = hi[0] - lo[0] + 1; const H = hi[1] - lo[1] + 1; const L = hi[2] - lo[2] + 1
  void L

  // palette, and the blocks bucketed per region (a grid is only built for one
  // region at a time, so huge builds don't need gigabytes of memory)
  const names = []; const ids = new Map(); const counts = []
  const buckets = new Map()
  for (const [k, b] of absBlocks) {
    let id = ids.get(b)
    if (id === undefined) { id = names.length; ids.set(b, id); names.push(b); counts.push(0) }
    counts[id]++
    const a = k.indexOf(','); const c = k.lastIndexOf(',')
    const ax = Number(k.slice(0, a)); const az = Number(k.slice(c + 1))
    const rk = Math.floor(ax / REGION) + ',' + Math.floor(az / REGION)
    let bk = buckets.get(rk)
    if (!bk) { bk = []; buckets.set(rk, bk) }
    bk.push(ax - lo[0], Number(k.slice(a + 1, c)) - lo[1], az - lo[2], id)
  }
  const st = names.map(stage)
  // rank: lower = placed earlier. Common normal blocks first.
  const order = names.map((_, i) => i).sort((a, b) => st[a] - st[b] || counts[b] - counts[a] || (names[a] < names[b] ? -1 : 1))
  const rank = new Int32Array(names.length); order.forEach((id, r) => { rank[id] = r })

  const ops = []
  const rx0 = Math.floor(lo[0] / REGION); const rx1 = Math.floor(hi[0] / REGION)
  const rz0 = Math.floor(lo[2] / REGION); const rz1 = Math.floor(hi[2] / REGION)
  let regionNo = 0
  for (let rz = rz0; rz <= rz1; rz++) {
    for (let j = 0; j <= rx1 - rx0; j++) {
      const rx = (rz - rz0) & 1 ? rx1 - j : rx0 + j // serpentine
      // region bounds in grid coordinates, clipped to the build box
      const gx0 = Math.max(0, rx * REGION - lo[0]); const gx1 = Math.min(W - 1, rx * REGION + REGION - 1 - lo[0])
      const gz0 = Math.max(0, rz * REGION - lo[2]); const gz1 = Math.min(L - 1, rz * REGION + REGION - 1 - lo[2])
      const rbox = [gx0 + lo[0], gz0 + lo[2], gx1 + lo[0], gz1 + lo[2]]
      const bucket = buckets.get(rx + ',' + rz) || []
      if (!bucket.length && !clearArea) continue
      const RW = gx1 - gx0 + 1; const RL = gz1 - gz0 + 1
      const IX = (x, y, z) => (x - gx0) + (z - gz0) * RW + y * RW * RL
      const grid = new Int32Array(RW * RL * H).fill(-1)
      const used = new Uint8Array(RW * RL * H)
      for (let n = 0; n < bucket.length; n += 4) grid[IX(bucket[n], bucket[n + 1], bucket[n + 2])] = bucket[n + 3]
      const regionOps = []
      if (clearArea) regionOps.push(...clearOps(gx0, gx1, gz0, gz1, H, lo))
      // cells of each block id in this region, in y, z, x order
      const cellsOf = new Map()
      for (let y = 0; y < H; y++) {
        for (let z = gz0; z <= gz1; z++) {
          for (let x = gx0; x <= gx1; x++) {
            const v = grid[IX(x, y, z)]
            if (v < 0) continue
            let list = cellsOf.get(v)
            if (!list) { list = []; cellsOf.set(v, list) }
            list.push(x, y, z)
          }
        }
      }
      if (!cellsOf.size && !regionOps.length) continue
      for (const id of [...cellsOf.keys()].sort((a, b) => rank[a] - rank[b])) {
        const overpaint = st[id] === 1
        const can = (x, y, z) => {
          const v = grid[IX(x, y, z)]
          return v === id || (overpaint && v >= 0 && st[v] === 1 && rank[v] > rank[id])
        }
        const isNew = (bx, by, bz) => { const q = IX(bx, by, bz); return grid[q] === id && !used[q] }
        const list = cellsOf.get(id)
        for (let n = 0; n < list.length; n += 3) {
          const x = list[n]; const y = list[n + 1]; const z = list[n + 2]
          const i = IX(x, y, z)
          if (used[i]) continue
          const box = bestBox(x, y, z, gx1, gz1, H - 1, can, isNew)
          for (let by = box[1]; by <= box[4]; by++) for (let bz = box[2]; bz <= box[5]; bz++) for (let bx = box[0]; bx <= box[3]; bx++) {
            const q = IX(bx, by, bz)
            if (grid[q] === id) used[q] = 1
          }
          const count = (box[3] - box[0] + 1) * (box[4] - box[1] + 1) * (box[5] - box[2] + 1)
          regionOps.push({
            kind: count === 1 ? 'setblock' : 'fill',
            from: [box[0] + lo[0], box[1] + lo[1], box[2] + lo[2]],
            to: [box[3] + lo[0], box[4] + lo[1], box[5] + lo[2]],
            block: names[id], count, _r: rank[id]
          })
        }
      }
      // clear first, then by stage; normal blocks by rank (overpaint order), others bottom-up
      regionOps.sort((a, b) => {
        if (a.clear || b.clear) return (b.clear ? 1 : 0) - (a.clear ? 1 : 0) || (a.clear && b.clear ? b.to[1] - a.to[1] : 0)
        const sa = stage(a.block); const sb = stage(b.block)
        if (sa !== sb) return sa - sb
        if (sa === 1 && a._r !== b._r) return a._r - b._r
        return a.from[1] - b.from[1] || a.from[2] - b.from[2] || a.from[0] - b.from[0]
      })
      for (const op of regionOps) { delete op._r; op.region = regionNo; op.rbox = rbox; ops.push(op) }
      regionNo++
    }
  }
  return ops
}

// Air boxes over a region's footprint, from the build's lowest to highest y, top-down.
function clearOps (gx0, gx1, gz0, gz1, H, lo) {
  const out = []
  const area = (gx1 - gx0 + 1) * (gz1 - gz0 + 1)
  if (area > FILL_LIMIT) throw new Error('region too large to clear')
  const slab = Math.max(1, Math.floor(FILL_LIMIT / area))
  for (let top = H - 1; top >= 0; top -= slab) {
    const bottom = Math.max(0, top - slab + 1)
    const count = area * (top - bottom + 1)
    out.push({ kind: 'fill', clear: true, from: [gx0 + lo[0], bottom + lo[1], gz0 + lo[2]], to: [gx1 + lo[0], top + lo[1], gz1 + lo[2]], block: 'air', count })
  }
  return out
}

// Grows a box from a seed. Tries x-first and z-first, trims faces that add
// nothing, and keeps whichever covers more not-yet-placed cells of its block.
function bestBox (x, y, z, maxX, maxZ, maxY, can, isNew) {
  const grow = (first) => {
    let x1 = x; let z1 = z; let y1 = y
    const rowX = (zz, yy, xa, xb) => { for (let xx = xa; xx <= xb; xx++) if (!can(xx, yy, zz)) return false; return true }
    const vol = () => (x1 - x + 1) * (z1 - z + 1) * (y1 - y + 1)
    if (first === 'x') {
      while (x1 < maxX && (x1 - x + 2) <= FILL_LIMIT && can(x1 + 1, y, z)) x1++
      while (z1 < maxZ && (x1 - x + 1) * (z1 - z + 2) <= FILL_LIMIT && rowX(z1 + 1, y, x, x1)) z1++
    } else if (first === 'y') {
      while (y1 < maxY && (y1 - y + 2) <= FILL_LIMIT && can(x, y1 + 1, z)) y1++
      const colY = (xx, zz) => { for (let yy = y; yy <= y1; yy++) if (!can(xx, yy, zz)) return false; return true }
      while (x1 < maxX && (x1 - x + 2) * (y1 - y + 1) <= FILL_LIMIT && colY(x1 + 1, z)) x1++
      const wallOk = (zz) => { for (let xx = x; xx <= x1; xx++) if (!colY(xx, zz)) return false; return true }
      while (z1 < maxZ && (x1 - x + 1) * (y1 - y + 1) * (z1 - z + 2) <= FILL_LIMIT && wallOk(z1 + 1)) z1++
    } else {
      while (z1 < maxZ && (z1 - z + 2) <= FILL_LIMIT && can(x, y, z1 + 1)) z1++
      const colZ = (xx) => { for (let zz = z; zz <= z1; zz++) if (!can(xx, y, zz)) return false; return true }
      while (x1 < maxX && (x1 - x + 2) * (z1 - z + 1) <= FILL_LIMIT && colZ(x1 + 1)) x1++
    }
    const slabOk = (yy) => { for (let zz = z; zz <= z1; zz++) if (!rowX(zz, yy, x, x1)) return false; return true }
    if (first !== 'y') while (y1 < maxY && (x1 - x + 1) * (z1 - z + 1) * (y1 - y + 2) <= FILL_LIMIT && slabOk(y1 + 1)) y1++
    void vol
    const b = [x, y, z, x1, y1, z1]
    // trim faces with no new cells of our block (they were only overpaint)
    const faceNew = (axis, v) => {
      const [xa, ya, za, xb, yb, zb] = b
      const r = [[xa, xb], [ya, yb], [za, zb]]; r[axis] = [v, v]
      for (let yy = r[1][0]; yy <= r[1][1]; yy++) for (let zz = r[2][0]; zz <= r[2][1]; zz++) for (let xx = r[0][0]; xx <= r[0][1]; xx++) if (isNew(xx, yy, zz)) return true
      return false
    }
    for (let axis = 0; axis < 3; axis++) {
      while (b[axis + 3] > b[axis] && !faceNew(axis, b[axis + 3])) b[axis + 3]--
    }
    let gain = 0
    for (let yy = b[1]; yy <= b[4]; yy++) for (let zz = b[2]; zz <= b[5]; zz++) for (let xx = b[0]; xx <= b[3]; xx++) if (isNew(xx, yy, zz)) gain++
    return { b, gain, vol: (b[3] - b[0] + 1) * (b[4] - b[1] + 1) * (b[5] - b[2] + 1) }
  }
  let best = null
  for (const f of ['x', 'z', 'y']) {
    const r = grow(f)
    if (!best || r.gain > best.gain || (r.gain === best.gain && r.vol < best.vol)) best = r
  }
  return best.b
}

/**
 * Undo: every position the build would fill becomes air, region by region.
 * Attached things (torches, doors...) are removed first so they don't pop off
 * and drop as items, then everything else top-down so nothing falls into the gap.
 * By default only positions where the build puts a real block are cleared;
 * withAir also clears the build's own "air" positions.
 */
function planUndo (absBlocks, { withAir = false } = {}) {
  const marked = new Map()
  for (const [k, b] of absBlocks) {
    const s = stage(b)
    if (s === 0 && !withAir) continue
    marked.set(k, s === 3 ? 'air_attached' : 'air')
  }
  // plan with two fake block names so attached spots stay separate, then rename
  const ops = planCommands(marked)
  ops.sort((a, b) => a.region - b.region || (a.block === 'air_attached' ? 0 : 1) - (b.block === 'air_attached' ? 0 : 1) || b.to[1] - a.to[1] || a.from[2] - b.from[2] || a.from[0] - b.from[0])
  for (const op of ops) op.block = 'air'
  return ops
}

function opToCommand (op) {
  const [x, y, z] = op.from
  if (op.kind === 'setblock') return `setblock ${x} ${y} ${z} ${op.block}`
  const [a, b, c] = op.to
  return `fill ${x} ${y} ${z} ${a} ${b} ${c} ${op.block}`
}

/**
 * Order for place mode: bottom-up, then a back-and-forth sweep so the bot
 * doesn't fly across the build for every block. Air goes first (digging).
 */
function planPlacements (absBlocks) {
  const list = [...absBlocks].map(([k, block]) => { const [x, y, z] = k.split(',').map(Number); return { pos: [x, y, z], block } })
  list.sort((a, b) => {
    const st = stage(a.block) - stage(b.block)
    if (st) return st
    if (a.pos[1] !== b.pos[1]) return a.pos[1] - b.pos[1]
    if (a.pos[2] !== b.pos[2]) return a.pos[2] - b.pos[2]
    // serpentine: odd rows go right-to-left
    return (a.pos[2] & 1) ? b.pos[0] - a.pos[0] : a.pos[0] - b.pos[0]
  })
  return list
}

function planHash (mode, items) {
  return crypto.createHash('sha1').update(mode + JSON.stringify(items)).digest('hex').slice(0, 16)
}

function bounds (absBlocks) {
  const lo = [Infinity, Infinity, Infinity]; const hi = [-Infinity, -Infinity, -Infinity]
  for (const k of absBlocks.keys()) {
    k.split(',').map(Number).forEach((v, i) => { lo[i] = Math.min(lo[i], v); hi[i] = Math.max(hi[i], v) })
  }
  return { lo, hi }
}

module.exports = { planUndo, stage, planCommands, opToCommand, planPlacements, planHash, bounds, FILL_LIMIT, REGION }
