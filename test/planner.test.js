'use strict'
const test = require('node:test')
const assert = require('node:assert')
const { parseBuild, applyOrigin, normaliseBlock, parseOriginArg } = require('../src/buildfile')
const { planCommands, opToCommand, planPlacements, FILL_LIMIT } = require('../src/planner')

test('normalises names', () => {
  assert.strictEqual(normaliseBlock(' minecraft:Stone '), 'stone')
  assert.strictEqual(normaliseBlock('oak_stairs[facing=north, half=top]'), 'oak_stairs[facing=north,half=top]')
})

test('boxes, hollow and later entries win', () => {
  const b = parseBuild({ blocks: [{ from: [0, 0, 0], to: [2, 2, 2], block: 'stone', hollow: true }, { x: 1, y: 1, z: 1, block: 'gold_block' }] })
  assert.strictEqual(b.blocks.size, 27)
  assert.strictEqual(b.blocks.get('1,1,1'), 'gold_block')
  assert.strictEqual(b.blocks.get('0,0,0'), 'stone')
})

test('origin offset', () => {
  const abs = applyOrigin(new Map([['1,2,3', 'stone']]), [100, 64, -20])
  assert.deepStrictEqual([...abs.keys()], ['101,66,-17'])
  assert.deepStrictEqual(parseOriginArg('@Steve'), { player: 'Steve' })
  assert.throws(() => parseOriginArg('1,2'))
})

test('a solid box becomes one /fill', () => {
  const b = parseBuild({ blocks: [{ from: [0, 0, 0], to: [9, 4, 9], block: 'stone' }] })
  const ops = planCommands(applyOrigin(b.blocks, [10, 60, 10]))
  assert.strictEqual(ops.length, 1)
  assert.strictEqual(opToCommand(ops[0]), 'fill 10 60 10 19 64 19 stone')
})

// Plays the ops onto an empty world, like the server would.
function simulate (ops) {
  const world = new Map()
  for (const op of ops) for (let x = op.from[0]; x <= op.to[0]; x++) for (let y = op.from[1]; y <= op.to[1]; y++) for (let z = op.from[2]; z <= op.to[2]; z++) world.set(`${x},${y},${z}`, op.block)
  return world
}

test('ops build exactly the blueprint and never touch anything else', () => {
  const b = parseBuild(require('../examples/tiny-house.json'))
  const abs = applyOrigin(b.blocks, [0, 64, 0])
  const ops = planCommands(abs)
  assert.deepStrictEqual(new Map([...simulate(ops)].sort()), new Map([...abs].sort()))
  assert.ok(ops.length < abs.size / 3, `expected good merging, got ${ops.length} ops for ${abs.size} blocks`)
  const firstSolid = ops.findIndex(o => o.block !== 'air')
  assert.ok(ops.slice(firstSolid).every(o => o.block !== 'air'))
})

test('overpaint: a wall with windows is one big fill plus the windows', () => {
  const b = parseBuild({ blocks: [{ from: [0, 0, 0], to: [19, 9, 0], block: 'bricks' }, { x: 3, y: 4, z: 0, block: 'glass' }, { x: 9, y: 4, z: 0, block: 'glass' }, { x: 15, y: 4, z: 0, block: 'glass' }] })
  const ops = planCommands(b.blocks)
  assert.strictEqual(ops.length, 4)
  assert.strictEqual(ops[0].block, 'bricks')
  assert.deepStrictEqual(new Map([...simulate(ops)].sort()), new Map([...b.blocks].sort()))
})

test('big builds: boxes respect the /fill limit and are split into regions', () => {
  const b = parseBuild({ blocks: [{ from: [0, 0, 0], to: [300, 40, 40], block: 'stone' }, { x: 200, y: 41, z: 5, block: 'sand' }] })
  const ops = planCommands(b.blocks)
  for (const op of ops) assert.ok(op.count <= FILL_LIMIT)
  assert.deepStrictEqual(new Map([...simulate(ops)].sort()), new Map([...b.blocks].sort()))
  const regions = [...new Set(ops.map(o => o.region))]
  assert.strictEqual(regions.length, 3) // x 0..127, 128..255, 256..300
  // each region's ops are together, never interleaved
  regions.forEach(r => { const idx = ops.map((o, i) => o.region === r ? i : -1).filter(i => i >= 0); assert.strictEqual(idx[idx.length - 1] - idx[0] + 1, idx.length) })
  for (const op of ops) assert.ok(op.from[0] >= op.rbox[0] && op.to[0] <= op.rbox[2] && op.from[2] >= op.rbox[1] && op.to[2] <= op.rbox[3])
})

test('clearArea clears the footprint from lowest to highest block first, top-down', () => {
  const b = parseBuild({ blocks: [{ x: 0, y: 0, z: 0, block: 'stone' }, { x: 4, y: 6, z: 3, block: 'stone' }] })
  const abs = applyOrigin(b.blocks, [10, 64, 10])
  const ops = planCommands(abs, { clearArea: true })
  const clears = ops.filter(o => o.clear)
  assert.ok(clears.length >= 1 && ops.indexOf(clears[clears.length - 1]) === clears.length - 1)
  const cleared = simulate(clears)
  assert.strictEqual(cleared.size, 5 * 7 * 4)
  assert.ok(cleared.has('10,64,10') && cleared.has('14,70,13') && !cleared.has('14,71,13'))
  assert.deepStrictEqual(clears.map(c => c.to[1]), [...clears.map(c => c.to[1])].sort((p, q) => q - p))
  const world = simulate(ops)
  assert.strictEqual(world.get('10,64,10'), 'stone'); assert.strictEqual(world.get('12,66,11'), 'air')
})

test('placements go bottom-up', () => {
  const items = planPlacements(new Map([['0,2,0', 'stone'], ['0,0,0', 'stone'], ['0,1,0', 'stone']]))
  assert.deepStrictEqual(items.map(i => i.pos[1]), [0, 1, 2])
})

test('falling blocks go after normal blocks, bottom-up, before torches', () => {
  const abs = new Map([['0,3,0', 'sand'], ['0,2,0', 'sand'], ['1,0,0', 'stone'], ['0,0,0', 'stone'], ['0,1,0', 'stone'],
    ['5,1,5', 'wall_torch[facing=north]'], ['0,9,0', 'red_concrete_powder'], ['2,5,0', 'gravel'], ['3,7,0', 'oak_planks']])
  const ops = planCommands(abs)
  const kinds = ops.map(o => o.block)
  const firstGravity = kinds.findIndex(b => /sand|gravel|powder/.test(b))
  assert.ok(kinds.slice(0, firstGravity).every(b => /stone|planks/.test(b)), kinds.join())
  assert.strictEqual(kinds[kinds.length - 1], 'wall_torch[facing=north]')
  const grav = ops.filter(o => /sand|gravel|powder/.test(o.block)).map(o => o.from[1])
  assert.deepStrictEqual(grav, [...grav].sort((a, b) => a - b))
  const items = planPlacements(abs)
  assert.strictEqual(items[items.length - 1].block, 'wall_torch[facing=north]')
  assert.ok(items.findIndex(i => i.block === 'sand') > items.findIndex(i => i.block === 'oak_planks'))
})

test('undo clears the exact positions, attached first, then top-down', () => {
  const { planUndo } = require('../src/planner')
  const b = parseBuild(require('../examples/tiny-house.json'))
  const abs = applyOrigin(b.blocks, [10, 64, 10])
  const ops = planUndo(abs)
  assert.ok(ops.every(o => o.block === 'air'))
  const cleared = new Set(simulate(ops).keys())
  const solid = [...abs].filter(([, blk]) => blk !== 'air').map(([k]) => k)
  assert.deepStrictEqual([...cleared].sort(), solid.sort())
  // torch first
  assert.deepStrictEqual(ops[0].from, [13, 67, 15])
  const rest = ops.slice(1).map(o => o.to[1])
  assert.deepStrictEqual(rest, [...rest].sort((a, b) => b - a))
  // with air: the house's empty inside is included too
  assert.strictEqual(planUndo(abs, { withAir: true }).reduce((t, o) => t + o.count, 0), abs.size)
})

test('layer ranges: cut-below, cut-above, --layers and how they move the build', () => {
  const { sliceLayers, parseLayersArg } = require('../src/buildfile')
  const m = new Map(); for (let y = 0; y < 100; y++) m.set(`0,${y},0`, 'stone')
  const ys = r => [...r.blocks.keys()].map(k => Number(k.split(',')[1])).sort((a, b) => a - b)
  // cut-below 26: keeps 26..99, layer 26 at 0
  let r = sliceLayers(m, { cutBelow: 26 }); assert.deepStrictEqual([ys(r)[0], ys(r).at(-1), r.blocks.size], [0, 73, 74])
  // cut-above 80: keeps 0..80, no move
  r = sliceLayers(m, { cutAbove: 80 }); assert.deepStrictEqual([ys(r)[0], ys(r).at(-1)], [0, 80])
  // layers 26-80 alone: layer 26 at 0
  r = sliceLayers(m, { layers: parseLayersArg('26-80') }); assert.deepStrictEqual([ys(r)[0], ys(r).at(-1)], [0, 54])
  // slices with the same cut-below line up
  const a = sliceLayers(m, { cutBelow: 26, layers: parseLayersArg('26-50') })
  const b = sliceLayers(m, { cutBelow: 26, layers: parseLayersArg('51-') })
  assert.deepStrictEqual([...ys(a), ...ys(b)], ys(sliceLayers(m, { cutBelow: 26 })))
  assert.deepStrictEqual(parseLayersArg('-80'), [-Infinity, 80])
  assert.deepStrictEqual(parseLayersArg('40'), [40, 40])
  assert.throws(() => sliceLayers(m, { cutBelow: 50, cutAbove: 40 }))
  assert.throws(() => parseLayersArg('abc'))
})
