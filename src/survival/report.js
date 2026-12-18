'use strict'
// Survival mode: the full material list for a blueprint or schematic, without
// a server. Used by `mcbuild materials` (and so by the web page).
//
// Schematics are counted layer by layer without keeping their blocks
// (countSchematic), so even files with hundreds of millions of cells fit in
// memory. Only builds small enough to plan get a real pillar estimate from the
// survival planner; bigger ones get a rough one, and the report says which.

const { billFromCounts, slotsFor, stackSize, prettyName, NEEDS } = require('./materials')

const PLAN_LIMIT = 40000 // blocks: above this the pillar plan isn't attempted
const PLAN_MS = 10000 // and it gives up after this long

/**
 * opts: { withAir, cutBelow, cutAbove, layers: [lo, hi], scaffold, bots, registry, planLimit, planMs }
 * onProgress(fraction 0..1, label)
 */
function materialsForFile (file, opts = {}, onProgress = () => {}) {
  const { isSchematic, countSchematic } = require('../schematic')
  const { loadBuildFile, sliceLayers } = require('../buildfile')
  const range = layerRange(opts)
  let counts; let info; let blocksForPlan = null
  if (isSchematic(file)) {
    onProgress(0, 'Reading the file')
    const sch = countSchematic(file, { onProgress: f => onProgress(f * 0.8, 'Counting blocks') })
    counts = new Map(); let lo = Infinity; let hi = -Infinity; let all = 0
    for (const [y, layer] of sch.layers) {
      for (const [state, n] of layer) {
        if (state === 'air') continue
        all += n
        if (y < range.lo || y > range.hi) continue
        counts.set(state, (counts.get(state) || 0) + n)
        if (y < lo) lo = y
        if (y > hi) hi = y
      }
    }
    if (opts.withAir) {
      // what --with-air would clear: air inside the kept layers (needs no item)
      let air = 0
      for (const [y, layer] of sch.layers) if (y >= range.lo && y <= range.hi) air += layer.get('air') || 0
      if (air) counts.set('air', air)
    }
    info = { format: sch.format, fileSize: sch.size, cells: sch.cells, fileBlocks: all, height: hi >= lo ? hi - lo + 1 : 0, unknownIds: sch.unknown }
  } else {
    onProgress(0, 'Reading the file')
    const build = loadBuildFile(file)
    let blocks = build.blocks
    if (range.cut) blocks = sliceLayers(blocks, { cutBelow: opts.cutBelow, cutAbove: opts.cutAbove, layers: opts.layers }).blocks
    counts = new Map(); let lo = Infinity; let hi = -Infinity
    for (const [k, state] of blocks) {
      const s = String(state).replace(/^minecraft:/, '')
      if (s === 'air' && !opts.withAir) continue
      counts.set(s, (counts.get(s) || 0) + 1)
      const y = Number(k.slice(k.indexOf(',') + 1, k.lastIndexOf(',')))
      if (y < lo) lo = y
      if (y > hi) hi = y
    }
    info = { format: 'blueprint .json', fileSize: null, cells: null, fileBlocks: build.blocks.size, height: hi >= lo ? hi - lo + 1 : 0, unknownIds: [] }
    blocksForPlan = blocks
  }
  onProgress(0.8, 'Adding up the materials')
  const bill = billFromCounts(counts, { registry: opts.registry })
  if (!bill.placements && !bill.unsupported.size && !bill.auto) throw new Error(range.cut ? 'That layer range has no blocks in it' : 'The file has no blocks in it')

  // Pillars: the real planner when the build is small enough, else a rough guess.
  let scaffold = null
  const limit = opts.planLimit ?? PLAN_LIMIT
  // (schematics are planned by the async wrapper below, after counting)
  if (blocksForPlan && bill.placements <= limit && bill.placements > 0) {
    onProgress(0.85, 'Planning the pillars')
    scaffold = planScaffold(blocksForPlan, opts)
  }
  return finish(bill, info, scaffold, opts, onProgress)
}

// Schematics: count first (memory-safe), and only load the blocks for the pillar plan when small.
async function materialsForFileAsync (file, opts = {}, onProgress = () => {}) {
  const { isSchematic, loadSchematic } = require('../schematic')
  if (!isSchematic(file)) return materialsForFile(file, opts, onProgress)
  const r = materialsForFile(file, { ...opts, planLimit: -1 }, onProgress)
  const limit = opts.planLimit ?? PLAN_LIMIT
  if (r.placements <= limit && r.placements > 0) {
    onProgress(0.85, 'Planning the pillars')
    const { sliceLayers } = require('../buildfile')
    let blocks = (await loadSchematic(file, { withAir: false })).blocks
    const range = layerRange(opts)
    if (range.cut) blocks = sliceLayers(blocks, { cutBelow: opts.cutBelow, cutAbove: opts.cutAbove, layers: opts.layers }).blocks
    const scaffold = planScaffold(blocks, opts)
    if (scaffold) applyScaffold(r, scaffold, opts)
  }
  onProgress(1, 'Done')
  return r
}

function layerRange ({ cutBelow, cutAbove, layers } = {}) {
  let lo = -Infinity; let hi = Infinity
  if (cutBelow !== undefined && cutBelow !== null) lo = Math.max(lo, cutBelow)
  if (cutAbove !== undefined && cutAbove !== null) hi = Math.min(hi, cutAbove)
  if (layers) { lo = Math.max(lo, layers[0]); hi = Math.min(hi, layers[1]) }
  if (lo > hi) throw new Error(`No layers left: the range works out to ${lo}..${hi}`)
  return { lo, hi, cut: lo > -Infinity || hi < Infinity }
}

// Runs the survival planner on flat ground, with a time limit.
function planScaffold (blocks, opts) {
  const { estimateSurvival } = require('./planner')
  const b = blocks
  // drop air: survival doesn't dig, and the planner only needs what gets placed
  const targets = new Map()
  for (const [k, s] of b) if (!/^(minecraft:)?(air|cave_air|void_air)$/.test(s)) targets.set(k, s)
  const t = Date.now()
  try {
    const r = estimateSurvival(targets, { scaffold: opts.scaffold || 'dirt', deadline: t + (opts.planMs ?? PLAN_MS) })
    const why = new Map()
    for (const v of r.remaining.values()) why.set(v.reason, (why.get(v.reason) || 0) + 1)
    return { how: 'planned', peak: r.stats.scaffoldPeak, placed: r.stats.scaffoldPlaced, pillars: r.stats.towers, impossible: [...why].map(([reason, count]) => ({ reason, count })), ms: Date.now() - t }
  } catch (e) {
    if (e.code !== 'PLAN_TIMEOUT') throw e
    return null
  }
}

/**
 * Pillar estimate without planning: the bot stands on a pillar to reach the
 * top, and reaches about 4 blocks up from its feet, so the tallest pillar is
 * about the build's height minus 4. A guess, and the report says so.
 */
function roughScaffold (height) {
  return { how: 'rough', peak: Math.min(64, Math.max(0, height - 4)), placed: null, pillars: null, impossible: [] }
}

function applyScaffold (r, scaffold, opts) {
  if (!scaffold) return
  const nBots = Math.max(1, Number(opts.bots) || 1)
  const name = opts.scaffold || 'dirt'
  r.scaffold = { ...scaffold, block: name, name: prettyName(name, opts.registry), bring: scaffold.peak ? (Math.ceil(scaffold.peak * 1.1) + 2) * nBots : 0 }
  r.trips = trips(r.slots, scaffold.peak)
}

const trips = (slots, peak) => Math.max(1, Math.ceil((slots + Math.ceil(peak / 64)) / 32))

function finish (bill, info, scaffold, opts, onProgress) {
  const registry = opts.registry || null
  const items = [...bill.items].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([item, count]) => {
    const size = stackSize(item, registry)
    return { item, name: prettyName(item, registry), count, stackSize: size, stacks: Math.floor(count / size), rest: count % size, slots: Math.ceil(count / size) }
  })
  const slots = slotsFor(bill.items, registry)
  const unsupported = [...bill.unsupported].sort((a, b) => b[1].count - a[1].count).map(([block, u]) => ({ block, name: prettyName(block), count: u.count, reason: u.reason, needs: NEEDS(block) }))
  const r = {
    file: info,
    placements: bill.placements,
    items,
    slots,
    unsupported,
    auto: bill.auto,
    air: bill.air,
    waterlogged: bill.waterlogged,
    multiCount: bill.multiCount,
    scaffold: null,
    trips: trips(slots, 0)
  }
  applyScaffold(r, scaffold || roughScaffold(info.height), opts)
  onProgress(1, 'Done')
  return r
}

/** Plain-text list for people (and for the Copy list button). */
function reportLines (r) {
  const lines = r.items.map(i => `${i.count} ${i.name}`)
  if (r.scaffold && r.scaffold.bring) lines.push(`${r.scaffold.bring} ${r.scaffold.name} (for the pillars, you get them back)`)
  return lines
}

function printReport (r, log = console.log) {
  const f = r.file
  log(`${f.format}${f.fileSize ? `: ${f.fileSize.join(' x ')} (x*y*z), ${f.cells} cells` : ''}, ${f.fileBlocks} blocks in the file`)
  log(`Survival mode: ${r.placements} placements by hand, ${r.items.length} different items, ${r.slots} inventory slots`)
  log('\nPut these in the chests:')
  for (const i of r.items) log(`  ${String(i.count).padStart(9)}  ${i.name}${i.stackSize > 1 && i.count >= i.stackSize ? `  (${i.stacks} x ${i.stackSize}${i.rest ? ` + ${i.rest}` : ''})` : ''}`)
  if (r.scaffold && r.scaffold.bring) log(`  ${String(r.scaffold.bring).padStart(9)}  ${r.scaffold.name}  (for the pillars; up to ${r.scaffold.peak} at once${r.scaffold.how === 'rough' ? ', rough guess' : `, ${r.scaffold.pillars} pillar(s)`})`)
  if (r.auto) log(`\n${r.auto} block(s) need no item of their own (top halves of doors and tall plants, bed heads).`)
  if (r.multiCount) log(`${r.multiCount} block(s) are several items in one spot (candles, sea pickles, snow layers...); one of each is counted, the rest are placed by hand later.`)
  if (r.waterlogged) log(`${r.waterlogged} waterlogged block(s) will be placed dry.`)
  if (r.air) log(`${r.air} empty space(s) in the kept layers (--with-air) need no item.`)
  if (r.unsupported.length) {
    log('\nThe bot can\'t place these, they\'ll be skipped:')
    for (const u of r.unsupported) log(`  ${String(u.count).padStart(9)}  ${u.name}: ${u.reason}${u.needs ? ` (by hand: ${u.needs})` : ''}`)
  }
  if (r.scaffold && r.scaffold.impossible && r.scaffold.impossible.length) log(`Heads-up: ${r.scaffold.impossible.map(i => `${i.count} ${i.reason}`).join(', ')}.`)
  log(`\nChest trips: about ${r.trips}`)
}

module.exports = { materialsForFile: materialsForFileAsync, layerRange, roughScaffold, reportLines, printReport, PLAN_LIMIT, PLAN_MS, planScaffold }
