'use strict'
// Reads schematic files into our blueprint shape: Map("x,y,z" relative -> block state string).
//   .schem      Sponge format v1/v2/v3 (WorldEdit, FAWE, Amulet...)
//   .litematic  Litematica (all regions merged)
//   .schematic  old MCEdit / WorldEdit format from before 1.13 (block ids get mapped to modern names)
// Block entity contents (chest items, sign text) are not copied.
const fs = require('fs')
const path = require('path')
const { readNbt } = require('./nbt')
const { normaliseBlock } = require('./buildfile')

const AIRS = new Set(['air', 'cave_air', 'void_air', 'structure_void'])

function key (x, y, z) { return `${x},${y},${z}` }

// Sponge stores block indexes as unsigned varints in a byte array.
function readVarints (bytes, count) {
  const out = new Array(count)
  let i = 0; let n = 0
  while (n < count) {
    let value = 0; let shift = 0; let b
    do {
      if (i >= bytes.length) throw new Error('Block data ended early, the file looks damaged')
      b = bytes[i++] & 0xff
      value |= (b & 0x7f) << shift
      shift += 7
    } while (b & 0x80)
    out[n++] = value
  }
  return out
}

// Each reader turns the NBT into regions: { palette, min, sx, sy, sz, each(cb) },
// where each(cb) calls cb(x, y, z, paletteIndex) for every cell of the region
// (x, y, z inside the region). Loading into a Map and counting blocks (for the
// survival material list) both use them, so there's one decoder per format.

function spongeRegions (root) {
  // v3 wraps everything in a "Schematic" compound; v1/v2 have it at the top.
  const s = root.Schematic || root
  const W = s.Width; const H = s.Height; const L = s.Length
  if (![W, H, L].every(Number.isInteger)) throw new Error('Not a Sponge schematic (no Width/Height/Length)')
  const container = s.Blocks || s // v3: Blocks.{Palette,Data}; v2: Palette + BlockData
  const palette = container.Palette
  const data = container.Data || s.BlockData
  if (!palette || !data) throw new Error('Schematic has no block palette/data')
  const names = []
  for (const [state, idx] of Object.entries(palette)) names[idx] = state
  // Decode the varints as we go (cells are stored x fastest, then z, then y),
  // so huge schematics don't need a giant array in memory.
  const each = (cb) => {
    const total = W * H * L
    let i = 0; let x = 0; let y = 0; let z = 0
    for (let n = 0; n < total; n++) {
      let v = 0; let shift = 0; let b
      do {
        if (i >= data.length) throw new Error(`block data ends early (${n} of ${total} blocks), the file looks damaged or cut off`)
        b = data[i++]
        v |= (b & 0x7f) << shift
        shift += 7
      } while (b & 0x80)
      cb(x, y, z, v)
      if (++x === W) { x = 0; if (++z === L) { z = 0; y++ } }
    }
  }
  return { format: `Sponge .schem v${s.Version || '?'}`, size: [W, H, L], regions: [{ palette: names, min: { x: 0, y: 0, z: 0 }, sx: W, sy: H, sz: L, each }] }
}

function litematicRegions (root) {
  const regions = root.Regions
  if (!regions) throw new Error('Not a Litematica file (no Regions)')
  const parts = []
  for (const [, r] of Object.entries(regions)) {
    const pos = r.Position; const size = r.Size
    const sx = Math.abs(size.x); const sy = Math.abs(size.y); const sz = Math.abs(size.z)
    // Negative sizes mean the region extends the other way from Position.
    const min = {
      x: pos.x + (size.x < 0 ? size.x + 1 : 0),
      y: pos.y + (size.y < 0 ? size.y + 1 : 0),
      z: pos.z + (size.z < 0 ? size.z + 1 : 0)
    }
    const palette = r.BlockStatePalette.map(p => {
      const props = p.Properties ? Object.entries(p.Properties).map(([k, v]) => `${k}=${v}`).join(',') : ''
      return props ? `${p.Name}[${props}]` : p.Name
    })
    const bits = Math.max(2, Math.ceil(Math.log2(palette.length)))
    // The longs are one bit stream, lowest bit first. Seen as 32-bit words
    // (low half, then high half of each long) it's the same stream, which
    // plain number maths can read much faster than BigInt.
    const words = toWords(r.BlockStates)
    const each = (cb) => {
      const total = sx * sy * sz
      const mask = bits === 32 ? 0xffffffff : (2 ** bits) - 1
      let x = 0; let y = 0; let z = 0
      for (let i = 0; i < total; i++) {
        const start = i * bits
        const w = Math.floor(start / 32); const off = start - w * 32
        let v = words[w] >>> off
        if (off + bits > 32) v = (v | (words[w + 1] << (32 - off))) >>> 0
        cb(x, y, z, (v & mask) >>> 0)
        if (++x === sx) { x = 0; if (++z === sz) { z = 0; y++ } }
      }
    }
    parts.push({ palette, min, sx, sy, sz, each })
  }
  // Shift so the lowest corner of all regions is 0,0,0.
  const lo = ['x', 'y', 'z'].map(a => Math.min(...parts.map(p => p.min[a])))
  let hi = [0, 0, 0]
  for (const p of parts) {
    p.min = { x: p.min.x - lo[0], y: p.min.y - lo[1], z: p.min.z - lo[2] }
    hi = hi.map((h, k) => Math.max(h, [p.min.x, p.min.y, p.min.z][k] + [p.sx, p.sy, p.sz][k]))
  }
  return { format: `Litematica (${parts.length} region${parts.length === 1 ? '' : 's'})`, size: hi, regions: parts }
}

// Long array (BigUint64Array, or an array of BigInt / numbers) -> Uint32Array: low, high, low, high...
function toWords (longs) {
  const n = longs.length
  const out = new Uint32Array(n * 2)
  if (longs instanceof BigUint64Array || longs instanceof BigInt64Array) {
    for (let i = 0; i < n; i++) { const v = longs[i]; out[2 * i] = Number(v & 0xffffffffn); out[2 * i + 1] = Number((v >> 32n) & 0xffffffffn) }
    return out
  }
  for (let i = 0; i < n; i++) {
    const v = BigInt.asUintN(64, BigInt(longs[i]))
    out[2 * i] = Number(v & 0xffffffffn); out[2 * i + 1] = Number(v >> 32n)
  }
  return out
}

function legacyRegions (root) {
  const W = root.Width; const H = root.Height; const L = root.Length
  if (!root.Blocks || !root.Data) throw new Error('Not a legacy MCEdit schematic')
  if (root.Materials && root.Materials !== 'Alpha') throw new Error(`Unsupported legacy material set "${root.Materials}" (only Alpha/Java)`)
  const legacy = require('minecraft-data/minecraft-data/data/pc/common/legacy.json').blocks
  const unknown = new Set()
  const add4 = root.AddBlocks
  // Old ids become palette entries as they are met; unknown ones map to undefined.
  const palette = []; const index = new Map()
  const each = (cb) => {
    for (let y = 0; y < H; y++) {
      for (let z = 0; z < L; z++) {
        for (let x = 0; x < W; x++) {
          const i = x + z * W + y * W * L
          let id = root.Blocks[i] & 0xff
          // WorldEdit layout: even index = low nibble, odd = high nibble
          if (add4 && (i >> 1) < add4.length) id |= ((add4[i >> 1] >> ((i & 1) ? 4 : 0)) & 0x0f) << 8
          const meta = root.Data[i] & 0x0f
          const code = id * 16 + meta
          let idx = index.get(code)
          if (idx === undefined) {
            const name = legacy[`${id}:${meta}`] || legacy[`${id}:0`]
            if (!name) unknown.add(`${id}:${meta}`)
            idx = palette.length; palette.push(name); index.set(code, idx)
          }
          cb(x, y, z, idx)
        }
      }
    }
  }
  return { format: 'legacy MCEdit .schematic', size: [W, H, L], regions: [{ palette, dynamic: true, min: { x: 0, y: 0, z: 0 }, sx: W, sy: H, sz: L, each }], unknown }
}

function add (blocks, x, y, z, raw, opts) {
  const block = normaliseBlock(raw)
  const base = block.replace(/\[.*/, '')
  if (AIRS.has(base)) {
    if (!opts.withAir || base === 'structure_void') return
    blocks.set(key(x, y, z), 'air')
    return
  }
  blocks.set(key(x, y, z), block)
}

function readRoot (file) {
  const buf = fs.readFileSync(file)
  if (buf.length < 8) throw new Error(`${file} is empty or far too small to be a schematic`)
  const head = buf.subarray(0, 64).toString('latin1').toLowerCase()
  if (head.includes('<html') || head.includes('<!doctype')) throw new Error(`${file} is a web page, not a schematic. The download probably went to a page instead of the file; try the download button again.`)
  if (buf[0] === 0x50 && buf[1] === 0x4b) throw new Error(`${file} is a zip archive. Unzip it first and use the .schem/.litematic/.schematic inside.`)
  try {
    return readNbt(buf).value
  } catch (err) {
    throw new Error(`Could not read ${file}: ${err.message}`)
  }
}

function regionsFor (file) {
  const root = readRoot(file)
  const ext = path.extname(file).toLowerCase()
  if (ext === '.litematic' || root.Regions) return litematicRegions(root)
  if (root.Schematic || root.Palette || root.BlockData) return spongeRegions(root)
  if (root.Blocks && root.Data) return legacyRegions(root)
  throw new Error('Unknown schematic layout (supported: .schem, .litematic, .schematic)')
}

async function loadSchematic (file, opts = {}) {
  const sch = regionsFor(file)
  const blocks = new Map()
  for (const r of sch.regions) {
    if (r.dynamic) r.each(() => {}) // legacy: read once to find the palette
    // Air (when not wanted) is skipped before anything else, it's most of a big file.
    const skip = r.palette.map(n => { if (n === undefined) return true; const b = normaliseBlock(n).replace(/\[.*/, ''); return AIRS.has(b) && (!opts.withAir || b === 'structure_void') })
    const ox = r.min.x; const oy = r.min.y; const oz = r.min.z
    r.each((x, y, z, v) => {
      if (v >= skip.length || skip[v]) return
      add(blocks, ox + x, oy + y, oz + z, r.palette[v], opts)
    })
  }
  const res = { blocks, size: sch.size, format: sch.format }
  if (sch.unknown) res.unknown = [...sch.unknown]
  res.name = path.basename(file, path.extname(file))
  return res
}

/**
 * Counts the blocks of a schematic without keeping them, so it works for files
 * with hundreds of millions of cells. Returns
 *   { format, size, name, unknown, layers: Map(y -> Map(block state -> count)) }
 * y is the file's own layer (0 = bottom, like loadSchematic). Air and
 * structure voids are counted too (as "air"); leave them out if not wanted.
 * onProgress(fraction) is called now and then.
 */
function countSchematic (file, { onProgress = null } = {}) {
  const sch = regionsFor(file)
  const totalCells = sch.regions.reduce((t, r) => t + r.sx * r.sy * r.sz, 0)
  const layers = new Map()
  let done = 0
  for (const r of sch.regions) {
    if (r.dynamic) r.each(() => {}) // legacy files find their palette while reading: read once to fill it
    const P = r.palette.length + 1
    // per region: counts[y * P + paletteIndex], cheap and flat
    const counts = new Float64Array(r.sy * P)
    let seen = 0; let lastY = -1
    r.each((x, y, z, v) => {
      counts[y * P + (v < P - 1 ? v : P - 1)]++
      if (onProgress && y !== lastY) { lastY = y; onProgress((done + seen) / totalCells) }
      seen++
    })
    done += r.sx * r.sy * r.sz
    const names = r.palette.map(n => {
      if (n === undefined) return null
      const b = normaliseBlock(n)
      return AIRS.has(b.replace(/\[.*/, '')) ? 'air' : b
    })
    for (let y = 0; y < r.sy; y++) {
      let layer = null
      for (let v = 0; v < P - 1; v++) {
        const c = counts[y * P + v]
        if (!c || !names[v]) continue
        if (!layer) { layer = layers.get(r.min.y + y); if (!layer) { layer = new Map(); layers.set(r.min.y + y, layer) } }
        layer.set(names[v], (layer.get(names[v]) || 0) + c)
      }
    }
  }
  if (onProgress) onProgress(1)
  return { format: sch.format, size: sch.size, name: path.basename(file, path.extname(file)), unknown: sch.unknown ? [...sch.unknown] : [], layers, cells: totalCells }
}

const SCHEMATIC_EXT = new Set(['.schem', '.schematic', '.litematic'])
const isSchematic = f => SCHEMATIC_EXT.has(path.extname(f).toLowerCase())

// Map -> compact blueprint JSON (runs along x of the same block become one box)
function toBlueprint (name, blocks) {
  const entries = []
  const done = new Set()
  const keys = [...blocks.keys()].map(k => k.split(',').map(Number)).sort((a, b) => a[1] - b[1] || a[2] - b[2] || a[0] - b[0])
  for (const [x, y, z] of keys) {
    const k = key(x, y, z)
    if (done.has(k)) continue
    const b = blocks.get(k)
    let x2 = x
    while (blocks.get(key(x2 + 1, y, z)) === b && !done.has(key(x2 + 1, y, z))) { x2++; done.add(key(x2, y, z)) }
    done.add(k)
    entries.push(x2 === x ? { x, y, z, block: b } : { from: [x, y, z], to: [x2, y, z], block: b })
  }
  return { name, blocks: entries }
}

module.exports = { loadSchematic, countSchematic, isSchematic, toBlueprint, readVarints }
