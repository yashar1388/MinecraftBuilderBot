'use strict'
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const zlib = require('zlib')
const nbt = require('prismarine-nbt')
const { loadSchematic, toBlueprint } = require('../src/schematic')
const { parseBuild } = require('../src/buildfile')

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcb-'))
const write = (name, tag) => { const f = path.join(tmp, name); fs.writeFileSync(f, zlib.gzipSync(nbt.writeUncompressed(tag, 'big'))); return f }

function varints (nums) {
  const out = []
  for (let v of nums) { do { let b = v & 0x7f; v >>>= 7; if (v) b |= 0x80; out.push(b > 127 ? b - 256 : b) } while (v) }
  return out
}

// A 3x2x2 test object (x*y*z). Index order: x + z*W + y*W*L
const W = 3; const H = 2; const L = 2
const expected = {}
function cell (x, y, z) {
  if (y === 0) return 'minecraft:stone'
  if (x === 1 && z === 1) return 'minecraft:oak_stairs[facing=east,half=bottom]'
  return 'minecraft:air'
}
const palNames = ['minecraft:air', 'minecraft:stone', 'minecraft:oak_stairs[facing=east,half=bottom]']
for (let i = 0; i < 200; i++) palNames.push(`minecraft:filler_${i}`) // big palette -> multi-byte varints
const order = []
for (let y = 0; y < H; y++) for (let z = 0; z < L; z++) for (let x = 0; x < W; x++) {
  order.push(palNames.indexOf(cell(x, y, z)))
  const b = cell(x, y, z).replace('minecraft:', '')
  if (b !== 'air') expected[`${x},${y},${z}`] = b
}
// put a high palette index in so varints are really multi-byte
palNames[202 - 0] = 'minecraft:gold_block'
order[order.length - 1] = 202
expected[`${W - 1},${H - 1},${L - 1}`] = 'gold_block'
const palette = {}
palNames.forEach((n, i) => { palette[n] = nbt.int(i) })

test('Sponge v2 .schem', async () => {
  const f = write('a.schem', nbt.comp({
    Version: nbt.int(2), Width: nbt.short(W), Height: nbt.short(H), Length: nbt.short(L),
    Palette: nbt.comp(palette), PaletteMax: nbt.int(palNames.length), BlockData: nbt.byteArray(varints(order))
  }, 'Schematic'))
  const s = await loadSchematic(f)
  assert.deepStrictEqual(Object.fromEntries(s.blocks), expected)
})

test('Sponge v3 .schem', async () => {
  const f = write('b.schem', nbt.comp({
    Schematic: nbt.comp({
      Version: nbt.int(3), Width: nbt.short(W), Height: nbt.short(H), Length: nbt.short(L),
      Blocks: nbt.comp({ Palette: nbt.comp(palette), Data: nbt.byteArray(varints(order)) })
    })
  }))
  const s = await loadSchematic(f)
  assert.deepStrictEqual(Object.fromEntries(s.blocks), expected)
  const withAir = await loadSchematic(f, { withAir: true })
  assert.strictEqual(withAir.blocks.size, W * H * L)
})

// Encoder written bit by bit (independent of the BigInt decoder).
function packBits (values, bits) {
  const totalBits = values.length * bits
  const bitsArr = new Array(Math.ceil(totalBits / 64) * 64).fill(0)
  values.forEach((v, i) => { for (let b = 0; b < bits; b++) bitsArr[i * bits + b] = (v >> b) & 1 })
  const longs = []
  for (let l = 0; l < bitsArr.length / 64; l++) {
    let hi = 0; let lo = 0
    for (let b = 0; b < 32; b++) lo |= bitsArr[l * 64 + b] << b
    for (let b = 0; b < 32; b++) hi |= bitsArr[l * 64 + 32 + b] << b
    longs.push([hi | 0, lo | 0])
  }
  return longs
}

test('Litematica .litematic with two regions and a negative size', async () => {
  // Region A: 3 wide, 1 tall, 1 deep, 5 palette entries (3 bits -> values cross long boundaries with enough cells)
  const pal = ['air', 'stone', 'oak_log', 'glass', 'oak_stairs'].map(n => n === 'oak_stairs'
    ? nbt.comp({ Name: nbt.string('minecraft:oak_stairs'), Properties: nbt.comp({ facing: nbt.string('north'), half: nbt.string('top') }) })
    : nbt.comp({ Name: nbt.string('minecraft:' + n) }))
  const sx = 25; const vals = []
  for (let i = 0; i < sx; i++) vals.push(1 + (i % 4)) // 25*3 = 75 bits, crosses a long
  const regionA = nbt.comp({
    Position: nbt.comp({ x: nbt.int(0), y: nbt.int(0), z: nbt.int(0) }),
    Size: nbt.comp({ x: nbt.int(sx), y: nbt.int(1), z: nbt.int(1) }),
    BlockStatePalette: nbt.list(nbt.comp(pal.map(p => p.value))),
    BlockStates: nbt.longArray(packBits(vals, 3))
  })
  // Region B: Size x = -2 means it spans x = -1..0 from Position x=0, at y=1
  const regionB = nbt.comp({
    Position: nbt.comp({ x: nbt.int(0), y: nbt.int(1), z: nbt.int(0) }),
    Size: nbt.comp({ x: nbt.int(-2), y: nbt.int(1), z: nbt.int(1) }),
    BlockStatePalette: nbt.list(nbt.comp([pal[0].value, pal[3].value])),
    BlockStates: nbt.longArray(packBits([1, 0], 2))
  })
  const f = write('c.litematic', nbt.comp({ Version: nbt.int(6), Regions: nbt.comp({ A: regionA, B: regionB }) }))
  const s = await loadSchematic(f)
  // lowest x is -1, so everything shifts +1 in x
  const names = ['air', 'stone', 'oak_log', 'glass', 'oak_stairs[facing=north,half=top]']
  for (let i = 0; i < sx; i++) assert.strictEqual(s.blocks.get(`${i + 1},0,0`), names[vals[i]], 'cell ' + i)
  assert.strictEqual(s.blocks.get('0,1,0'), 'glass') // B's first cell is its min corner x=-1
  assert.strictEqual(s.blocks.get('1,1,0'), undefined) // air skipped
})

test('legacy .schematic maps old ids', async () => {
  const f = write('d.schematic', nbt.comp({
    Width: nbt.short(2), Height: nbt.short(1), Length: nbt.short(1), Materials: nbt.string('Alpha'),
    Blocks: nbt.byteArray([35, 53]), Data: nbt.byteArray([14, 0])
  }, 'Schematic'))
  const s = await loadSchematic(f)
  assert.strictEqual(s.blocks.get('0,0,0'), 'red_wool')
  assert.match(s.blocks.get('1,0,0'), /^oak_stairs\[/)
})

test('toBlueprint round-trips', async () => {
  const m = new Map([['0,0,0', 'stone'], ['1,0,0', 'stone'], ['2,0,0', 'dirt'], ['0,1,0', 'stone']])
  const bp = toBlueprint('x', m)
  assert.ok(bp.blocks.length < 4)
  assert.deepStrictEqual(new Map([...parseBuild(JSON.parse(JSON.stringify(bp))).blocks].sort()), new Map([...m].sort()))
})

test('reads block data bigger than 16 MB', async () => {
  const W2 = 260; const H2 = 256; const L2 = 256 // 17M cells > protodef's default 0xffffff limit
  const data = Buffer.alloc(W2 * H2 * L2) // all palette index 0 (air)
  data[data.length - 1] = 1 // top corner is stone
  const f = path.join(tmp, 'big.schem')
  fs.writeFileSync(f, zlib.gzipSync(nbt.writeUncompressed(nbt.comp({
    Version: nbt.int(2), Width: nbt.short(W2), Height: nbt.short(H2), Length: nbt.short(L2),
    Palette: nbt.comp({ 'minecraft:air': nbt.int(0), 'minecraft:stone': nbt.int(1) }),
    BlockData: nbt.byteArray([...data].map(b => b))
  }, 'Schematic'), 'big')))
  const s = await loadSchematic(f)
  assert.deepStrictEqual(Object.fromEntries(s.blocks), { [`${W2 - 1},${H2 - 1},${L2 - 1}`]: 'stone' })
})

test('clear errors for files that are not schematics', async () => {
  const html = path.join(tmp, 'page.schem'); fs.writeFileSync(html, '<!DOCTYPE html><html><body>download</body></html>')
  await assert.rejects(loadSchematic(html), /web page/)
  const good = fs.readFileSync(path.join(tmp, 'a.schem'))
  const cut = path.join(tmp, 'cut.schem'); fs.writeFileSync(cut, zlib.gunzipSync(good).subarray(0, 60))
  await assert.rejects(loadSchematic(cut), /ends early|cut off/)
})

// countSchematic must agree with loadSchematic, layer by layer, for every format.
test('countSchematic counts the same blocks as loadSchematic', async () => {
  const { countSchematic } = require('../src/schematic')
  const files = fs.readdirSync(tmp).filter(n => /\.(schem|litematic|schematic)$/.test(n) && n !== 'big.schem')
  assert.ok(files.length >= 3, 'earlier tests wrote the sample files')
  for (const n of files) {
    const f = path.join(tmp, n)
    let loaded
    try { loaded = await loadSchematic(f) } catch { continue } // the deliberately broken files
    const want = new Map()
    for (const [k, b] of loaded.blocks) {
      const y = Number(k.split(',')[1])
      const m = want.get(y) || new Map(); m.set(b, (m.get(b) || 0) + 1); want.set(y, m)
    }
    const seen = []
    const c = countSchematic(f, { onProgress: p => seen.push(p) })
    const got = new Map()
    for (const [y, m] of c.layers) { const mm = new Map([...m].filter(([b]) => b !== 'air')); if (mm.size) got.set(y, mm) }
    assert.deepStrictEqual(got, want, n)
    assert.deepStrictEqual(c.size, loaded.size, n)
    assert.strictEqual(seen[seen.length - 1], 1, n)
  }
})
