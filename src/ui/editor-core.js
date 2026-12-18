'use strict'
// The build editor's model: the blocks, undo/redo, the WorldEdit-style tools,
// the clipboard, and import/export (.json blueprint and .schem).
// No DOM in here, so the same file runs in the page and in the Node tests.
;(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory()
  else root.EditorCore = factory()
})(typeof self !== 'undefined' ? self : this, function () {
  // Coordinates the editor accepts (a build this big is far beyond what anyone draws by hand).
  const LIMIT = { min: [-1024, -512, -1024], max: [1023, 511, 1023] }
  const MAX_OP = 4_000_000 // most cells one tool may touch at once
  const MAX_HISTORY = 300

  const inside = (x, y, z) => x >= LIMIT.min[0] && x <= LIMIT.max[0] && y >= LIMIT.min[1] && y <= LIMIT.max[1] && z >= LIMIT.min[2] && z <= LIMIT.max[2]
  // chunk = 16x16x16 cells; the renderer remeshes per chunk
  const chunkKey = (cx, cy, cz) => ((cx + 64) * 128 + (cz + 64)) * 64 + (cy + 32)
  const chunkOf = ck => { const cy = (ck % 64) - 32; const r = Math.floor(ck / 64); return [Math.floor(r / 128) - 64, cy, (r % 128) - 64] }
  const local = (x, y, z) => ((y & 15) << 8) | ((z & 15) << 4) | (x & 15)
  const cellKey = (x, y, z) => ((x + 1024) * 2048 + (z + 1024)) * 1024 + (y + 512)
  const fromCellKey = k => { const y = (k % 1024) - 512; const r = Math.floor(k / 1024); return [Math.floor(r / 2048) - 1024, y, (r % 2048) - 1024] }

  const AIRS = new Set(['air', 'cave_air', 'void_air', 'structure_void'])

  // "minecraft:Oak_Log[axis=x]" -> "oak_log[axis=x]"; null for air
  function normalise (raw) {
    if (raw == null) return null
    let s = String(raw).trim()
    if (!s) return null
    if (s.startsWith('minecraft:')) s = s.slice(10)
    const i = s.indexOf('[')
    const name = (i === -1 ? s : s.slice(0, i)).toLowerCase()
    if (AIRS.has(name)) return null
    return name + (i === -1 ? '' : s.slice(i).replace(/\s+/g, ''))
  }
  const baseName = b => { const i = b.indexOf('['); return i === -1 ? b : b.slice(0, i) }
  function boxOf (a, b) {
    return { lo: [0, 1, 2].map(i => Math.min(a[i], b[i])), hi: [0, 1, 2].map(i => Math.max(a[i], b[i])) }
  }
  const volume = ({ lo, hi }) => (hi[0] - lo[0] + 1) * (hi[1] - lo[1] + 1) * (hi[2] - lo[2] + 1)
  function checkSize (n) { if (n > MAX_OP) throw new Error(`That touches ${n.toLocaleString('en')} blocks, the limit is ${MAX_OP.toLocaleString('en')}. Pick a smaller area.`) }

  // ---------------------------------------------------------------- world
  class World {
    constructor () {
      this.chunks = new Map() // chunkKey -> Map(localIndex -> block)
      this.count = 0
      this.tx = null
      this.undoStack = []
      this.redoStack = []
      this.dirty = new Set() // chunk keys changed since the renderer last looked
      this.version = 0
    }

    get (x, y, z) {
      const c = this.chunks.get(chunkKey(x >> 4, y >> 4, z >> 4))
      return c ? c.get(local(x, y, z)) : undefined
    }

    has (x, y, z) { return this.get(x, y, z) !== undefined }

    // block = null/undefined removes. Returns true if something changed.
    set (x, y, z, block) {
      if (!inside(x, y, z)) return false
      block = block == null ? undefined : block
      const ck = chunkKey(x >> 4, y >> 4, z >> 4)
      let c = this.chunks.get(ck)
      const li = local(x, y, z)
      const old = c ? c.get(li) : undefined
      if (old === block) return false
      if (block === undefined) { c.delete(li); this.count--; if (!c.size) this.chunks.delete(ck) } else {
        if (!c) { c = new Map(); this.chunks.set(ck, c) }
        if (old === undefined) this.count++
        c.set(li, block)
      }
      if (this.tx) { const k = cellKey(x, y, z); const t = this.tx.changes.get(k); if (t) t[1] = block; else this.tx.changes.set(k, [old, block]) }
      this.markDirty(x, y, z)
      this.version++
      return true
    }

    markDirty (x, y, z) {
      const cx = x >> 4; const cy = y >> 4; const cz = z >> 4
      this.dirty.add(chunkKey(cx, cy, cz))
      // faces on a chunk edge belong to the neighbour's mesh too
      const lx = x & 15; const ly = y & 15; const lz = z & 15
      if (lx === 0) this.dirty.add(chunkKey(cx - 1, cy, cz)); else if (lx === 15) this.dirty.add(chunkKey(cx + 1, cy, cz))
      if (ly === 0) this.dirty.add(chunkKey(cx, cy - 1, cz)); else if (ly === 15) this.dirty.add(chunkKey(cx, cy + 1, cz))
      if (lz === 0) this.dirty.add(chunkKey(cx, cy, cz - 1)); else if (lz === 15) this.dirty.add(chunkKey(cx, cy, cz + 1))
    }

    // calls cb(x, y, z, block) for every block
    forEach (cb) {
      for (const [ck, c] of this.chunks) {
        const [cx, cy, cz] = chunkOf(ck)
        for (const [li, b] of c) cb(cx * 16 + (li & 15), cy * 16 + (li >> 8), cz * 16 + ((li >> 4) & 15), b)
      }
    }

    bounds () {
      if (!this.count) return null
      const lo = [Infinity, Infinity, Infinity]; const hi = [-Infinity, -Infinity, -Infinity]
      this.forEach((x, y, z) => {
        if (x < lo[0]) lo[0] = x; if (y < lo[1]) lo[1] = y; if (z < lo[2]) lo[2] = z
        if (x > hi[0]) hi[0] = x; if (y > hi[1]) hi[1] = y; if (z > hi[2]) hi[2] = z
      })
      return { lo, hi }
    }

    // block name -> count, most used first
    materials () {
      const m = new Map()
      this.forEach((x, y, z, b) => m.set(b, (m.get(b) || 0) + 1))
      return [...m].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    }

    // ---- history: every tool runs inside edit(label, fn), which becomes one undo step
    edit (label, fn) {
      if (this.tx) return fn(this) // nested: part of the outer step
      this.tx = { label, changes: new Map() }
      try { return fn(this) } finally {
        const tx = this.tx; this.tx = null
        if (tx.changes.size) {
          this.undoStack.push(tx)
          if (this.undoStack.length > MAX_HISTORY) this.undoStack.shift()
          this.redoStack.length = 0
        }
      }
    }

    applyStep (tx, which) {
      for (const [k, pair] of tx.changes) { const [x, y, z] = fromCellKey(k); this.set(x, y, z, pair[which]) }
    }

    undo () { const tx = this.undoStack.pop(); if (!tx) return null; this.applyStep(tx, 0); this.redoStack.push(tx); return tx.label }
    redo () { const tx = this.redoStack.pop(); if (!tx) return null; this.applyStep(tx, 1); this.undoStack.push(tx); return tx.label }

    clear () { this.chunks.clear(); this.count = 0; this.undoStack.length = 0; this.redoStack.length = 0; this.dirty.add('all'); this.version++ }
  }

  // ---------------------------------------------------------------- tools
  // Every tool takes the world and works inside world.edit(), so one call = one undo step.

  // Solid box, or { hollow: true } for the shell, or { walls: true } for the 4 sides only.
  function box (world, a, b, block, { hollow = false, walls = false } = {}) {
    const r = boxOf(a, b); checkSize(volume(r))
    const { lo, hi } = r
    return world.edit('Box', w => {
      let n = 0
      for (let x = lo[0]; x <= hi[0]; x++) {
        for (let z = lo[2]; z <= hi[2]; z++) {
          const side = x === lo[0] || x === hi[0] || z === lo[2] || z === hi[2]
          for (let y = lo[1]; y <= hi[1]; y++) {
            if (walls && !side) continue
            if (hollow && !side && y !== lo[1] && y !== hi[1]) continue
            if (w.set(x, y, z, block)) n++
          }
        }
      }
      return n
    })
  }

  // Replaces blocks in the box. from: a block name, '*' for any block, or null for empty space.
  // Matching uses the base name, so "oak_log" also matches "oak_log[axis=x]".
  function replace (world, a, b, from, to) {
    const r = boxOf(a, b); checkSize(volume(r))
    const { lo, hi } = r
    const matches = cur => (from === '*' ? cur !== undefined : from == null ? cur === undefined : cur !== undefined && (cur === from || baseName(cur) === from))
    return world.edit('Replace', w => {
      let n = 0
      for (let x = lo[0]; x <= hi[0]; x++) for (let y = lo[1]; y <= hi[1]; y++) for (let z = lo[2]; z <= hi[2]; z++) if (matches(w.get(x, y, z)) && w.set(x, y, z, to)) n++
      return n
    })
  }

  // Empties the inside of everything in the box: a block stays only if it touches
  // empty space (or the edge of the box), so solid shapes become 1 block thick shells.
  function hollow (world, a, b, isSolid = () => true) {
    const r = boxOf(a, b); checkSize(volume(r))
    const { lo, hi } = r
    const remove = []
    const solid = (x, y, z) => { const v = world.get(x, y, z); return v !== undefined && isSolid(v) }
    for (let x = lo[0]; x <= hi[0]; x++) {
      for (let y = lo[1]; y <= hi[1]; y++) {
        for (let z = lo[2]; z <= hi[2]; z++) {
          if (!solid(x, y, z)) continue
          if (x === lo[0] || x === hi[0] || y === lo[1] || y === hi[1] || z === lo[2] || z === hi[2]) continue
          if (solid(x + 1, y, z) && solid(x - 1, y, z) && solid(x, y + 1, z) && solid(x, y - 1, z) && solid(x, y, z + 1) && solid(x, y, z - 1)) remove.push([x, y, z])
        }
      }
    }
    return world.edit('Hollow', w => { for (const [x, y, z] of remove) w.set(x, y, z, null); return remove.length })
  }

  // Cells of a straight 3D line (Bresenham), ends included.
  function lineCells (a, b) {
    const out = []
    let [x, y, z] = a; const [x2, y2, z2] = b
    const dx = Math.abs(x2 - x); const dy = Math.abs(y2 - y); const dz = Math.abs(z2 - z)
    const sx = x2 > x ? 1 : -1; const sy = y2 > y ? 1 : -1; const sz = z2 > z ? 1 : -1
    const n = Math.max(dx, dy, dz)
    if (n > 4096) throw new Error('That line is too long (4096 blocks at most)')
    if (dx >= dy && dx >= dz) {
      let e1 = 2 * dy - dx; let e2 = 2 * dz - dx
      for (let i = 0; i <= dx; i++) { out.push([x, y, z]); if (e1 > 0) { y += sy; e1 -= 2 * dx } if (e2 > 0) { z += sz; e2 -= 2 * dx } e1 += 2 * dy; e2 += 2 * dz; x += sx }
    } else if (dy >= dx && dy >= dz) {
      let e1 = 2 * dx - dy; let e2 = 2 * dz - dy
      for (let i = 0; i <= dy; i++) { out.push([x, y, z]); if (e1 > 0) { x += sx; e1 -= 2 * dy } if (e2 > 0) { z += sz; e2 -= 2 * dy } e1 += 2 * dx; e2 += 2 * dz; y += sy }
    } else {
      let e1 = 2 * dy - dz; let e2 = 2 * dx - dz
      for (let i = 0; i <= dz; i++) { out.push([x, y, z]); if (e1 > 0) { y += sy; e1 -= 2 * dz } if (e2 > 0) { x += sx; e2 -= 2 * dz } e1 += 2 * dy; e2 += 2 * dx; z += sz }
    }
    return out
  }

  // Sphere cells around c with radius r. hollow = shell only; dome = top half only.
  function sphereCells (c, r, { hollow = false, dome = false } = {}) {
    r = Math.max(0, Math.round(r))
    if (r > 128) throw new Error('Radius 128 is the most')
    if (!hollow && (2 * r + 1) ** 3 > MAX_OP) {
      // Count integer spans before allocating millions of coordinate arrays.
      let count = 0
      for (let y = dome ? 0 : -r; y <= r; y++) count += diskSize((r + 0.5) ** 2 - y * y)
      checkSize(count)
    }
    const out = []
    const R = (r + 0.5) * (r + 0.5)
    for (let dx = -r; dx <= r; dx++) {
      for (let dy = dome ? 0 : -r; dy <= r; dy++) {
        for (let dz = -r; dz <= r; dz++) {
          const d = dx * dx + dy * dy + dz * dz
          if (d > R) continue
          if (hollow && r > 0) {
            // keep a cell only if a neighbour is outside the sphere: a closed shell 1 block thick
            const out1 = (a, b2, c2) => a * a + b2 * b2 + c2 * c2 > R
            if (!(out1(dx + 1, dy, dz) || out1(dx - 1, dy, dz) || out1(dx, dy + 1, dz) || out1(dx, dy - 1, dz) || out1(dx, dy, dz + 1) || out1(dx, dy, dz - 1))) continue
          }
          out.push([c[0] + dx, c[1] + dy, c[2] + dz])
        }
      }
    }
    return out
  }

  function diskSize (radiusSquared) {
    const n = Math.floor(Math.sqrt(radiusSquared))
    let count = 0
    for (let x = -n; x <= n; x++) count += 2 * Math.floor(Math.sqrt(radiusSquared - x * x)) + 1
    return count
  }

  function circleCells (center, radius, { filled = false } = {}) {
    return cylinderCells(center, radius, 1, { hollow: !filled })
  }

  // Upright cylinder: center c (bottom), radius r, height h.
  function cylinderCells (c, r, h, { hollow = false } = {}) {
    r = Math.max(0, Math.round(r)); h = Math.max(1, Math.round(h))
    if (r > 128 || h > 512) throw new Error('Radius 128 and height 512 are the most')
    const R = (r + 0.5) * (r + 0.5)
    if (!hollow) checkSize(diskSize(R) * h)
    const inCircle = (dx, dz) => dx * dx + dz * dz <= R
    const out = []
    for (let dx = -r; dx <= r; dx++) {
      for (let dz = -r; dz <= r; dz++) {
        if (!inCircle(dx, dz)) continue
        if (hollow && r > 0 && inCircle(dx + 1, dz) && inCircle(dx - 1, dz) && inCircle(dx, dz + 1) && inCircle(dx, dz - 1)) continue
        for (let dy = 0; dy < h; dy++) out.push([c[0] + dx, c[1] + dy, c[2] + dz])
      }
    }
    return out
  }

  function setCells (world, cells, block, label) {
    checkSize(cells.length)
    return world.edit(label, w => { let n = 0; for (const [x, y, z] of cells) if (w.set(x, y, z, block)) n++; return n })
  }

  // Flood fill on one layer: every cell connected to start (4 directions) holding the same
  // block (or the same empty space) becomes `block`. Stays inside `limit` {lo, hi}.
  function floodLayer (world, start, block, limit, max = 65536) {
    const [sx, y, sz] = start
    const target = world.get(sx, y, sz)
    if (target === (block == null ? undefined : block)) return 0
    const seen = new Set(); const todo = [[sx, sz]]; const cells = []
    while (todo.length) {
      const [x, z] = todo.pop()
      const k = x * 4096 + z
      if (seen.has(k)) continue
      seen.add(k)
      if (x < limit.lo[0] || x > limit.hi[0] || z < limit.lo[2] || z > limit.hi[2]) continue
      if (world.get(x, y, z) !== target) continue
      cells.push([x, y, z])
      if (cells.length > max) throw new Error('That area is too big to fill (it may not be closed in)')
      todo.push([x + 1, z], [x - 1, z], [x, z + 1], [x, z - 1])
    }
    return setCells(world, cells, block, 'Fill area')
  }

  // ---------------------------------------------------------------- clipboard
  // A clipboard is { size:[w,h,l], cells:[[dx,dy,dz,block]...] } with dx,dy,dz from its min corner.
  function copy (world, a, b) {
    const r = boxOf(a, b); checkSize(volume(r))
    const { lo, hi } = r
    const cells = []
    for (let x = lo[0]; x <= hi[0]; x++) for (let y = lo[1]; y <= hi[1]; y++) for (let z = lo[2]; z <= hi[2]; z++) { const v = world.get(x, y, z); if (v !== undefined) cells.push([x - lo[0], y - lo[1], z - lo[2], v]) }
    return { size: [hi[0] - lo[0] + 1, hi[1] - lo[1] + 1, hi[2] - lo[2] + 1], cells }
  }

  // Block states that point somewhere turn with the build.
  const TURN = { north: 'east', east: 'south', south: 'west', west: 'north' }
  function turnState (block, turns) {
    if (!block.includes('[')) return block
    return block.replace(/(facing|axis|rotation)=(\w+)/g, (m, k, v) => {
      if (k === 'facing' && TURN[v]) { let f = v; for (let i = 0; i < turns; i++) f = TURN[f]; return `facing=${f}` }
      if (k === 'axis' && turns % 2 && (v === 'x' || v === 'z')) return `axis=${v === 'x' ? 'z' : 'x'}`
      if (k === 'rotation' && /^\d+$/.test(v)) return `rotation=${(Number(v) + 4 * turns) % 16}`
      return m
    })
  }
  function flipState (block, axis) {
    if (!block.includes('[')) return block
    if (axis === 'y') return block.replace(/half=(top|bottom)/, (m, v) => `half=${v === 'top' ? 'bottom' : 'top'}`).replace(/type=(top|bottom)/, (m, v) => `type=${v === 'top' ? 'bottom' : 'top'}`).replace(/facing=(up|down)/, (m, v) => `facing=${v === 'up' ? 'down' : 'up'}`)
    const swap = axis === 'x' ? { east: 'west', west: 'east' } : { north: 'south', south: 'north' }
    return block.replace(/facing=(\w+)/, (m, v) => `facing=${swap[v] || v}`)
  }

  // Quarter turns clockwise seen from above.
  function rotateClip (clip, turns = 1) {
    turns = ((turns % 4) + 4) % 4
    let { size, cells } = clip
    for (let t = 0; t < turns; t++) {
      const [w, h, l] = size
      cells = cells.map(([x, y, z, b]) => [l - 1 - z, y, x, b])
      size = [l, h, w]
    }
    return { size, cells: turns ? cells.map(([x, y, z, b]) => [x, y, z, turnState(b, turns)]) : cells }
  }

  function flipClip (clip, axis) {
    const i = { x: 0, y: 1, z: 2 }[axis]
    const n = clip.size[i]
    return { size: clip.size.slice(), cells: clip.cells.map(c => { const d = c.slice(); d[i] = n - 1 - d[i]; d[3] = flipState(d[3], axis); return d }) }
  }

  // Pastes with the clipboard's min corner at `at`. air: also clear the empty cells of the box.
  function paste (world, clip, at, { air = false, label = 'Paste' } = {}) {
    checkSize(air ? clip.size[0] * clip.size[1] * clip.size[2] : clip.cells.length)
    return world.edit(label, w => {
      let n = 0
      if (air) {
        for (let x = 0; x < clip.size[0]; x++) for (let y = 0; y < clip.size[1]; y++) for (let z = 0; z < clip.size[2]; z++) if (w.set(at[0] + x, at[1] + y, at[2] + z, null)) n++
      }
      for (const [x, y, z, b] of clip.cells) if (w.set(at[0] + x, at[1] + y, at[2] + z, b)) n++
      return n
    })
  }

  function clearBox (world, a, b) { return box(world, a, b, null) }

  // Moves the blocks in the box by d = [dx,dy,dz]; what they leave behind becomes empty.
  function move (world, a, b, d) {
    const { lo } = boxOf(a, b)
    const clip = copy(world, a, b)
    return world.edit('Move', w => { clearBox(w, a, b); paste(w, clip, [lo[0] + d[0], lo[1] + d[1], lo[2] + d[2]]); return clip.cells.length })
  }

  // Repeats the box `count` times next to itself in direction dir (a unit vector), like //stack.
  function stack (world, a, b, dir, count) {
    const r = boxOf(a, b)
    const clip = copy(world, a, b)
    count = Math.max(1, Math.min(256, Math.round(count)))
    checkSize(clip.cells.length * count)
    return world.edit('Stack', w => {
      for (let i = 1; i <= count; i++) paste(w, clip, [0, 1, 2].map(k => r.lo[k] + dir[k] * clip.size[k] * i))
      return clip.cells.length * count
    })
  }

  // Turns or mirrors the blocks of the box in place (around the box's own corner).
  function transformInPlace (world, a, b, fn, label) {
    const { lo } = boxOf(a, b)
    const clip = fn(copy(world, a, b))
    world.edit(label, w => { clearBox(w, a, b); paste(w, clip, lo) })
    return { lo, hi: [0, 1, 2].map(i => lo[i] + clip.size[i] - 1) } // the new box (a turn swaps width and length)
  }

  // ---------------------------------------------------------------- import / export
  // Blueprint JSON as the bot reads it (src/buildfile.js): entries are single blocks
  // {x,y,z,block} or boxes {from,to,block[,hollow]}; later entries win; "air" removes.
  function loadBlueprint (world, doc) {
    if (Array.isArray(doc)) doc = { blocks: doc }
    if (!doc || !Array.isArray(doc.blocks)) throw new Error('This isn\'t a build file: it needs a "blocks" list')
    const triple = (v, what) => {
      if (Array.isArray(v) && v.length === 3 && v.every(Number.isInteger)) return v
      if (v && typeof v === 'object' && [v.x, v.y, v.z].every(Number.isInteger)) return [v.x, v.y, v.z]
      throw new Error(`${what} needs whole-number x, y, z`)
    }
    let cells = 0
    world.edit('Open', w => {
      doc.blocks.forEach((e, i) => {
        if (!e || typeof e !== 'object') throw new Error(`blocks[${i}] is not an entry`)
        if (typeof e.block !== 'string') throw new Error(`blocks[${i}] has no block name`)
        const block = normalise(e.block)
        if (e.from !== undefined || e.to !== undefined) {
          const a = triple(e.from, `blocks[${i}].from`); const b = triple(e.to, `blocks[${i}].to`)
          const r = boxOf(a, b); cells += volume(r); checkSize(cells)
          box(w, a, b, block, { hollow: !!e.hollow })
        } else {
          const [x, y, z] = triple(e, `blocks[${i}]`)
          w.set(x, y, z, block); cells++
        }
      })
    })
    return { name: typeof doc.name === 'string' ? doc.name : null, editor: doc.editor || null }
  }

  // Loads [[x,y,z,paletteIndex]...] + palette (what the server sends for schematics).
  function loadPacked (world, packed) {
    checkSize(packed.cells.length / 4)
    world.edit('Open', w => {
      const p = packed.palette.map(normalise); const c = packed.cells
      for (let i = 0; i < c.length; i += 4) w.set(c[i], c[i + 1], c[i + 2], p[c[i + 3]])
    })
  }

  // The world as blueprint JSON. The build is moved so its lowest north-west corner is 0,0,0
  // (that corner goes where you tell the bot to build). Same blocks next to each other are
  // merged into boxes, so files stay small.
  function toBlueprint (world, name = 'My build', extra = {}) {
    const bb = world.bounds()
    const entries = []
    if (bb) {
      const { lo, hi } = bb
      const W = hi[0] - lo[0] + 1; const H = hi[1] - lo[1] + 1; const L = hi[2] - lo[2] + 1
      // Distant blocks can span billions of empty positions. Visit only stored
      // cells when the merge pass would cost much more than the output.
      if (W * H * L > Math.max(1000000, world.count * 16)) {
        world.forEach((x, y, z, block) => entries.push({ x: x - lo[0], y: y - lo[1], z: z - lo[2], block }))
        return { name, ...extra, blocks: entries }
      }
      const done = new Uint8Array(W * H * L)
      const idx = (x, y, z) => (y * L + z) * W + x
      const at = (x, y, z) => world.get(lo[0] + x, lo[1] + y, lo[2] + z)
      for (let y = 0; y < H; y++) {
        for (let z = 0; z < L; z++) {
          for (let x = 0; x < W; x++) {
            if (done[idx(x, y, z)]) continue
            const b = at(x, y, z)
            if (b === undefined) continue
            const same = (xx, yy, zz) => !done[idx(xx, yy, zz)] && at(xx, yy, zz) === b
            let x2 = x; while (x2 + 1 < W && same(x2 + 1, y, z)) x2++
            let z2 = z
            grow: while (z2 + 1 < L) { for (let xx = x; xx <= x2; xx++) if (!same(xx, y, z2 + 1)) break grow; z2++ }
            let y2 = y
            up: while (y2 + 1 < H) { for (let zz = z; zz <= z2; zz++) for (let xx = x; xx <= x2; xx++) if (!same(xx, y2 + 1, zz)) break up; y2++ }
            for (let yy = y; yy <= y2; yy++) for (let zz = z; zz <= z2; zz++) for (let xx = x; xx <= x2; xx++) done[idx(xx, yy, zz)] = 1
            entries.push(x2 === x && y2 === y && z2 === z ? { x, y, z, block: b } : { from: [x, y, z], to: [x2, y2, z2], block: b })
          }
        }
      }
    }
    return { name, ...extra, blocks: entries }
  }

  // ---- .schem (Sponge schematic v2, what WorldEdit writes). Returns the NBT bytes, not gzipped yet.
  function toSchemNbt (world, { dataVersion = 5136 } = {}) {
    const bb = world.bounds()
    if (!bb) throw new Error('The build is empty')
    const { lo, hi } = bb
    const W = hi[0] - lo[0] + 1; const H = hi[1] - lo[1] + 1; const L = hi[2] - lo[2] + 1
    if (W > 32767 || H > 32767 || L > 32767) throw new Error('Too big for a schematic')
    if (W * H * L > 32000000) throw new Error('This schematic spans over 32 million cells. Export JSON or bring distant blocks closer together.')
    const palette = new Map([['minecraft:air', 0]])
    const data = []
    for (let y = 0; y < H; y++) {
      for (let z = 0; z < L; z++) {
        for (let x = 0; x < W; x++) {
          const b = world.get(lo[0] + x, lo[1] + y, lo[2] + z)
          const name = b === undefined ? 'minecraft:air' : 'minecraft:' + b
          let id = palette.get(name)
          if (id === undefined) { id = palette.size; palette.set(name, id) }
          let v = id
          while (v >= 0x80) { data.push((v & 0x7f) | 0x80); v >>>= 7 }
          data.push(v)
        }
      }
    }
    const w = new NbtWriter()
    w.begin(10, 'Schematic')
    w.int('Version', 2); w.int('DataVersion', dataVersion)
    w.short('Width', W); w.short('Height', H); w.short('Length', L)
    w.intArray('Offset', [0, 0, 0])
    w.int('PaletteMax', palette.size)
    w.begin(10, 'Palette'); for (const [n, i] of palette) w.int(n, i); w.end()
    w.byteArray('BlockData', data)
    w.begin(10, 'Metadata'); w.int('WEOffsetX', 0); w.int('WEOffsetY', 0); w.int('WEOffsetZ', 0); w.end()
    w.end()
    return w.bytes()
  }

  class NbtWriter {
    constructor () { this.buf = new Uint8Array(1024); this.n = 0 }
    room (k) { if (this.n + k > this.buf.length) { let s = this.buf.length * 2; while (s < this.n + k) s *= 2; const b = new Uint8Array(s); b.set(this.buf.subarray(0, this.n)); this.buf = b } }
    u8 (v) { this.room(1); this.buf[this.n++] = v & 0xff }
    u16 (v) { this.u8(v >> 8); this.u8(v) }
    i32 (v) { this.u8(v >>> 24); this.u8(v >>> 16); this.u8(v >>> 8); this.u8(v) }
    str (s) { const b = utf8(s); this.u16(b.length); this.room(b.length); this.buf.set(b, this.n); this.n += b.length }
    head (type, name) { this.u8(type); this.str(name) }
    begin (type, name) { this.head(type, name) }
    end () { this.u8(0) }
    int (name, v) { this.head(3, name); this.i32(v) }
    short (name, v) { this.head(2, name); this.u16(v) }
    intArray (name, a) { this.head(11, name); this.i32(a.length); for (const v of a) this.i32(v) }
    byteArray (name, a) { this.head(7, name); this.i32(a.length); this.room(a.length); this.buf.set(a, this.n); this.n += a.length }
    bytes () { return this.buf.slice(0, this.n) }
  }
  function utf8 (s) {
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(s)
    return Uint8Array.from(Buffer.from(s, 'utf8'))
  }

  // ---- 3D picking: walks the grid along a ray (Amanatides & Woo).
  // Returns { cell:[x,y,z], normal:[nx,ny,nz], dist } for the first block that solid(x,y,z) accepts, or null.
  function raycast (origin, dir, solid, maxDist = 600) {
    let x = Math.floor(origin[0]); let y = Math.floor(origin[1]); let z = Math.floor(origin[2])
    const step = dir.map(d => (d > 0 ? 1 : d < 0 ? -1 : 0))
    const tDelta = dir.map(d => (d !== 0 ? Math.abs(1 / d) : Infinity))
    const tMax = [0, 1, 2].map(i => {
      if (dir[i] === 0) return Infinity
      const c = [x, y, z][i]
      return (dir[i] > 0 ? (c + 1 - origin[i]) : (origin[i] - c)) * tDelta[i]
    })
    let normal = [0, 0, 0]; let t = 0
    for (let i = 0; i < 4000 && t <= maxDist; i++) {
      if (solid(x, y, z)) return { cell: [x, y, z], normal, dist: t }
      if (tMax[0] < tMax[1] && tMax[0] < tMax[2]) { x += step[0]; t = tMax[0]; tMax[0] += tDelta[0]; normal = [-step[0], 0, 0] } else if (tMax[1] < tMax[2]) { y += step[1]; t = tMax[1]; tMax[1] += tDelta[1]; normal = [0, -step[1], 0] } else { z += step[2]; t = tMax[2]; tMax[2] += tDelta[2]; normal = [0, 0, -step[2]] }
    }
    return null
  }

  return {
    LIMIT, MAX_OP, World, normalise, baseName, boxOf, volume, chunkKey, chunkOf, cellKey, fromCellKey,
    box, replace, hollow, lineCells, sphereCells, circleCells, cylinderCells, setCells, floodLayer, clearBox,
    copy, rotateClip, flipClip, paste, move, stack, transformInPlace, turnState, flipState,
    loadBlueprint, loadPacked, toBlueprint, toSchemNbt, raycast
  }
})
