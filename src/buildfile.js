'use strict'
const fs = require('fs')

// Normalises a block id: trims, lowercases the name part, drops "minecraft:".
// Block states like "oak_stairs[facing=north]" are kept as they are.
function normaliseBlock (raw) {
  if (typeof raw !== 'string' || !raw.trim()) throw new Error(`Bad block name: ${JSON.stringify(raw)}`)
  let s = raw.trim()
  if (s.startsWith('minecraft:')) s = s.slice('minecraft:'.length)
  const i = s.indexOf('[')
  const name = (i === -1 ? s : s.slice(0, i)).toLowerCase()
  const state = i === -1 ? '' : s.slice(i).replace(/\s+/g, '')
  return name + state
}

function baseName (block) {
  const i = block.indexOf('[')
  return i === -1 ? block : block.slice(0, i)
}

function toTriple (v, what) {
  if (Array.isArray(v) && v.length === 3 && v.every(Number.isInteger)) return v
  if (v && typeof v === 'object' && [v.x, v.y, v.z].every(Number.isInteger)) return [v.x, v.y, v.z]
  throw new Error(`${what} must be [x,y,z] or {x,y,z} with whole numbers, got ${JSON.stringify(v)}`)
}

/**
 * Reads a build file and returns { name, origin, blocks: Map("x,y,z" -> block) }
 * with coordinates RELATIVE to the origin. Later entries win over earlier ones,
 * so you can fill a box and then carve "air" out of it.
 *
 * Entry kinds:
 *   { "x":0, "y":0, "z":0, "block":"stone" }               single block
 *   { "from":[0,0,0], "to":[4,3,4], "block":"oak_planks" } solid box
 *   { "from":..., "to":..., "block":"glass", "hollow":true } box shell only
 */
function parseBuild (data) {
  const doc = Array.isArray(data) ? { blocks: data } : data
  if (!doc || !Array.isArray(doc.blocks)) throw new Error('Build file needs a "blocks" array (or be an array itself)')
  const blocks = new Map()
  let cells = 0
  doc.blocks.forEach((e, idx) => {
    const where = `blocks[${idx}]`
    if (!e || typeof e !== 'object') throw new Error(`${where} is not an object`)
    const block = normaliseBlock(e.block)
    if (e.from !== undefined || e.to !== undefined) {
      const a = toTriple(e.from, `${where}.from`)
      const b = toTriple(e.to, `${where}.to`)
      const lo = a.map((v, i) => Math.min(v, b[i]))
      const hi = a.map((v, i) => Math.max(v, b[i]))
      const vol = (hi[0] - lo[0] + 1) * (hi[1] - lo[1] + 1) * (hi[2] - lo[2] + 1)
      cells += vol
      if (cells > 5_000_000) throw new Error('Build is over 5 million blocks, that is too big for v1')
      for (let x = lo[0]; x <= hi[0]; x++) {
        for (let y = lo[1]; y <= hi[1]; y++) {
          for (let z = lo[2]; z <= hi[2]; z++) {
            if (e.hollow) {
              const edge = x === lo[0] || x === hi[0] || y === lo[1] || y === hi[1] || z === lo[2] || z === hi[2]
              if (!edge) continue
            }
            blocks.set(`${x},${y},${z}`, block)
          }
        }
      }
    } else {
      const [x, y, z] = toTriple(e, where)
      blocks.set(`${x},${y},${z}`, block)
    }
  })
  return {
    name: doc.name || 'build',
    origin: doc.origin !== undefined ? toTriple(doc.origin, 'origin') : null,
    blocks
  }
}

function loadBuildFile (file) {
  let data
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (err) {
    throw new Error(`Could not read build file ${file}: ${err.message}`)
  }
  return parseBuild(data)
}

// Shifts relative positions by the origin -> Map("x,y,z" absolute -> block)
function applyOrigin (blocks, origin) {
  const [ox, oy, oz] = origin
  const out = new Map()
  for (const [k, b] of blocks) {
    const [x, y, z] = k.split(',').map(Number)
    out.set(`${x + ox},${y + oy},${z + oz}`, b)
  }
  return out
}

function parseOriginArg (s) {
  if (s == null) return null
  if (s.startsWith('@')) return { player: s.slice(1) }
  const parts = s.split(',').map(p => p.trim())
  if (parts.length !== 3 || !parts.every(p => /^-?\d+$/.test(p))) {
    throw new Error(`--origin must look like 100,64,-20 or @PlayerName, got "${s}"`)
  }
  return parts.map(Number)
}

function parseLayersArg (s) {
  const one = /^\s*(\d+)\s*$/.exec(s) // "-80" means "up to 80", not layer -80
  if (one) return [Number(one[1]), Number(one[1])]
  const m = /^\s*(-?\d+)?\s*(?:\.\.|:|-)\s*(-?\d+)?\s*$/.exec(s)
  if (!m || (m[1] === undefined && m[2] === undefined)) throw new Error(`--layers must look like 26-80 (from-to), 26- (from 26 up), -80 (up to 80) or 40 (one layer), got "${s}"`)
  return [m[1] === undefined ? -Infinity : Number(m[1]), m[2] === undefined ? Infinity : Number(m[2])]
}

/**
 * Keeps only some layers of a build. Layer numbers are the file's own y values
 * (for a schematic, 0 = its bottom layer).
 *   cutBelow n  -> drop layers below n        (keep n and up)
 *   cutAbove n  -> drop layers above n        (keep n and down)
 *   layers [a,b] -> keep a..b (inclusive)
 * All of them combine (the tightest range wins).
 * Shift: the kept part is moved down so that layer `cutBelow` sits at the
 * origin. Without --cut-below, the start of --layers is used. --cut-above never
 * moves anything. So building a schematic in slices with the same --cut-below
 * and --origin lines every slice up.
 */
function sliceLayers (blocks, { cutBelow, cutAbove, layers } = {}) {
  let lo = -Infinity; let hi = Infinity
  if (cutBelow !== undefined) lo = Math.max(lo, cutBelow)
  if (cutAbove !== undefined) hi = Math.min(hi, cutAbove)
  if (layers) { lo = Math.max(lo, layers[0]); hi = Math.min(hi, layers[1]) }
  if (lo > hi) throw new Error(`No layers left: the range works out to ${lo}..${hi}`)
  const shift = cutBelow !== undefined ? cutBelow : (layers && Number.isFinite(layers[0]) ? layers[0] : 0)
  const out = new Map()
  for (const [k, b] of blocks) {
    const a = k.indexOf(','); const c = k.lastIndexOf(',')
    const y = Number(k.slice(a + 1, c))
    if (y < lo || y > hi) continue
    out.set(`${k.slice(0, a)},${y - shift},${k.slice(c + 1)}`, b)
  }
  return { blocks: out, lo, hi, shift }
}

module.exports = { sliceLayers, parseLayersArg, parseBuild, loadBuildFile, applyOrigin, normaliseBlock, baseName, parseOriginArg }
