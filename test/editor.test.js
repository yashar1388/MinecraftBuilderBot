'use strict'
// The build editor's model (src/ui/editor-core.js): tools, undo, clipboard, and that
// what it exports reads back the same through the bot's own loaders.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const zlib = require('zlib')
const E = require('../src/ui/editor-core')
const { parseBuild } = require('../src/buildfile')
const { loadSchematic } = require('../src/schematic')

const snapshot = w => { const m = new Map(); w.forEach((x, y, z, b) => m.set(`${x},${y},${z}`, b)); return m }

test('editor: set, get, count, negative coordinates and chunk edges', () => {
  const w = new E.World()
  w.set(0, 0, 0, 'stone'); w.set(-1, -1, -1, 'dirt'); w.set(15, 16, -17, 'oak_planks')
  assert.strictEqual(w.get(0, 0, 0), 'stone'); assert.strictEqual(w.get(-1, -1, -1), 'dirt'); assert.strictEqual(w.get(15, 16, -17), 'oak_planks')
  assert.strictEqual(w.count, 3)
  w.set(0, 0, 0, null); assert.strictEqual(w.count, 2); assert.strictEqual(w.get(0, 0, 0), undefined)
  assert.deepStrictEqual(w.bounds(), { lo: [-1, -1, -17], hi: [15, 16, -1] })
  assert.strictEqual(w.set(5000, 0, 0, 'stone'), false, 'outside the limits is ignored')
  for (const k of [E.cellKey(-1024, -512, -1024), E.cellKey(1023, 511, 1023), E.cellKey(3, -7, 9)]) assert.strictEqual(E.cellKey(...E.fromCellKey(k)), k)
})

test('editor: every tool is one undo step, and redo puts it back', () => {
  const w = new E.World()
  E.box(w, [0, 0, 0], [4, 2, 4], 'stone')
  assert.strictEqual(w.count, 75)
  E.box(w, [0, 0, 0], [4, 2, 4], 'oak_planks', { hollow: true })
  E.hollow(w, [0, 0, 0], [4, 2, 4])
  const before = snapshot(w)
  E.replace(w, [0, 0, 0], [4, 2, 4], 'oak_planks', 'cobblestone')
  assert.ok([...snapshot(w).values()].every(b => b === 'cobblestone' || b === 'stone'))
  assert.strictEqual(w.undo(), 'Replace')
  assert.deepStrictEqual(snapshot(w), before)
  w.redo(); assert.notDeepStrictEqual(snapshot(w), before)
  while (w.undo()); assert.strictEqual(w.count, 0)
  // a new edit clears redo
  w.redo(); E.box(w, [0, 0, 0], [0, 0, 0], 'dirt'); assert.strictEqual(w.redo(), null)
})

test('editor: walls, hollow box, replace any, hollow a solid sphere', () => {
  const w = new E.World()
  E.box(w, [0, 0, 0], [4, 3, 4], 'stone', { walls: true })
  assert.strictEqual(w.count, 16 * 4); assert.strictEqual(w.get(2, 1, 2), undefined)
  const h = new E.World(); E.box(h, [0, 0, 0], [2, 2, 2], 'glass', { hollow: true }); assert.strictEqual(h.count, 26)
  E.replace(h, [0, 0, 0], [2, 2, 2], '*', 'dirt'); assert.ok([...snapshot(h).values()].every(b => b === 'dirt'))
  E.replace(h, [0, 0, 0], [2, 2, 2], null, 'sand'); assert.strictEqual(h.get(1, 1, 1), 'sand')
  const s = new E.World(); E.setCells(s, E.sphereCells([0, 0, 0], 4), 'stone', 'Sphere')
  const solid = s.count
  E.hollow(s, [-4, -4, -4], [4, 4, 4])
  assert.ok(s.count < solid && s.get(0, 0, 0) === undefined && s.get(4, 0, 0) === 'stone')
  // the hollow sphere tool gives the same kind of closed shell
  const hs = E.sphereCells([0, 0, 0], 4, { hollow: true }); assert.strictEqual(hs.length, s.count)
  assert.ok(E.sphereCells([0, 0, 0], 3, { dome: true }).every(c => c[1] >= 0))
})

test('editor: lines and cylinders', () => {
  const l = E.lineCells([0, 0, 0], [5, 2, -3])
  assert.deepStrictEqual(l[0], [0, 0, 0]); assert.deepStrictEqual(l[l.length - 1], [5, 2, -3]); assert.strictEqual(l.length, 6)
  for (let i = 1; i < l.length; i++) assert.ok(l[i].every((v, k) => Math.abs(v - l[i - 1][k]) <= 1), 'no gaps')
  const c = E.cylinderCells([0, 0, 0], 3, 4); const ring = E.cylinderCells([0, 0, 0], 3, 4, { hollow: true })
  assert.ok(ring.length < c.length && ring.length % 4 === 0 && c.every(p => p[1] >= 0 && p[1] < 4))
})

test('editor: copy, rotate, flip, paste, move, stack', () => {
  const w = new E.World()
  w.set(0, 0, 0, 'oak_log[axis=x]'); w.set(1, 0, 0, 'stone'); w.set(2, 0, 0, 'oak_stairs[facing=north,half=bottom]')
  const clip = E.copy(w, [0, 0, 0], [2, 0, 0])
  assert.deepStrictEqual(clip.size, [3, 1, 1])
  const r = E.rotateClip(clip, 1)
  assert.deepStrictEqual(r.size, [1, 1, 3])
  assert.deepStrictEqual(r.cells.find(c => c[3].startsWith('oak_log')), [0, 0, 0, 'oak_log[axis=z]'])
  assert.deepStrictEqual(r.cells.find(c => c[3].startsWith('oak_stairs')).slice(0, 3), [0, 0, 2])
  assert.ok(r.cells.find(c => c[3].startsWith('oak_stairs'))[3].includes('facing=east'))
  assert.deepStrictEqual(E.rotateClip(clip, 4).cells, clip.cells)
  const f = E.flipClip(clip, 'x'); assert.deepStrictEqual(f.cells.find(c => c[3] === 'stone'), [1, 0, 0, 'stone']); assert.strictEqual(f.cells.find(c => c[3].startsWith('oak_log'))[0], 2)
  assert.ok(E.flipClip({ size: [1, 1, 1], cells: [[0, 0, 0, 'oak_slab[type=bottom]']] }, 'y').cells[0][3].includes('type=top'))
  E.paste(w, clip, [10, 5, 10]); assert.strictEqual(w.get(11, 5, 10), 'stone')
  E.move(w, [0, 0, 0], [2, 0, 0], [0, 3, 0]); assert.strictEqual(w.get(1, 0, 0), undefined); assert.strictEqual(w.get(1, 3, 0), 'stone')
  w.undo(); assert.strictEqual(w.get(1, 0, 0), 'stone'); assert.strictEqual(w.get(1, 3, 0), undefined)
  E.stack(w, [0, 0, 0], [2, 0, 0], [0, 0, 1], 3); assert.strictEqual(w.get(1, 0, 3), 'stone')
  const box = E.transformInPlace(w, [0, 0, 0], [2, 0, 0], c => E.rotateClip(c, 1), 'Turn'); assert.deepStrictEqual(box, { lo: [0, 0, 0], hi: [0, 0, 2] })
})

test('editor: flood fill stays on its layer and inside the limit', () => {
  const w = new E.World()
  E.box(w, [0, 0, 0], [6, 0, 6], 'stone', { walls: true })
  E.floodLayer(w, [3, 0, 3], 'oak_planks', { lo: [-10, 0, -10], hi: [10, 0, 10] })
  assert.strictEqual(w.get(3, 0, 3), 'oak_planks'); assert.strictEqual(w.get(1, 0, 1), 'oak_planks'); assert.strictEqual(w.get(7, 0, 7), undefined)
  assert.throws(() => E.floodLayer(w, [20, 0, 20], 'dirt', { lo: [-2000, 0, -2000], hi: [2000, 0, 2000] }, 1000), /too big/)
})

test('editor: blueprint export reads back the same through the bot\'s loader', () => {
  const w = new E.World()
  E.box(w, [-3, 2, -3], [3, 6, 3], 'oak_planks', { hollow: true })
  E.box(w, [-3, 1, -3], [3, 1, 3], 'cobblestone')
  E.setCells(w, E.sphereCells([0, 9, 0], 3), 'glass', 'Sphere')
  w.set(0, 3, -3, 'oak_door[facing=north,half=lower]')
  const doc = E.toBlueprint(w, 'Test')
  assert.ok(doc.blocks.length < w.count / 4, `merged into boxes (${doc.blocks.length} entries for ${w.count} blocks)`)
  const back = parseBuild(JSON.parse(JSON.stringify(doc)))
  const bb = w.bounds(); const want = new Map()
  w.forEach((x, y, z, b) => want.set(`${x - bb.lo[0]},${y - bb.lo[1]},${z - bb.lo[2]}`, b))
  assert.deepStrictEqual(back.blocks, want)
  // and the editor reads its own files (and the example files) back
  const w2 = new E.World(); E.loadBlueprint(w2, doc)
  assert.deepStrictEqual(snapshot(w2), want)
  const ex = JSON.parse(fs.readFileSync(path.join(__dirname, '../examples/tiny-house.json'), 'utf8'))
  const w3 = new E.World(); E.loadBlueprint(w3, ex)
  const ref = parseBuild(ex).blocks; for (const [k, b] of [...ref]) if (b === 'air') ref.delete(k)
  assert.deepStrictEqual(snapshot(w3), ref)
})

test('editor: .schem export loads in the bot\'s schematic reader', async () => {
  const w = new E.World()
  E.box(w, [0, 0, 0], [20, 3, 9], 'stone')
  E.box(w, [0, 4, 0], [20, 8, 9], 'oak_planks', { walls: true })
  w.set(5, 9, 5, 'oak_log[axis=x]')
  for (let i = 0; i < 150; i++) w.set(i % 21, 10, Math.floor(i / 21), i % 2 ? 'white_wool' : 'red_wool')
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mcb-ed-')), 'x.schem')
  fs.writeFileSync(file, zlib.gzipSync(Buffer.from(E.toSchemNbt(w))))
  const s = await loadSchematic(file)
  assert.deepStrictEqual(s.size, [21, 11, 10])
  assert.deepStrictEqual(s.blocks, snapshot(w))
})

test('editor: .schem with more than 127 block types (2-byte palette ids)', async () => {
  const w = new E.World()
  for (let i = 0; i < 200; i++) w.set(i, 0, 0, `test_block_${i}`)
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mcb-ed-')), 'many.schem')
  fs.writeFileSync(file, zlib.gzipSync(Buffer.from(E.toSchemNbt(w))))
  assert.deepStrictEqual((await loadSchematic(file)).blocks, snapshot(w))
})

test('editor: raycast finds the first block and the face it hit', () => {
  const w = new E.World(); w.set(5, 0, 0, 'stone')
  const hit = E.raycast([0.5, 0.5, 0.5], [1, 0, 0], (x, y, z) => w.has(x, y, z))
  assert.deepStrictEqual(hit.cell, [5, 0, 0]); assert.deepStrictEqual(hit.normal, [-1, 0, 0])
  const down = E.raycast([5.5, 10.2, 0.5], [0, -1, 0], (x, y, z) => w.has(x, y, z))
  assert.deepStrictEqual(down.normal, [0, 1, 0])
  assert.strictEqual(E.raycast([0.5, 0.5, 0.5], [0, 1, 0], (x, y, z) => w.has(x, y, z), 50), null)
})

test('editor: big tools are refused instead of freezing the page', () => {
  const w = new E.World()
  assert.throws(() => E.box(w, [-1000, 0, -1000], [1000, 10, 1000], 'stone'), /limit/)
  assert.throws(() => E.sphereCells([0, 0, 0], 128), /limit/)
  assert.throws(() => E.cylinderCells([0, 0, 0], 128, 384), /limit/)
  assert.strictEqual(w.count, 0)
})

test('circle stays on the start layer and can be outlined or filled', () => {
  const ring = E.circleCells([2, -3, 5], 2)
  assert.equal(ring.length, 12)
  assert.ok(ring.every(([x, y, z]) => y === -3 && (Math.abs(x - 2) === 2 || Math.abs(z - 5) === 2)))
  assert.equal(E.circleCells([2, -3, 5], 2, { filled: true }).length, 21)
  assert.deepStrictEqual(E.circleCells([0, 0, 0], 0), [[0, 0, 0]])
})

test('26.4 palette includes new blocks with usable fallback textures', () => {
  const b = require('../src/ui/blocks')
  assert.ok(b.BLOCKS.some(x => x.id === 'yellow_wool_stairs'))
  assert.equal(new Set(b.BLOCKS.map(x => x.id)).size, 1309)
  for (const { id } of b.BLOCKS) {
    const faces = require('../src/ui/catalog')[id]
    assert.equal(faces.length, 3)
    assert.ok(faces.every(tile => Number.isInteger(tile) && tile >= 0 && tile < 4096))
    assert.equal(E.normalise(id), id)
    assert.equal(b.texture(b.look(id).top).length, 16)
  }
})

test('sparse exports avoid scanning empty space between isolated blocks', () => {
  const w = new E.World()
  w.set(-100, 0, -100, 'stone')
  w.set(100, 100, 100, 'glass')
  const get = w.get.bind(w)
  let reads = 0
  w.get = (...args) => { reads++; return get(...args) }
  assert.equal(E.toBlueprint(w).blocks.length, 2)
  assert.ok(reads < 1000)
})
