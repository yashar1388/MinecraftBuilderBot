'use strict'
// The survival material list for blueprints and schematics (mcbuild materials, /api/materials).
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const zlib = require('zlib')
const { execFileSync } = require('child_process')
const nbt = require('prismarine-nbt')
const { materialsForFile, roughScaffold } = require('../src/survival/report')
const { billFromCounts, billOfMaterials } = require('../src/survival/materials')

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcb-mat-'))
const CLI = path.join(__dirname, '..', 'src', 'cli.js')

// A small Sponge schematic from a function (x, y, z) -> block state.
function schem (name, W, H, L, cell) {
  const pal = []; const data = []
  for (let y = 0; y < H; y++) for (let z = 0; z < L; z++) for (let x = 0; x < W; x++) {
    const s = 'minecraft:' + cell(x, y, z)
    let i = pal.indexOf(s); if (i < 0) { i = pal.length; pal.push(s) }
    data.push(i) // palettes here stay under 128 entries: one byte each
  }
  const palette = {}; pal.forEach((s, i) => { palette[s] = nbt.int(i) })
  const f = path.join(tmp, name)
  fs.writeFileSync(f, zlib.gzipSync(nbt.writeUncompressed(nbt.comp({
    Version: nbt.int(2), Width: nbt.short(W), Height: nbt.short(H), Length: nbt.short(L),
    Palette: nbt.comp(palette), BlockData: nbt.byteArray(data)
  }, 'Schematic'), 'big')))
  return f
}

// 4x6x3: stone floor (y0), planks walls (y1-3), double slabs (y4), and odd blocks
const house = schem('house.schem', 4, 6, 3, (x, y, z) => {
  if (y === 0) return 'stone'
  if (y === 1 && x === 0 && z === 0) return 'oak_door[facing=north,half=lower,hinge=left,open=false,powered=false]'
  if (y === 2 && x === 0 && z === 0) return 'oak_door[facing=north,half=upper,hinge=left,open=false,powered=false]'
  if (y === 1 && x === 1 && z === 1) return 'red_bed[facing=east,part=foot,occupied=false]'
  if (y === 1 && x === 2 && z === 1) return 'red_bed[facing=east,part=head,occupied=false]'
  if (y === 1 && x === 3 && z === 2) return 'water[level=0]'
  if (y === 2 && x === 1 && z === 1) return 'red_wall_banner[facing=south]'
  if (y === 1 && x === 3 && z === 0) return 'wheat[age=7]'
  if (y === 5 && x === 0 && z === 0) return 'bedrock'
  if (y >= 1 && y <= 3 && (x === 0 || x === 3 || z === 0 || z === 2)) return 'oak_planks'
  if (y === 4) return 'stone_slab[type=double,waterlogged=false]'
  return 'air'
})

test('schematic material list: items, odd blocks, scaffolding, trips', async () => {
  const r = await materialsForFile(house, {})
  const n = Object.fromEntries(r.items.map(i => [i.item, i.count]))
  assert.strictEqual(n.stone, 12)
  assert.strictEqual(n.stone_slab, 24, 'a double slab is two slabs')
  assert.strictEqual(n.oak_door, 1, 'the top half comes with the bottom half')
  assert.strictEqual(n.red_bed, 1, 'bed head comes with the foot')
  assert.strictEqual(n.red_banner, 1, 'wall banner -> banner item')
  assert.strictEqual(n.wheat_seeds, 1, 'crops -> seeds')
  assert.strictEqual(r.auto, 2)
  const water = r.unsupported.find(u => u.block === 'water')
  assert.ok(water && water.count === 1 && /bucket/.test(water.needs))
  assert.ok(r.unsupported.find(u => u.block === 'bedrock' && /survival/.test(u.reason)))
  // sorted by amount, biggest first
  for (let i = 1; i < r.items.length; i++) assert.ok(r.items[i - 1].count >= r.items[i].count)
  const bed = r.items.find(i => i.item === 'red_bed')
  assert.strictEqual(bed.stackSize, 1)
  assert.strictEqual(r.file.fileSize.join(','), '4,6,3')
  assert.strictEqual(r.scaffold.how, 'planned', 'small builds get the real pillar plan')
  assert.ok(r.trips >= 1)
})

test('layers and --with-air are honoured, the same way as the build', async () => {
  const top = await materialsForFile(house, { cutBelow: 4 })
  assert.deepStrictEqual(top.items.map(i => i.item), ['stone_slab'])
  const mid = await materialsForFile(house, { layers: [1, 3] })
  assert.ok(!mid.items.some(i => i.item === 'stone' || i.item === 'stone_slab'))
  const low = await materialsForFile(house, { cutAbove: 0 })
  assert.deepStrictEqual(low.items.map(i => [i.item, i.count]), [['stone', 12]])
  const air = await materialsForFile(house, { withAir: true })
  assert.ok(air.air > 0)
  assert.deepStrictEqual(air.items, (await materialsForFile(house, {})).items, 'air needs no item')
  await assert.rejects(materialsForFile(house, { cutBelow: 40 }), /no blocks/)
})

test('blueprint JSON and the dry run agree with the count', async () => {
  const file = path.join(__dirname, '..', 'examples', 'medieval-house.json')
  const r = await materialsForFile(file, {})
  const out = execFileSync(process.execPath, [CLI, 'build', file, '--mode', 'survival', '--dry-run'], { encoding: 'utf8' })
  const line = /^Materials: (.*)$/m.exec(out)[1]
  assert.strictEqual(line, r.items.map(i => `${i.count} ${i.name}`).join(', '))
})

test('big builds get a rough pillar guess instead of a plan', async () => {
  assert.deepStrictEqual(roughScaffold(3).peak, 0)
  assert.deepStrictEqual(roughScaffold(30).peak, 26)
  assert.deepStrictEqual(roughScaffold(400).peak, 64)
  const r = await materialsForFile(house, { planLimit: 1 })
  assert.strictEqual(r.scaffold.how, 'rough')
})

test('billFromCounts matches billOfMaterials', () => {
  const blocks = new Map([['0,0,0', 'stone'], ['1,0,0', 'stone'], ['2,0,0', 'oak_slab[type=double]'], ['3,0,0', 'lava'], ['4,0,0', 'candle[candles=3,lit=false]']])
  const counts = new Map(); for (const s of blocks.values()) counts.set(s, (counts.get(s) || 0) + 1)
  const a = billOfMaterials(blocks); const b = billFromCounts(counts)
  assert.deepStrictEqual([...a.items], [...b.items])
  assert.strictEqual(a.placements, b.placements)
  assert.strictEqual(b.multiCount, 1)
  assert.strictEqual(b.unsupported.get('lava').count, 1)
})

test('mcbuild materials --json prints progress and a report, and copes with a large schematic', () => {
  // 300 x 200 x 300 = 18 million cells, mostly air: counted without loading every block
  const W = 300; const H = 200; const L = 300
  const data = Buffer.alloc(W * H * L)
  for (let i = 0; i < W * L; i++) data[i] = 1 // stone floor
  for (let i = W * L * 50; i < W * L * 51; i += 7) data[i] = 2 // some glass at y=50
  const f = path.join(tmp, 'large.schem')
  fs.writeFileSync(f, zlib.gzipSync(nbt.writeUncompressed(nbt.comp({
    Version: nbt.int(2), Width: nbt.short(W), Height: nbt.short(H), Length: nbt.short(L),
    Palette: nbt.comp({ 'minecraft:air': nbt.int(0), 'minecraft:stone': nbt.int(1), 'minecraft:glass': nbt.int(2) }),
    BlockData: nbt.byteArray([...data])
  }, 'Schematic'), 'big')))
  const res = require('child_process').spawnSync(process.execPath, [CLI, 'materials', f, '--json', '--cut-below', '1'], { encoding: 'utf8' })
  assert.strictEqual(res.status, 0, res.stderr)
  assert.match(res.stderr, /^PROGRESS [\d.]+ /m)
  const r = JSON.parse(res.stdout.trim().split('\n').pop())
  assert.deepStrictEqual(r.items.map(i => [i.item, i.count]), [['glass', Math.ceil(W * L / 7)]])
  assert.strictEqual(r.file.cells, W * H * L)
  assert.ok(['planned', 'rough'].includes(r.scaffold.how))
})
