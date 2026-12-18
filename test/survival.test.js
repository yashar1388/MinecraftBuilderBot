'use strict'
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { EventEmitter } = require('events')
const { parseBuild, applyOrigin } = require('../src/buildfile')
const { itemFor, billOfMaterials, slotsFor, describeItems } = require('../src/survival/materials')
const { placementRule, rotationMatches } = require('../src/survival/orient')
const { PlanWorld, key } = require('../src/survival/world')
const { planSurvival, estimateSurvival } = require('../src/survival/planner')
const { parseCommand, listenForCommands, ChatOut, splitLine, nextReminder } = require('../src/survival/commands')
const { ChestIndex, needsAhead } = require('../src/survival/supplies')
const { SurvivalRun } = require('../src/survival/run')
const { FakeIO } = require('./fake-io')

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcb-surv-'))
const base = s => s.replace(/\[.*/, '')

// Hollow box of walls, optionally with a roof and a door gap.
function house ({ w = 9, h = 8, roof = 'oak_planks', door = true } = {}) {
  const m = new Map()
  for (let x = 0; x < w; x++) for (let z = 0; z < w; z++) for (let y = 0; y < h; y++) if (x === 0 || z === 0 || x === w - 1 || z === w - 1) m.set(`${x},${64 + y},${z}`, 'stone_bricks')
  if (roof) for (let x = 0; x < w; x++) for (let z = 0; z < w; z++) m.set(`${x},${64 + h},${z}`, roof)
  if (door) {
    const c = Math.floor(w / 2)
    m.set(`${c},64,0`, 'oak_door[facing=north,half=lower]'); m.set(`${c},65,0`, 'oak_door[facing=north,half=upper]')
  }
  return m
}
const flatWorld = (ground = 63) => new PlanWorld((x, y, z) => y < ground ? 'dirt' : y === ground ? 'grass_block' : 'air')

// Plays planner steps onto a world, checking the bot never does anything impossible.
function replay (world, steps, start, reach = 4.5) {
  let bot = start.slice(); let scaffold = 0; let peak = 0
  const eye = () => [bot[0] + 0.5, bot[1] + 1.62, bot[2] + 0.5]
  const d = p => Math.hypot(eye()[0] - p[0], eye()[1] - p[1], eye()[2] - p[2])
  for (const st of steps) {
    if (st.type === 'walk') {
      assert.deepStrictEqual(st.path[0], bot, 'walk starts where the bot is')
      for (const p of st.path.slice(1)) assert.ok(world.standAt(...p), `can stand at ${p}`)
      bot = st.path[st.path.length - 1]
    } else if (st.type === 'place') {
      assert.ok(d([st.pos[0] + 0.5, st.pos[1] + 0.5, st.pos[2] + 0.5]) <= reach + 0.9, `reach ${st.pos} from ${bot}`)
      assert.ok(!(st.pos[0] === bot[0] && st.pos[2] === bot[2] && (st.pos[1] === bot[1] || st.pos[1] === bot[1] + 1)), 'never into its own cells')
      world.set(...st.pos, st.double ? base(st.block) + '[type=bottom]' : st.block)
    } else if (st.type === 'pillar') {
      assert.deepStrictEqual([st.column[0], st.from, st.column[1]], bot)
      for (let y = st.from; y < st.to; y++) { assert.ok(world.cell(st.column[0], y, st.column[1]).replace, 'pillar cell free'); world.addScaffold(st.column[0], y, st.column[1], 'dirt'); scaffold++ }
      peak = Math.max(peak, scaffold)
      bot = [st.column[0], st.to, st.column[1]]
    } else if (st.type === 'unpillar') {
      assert.deepStrictEqual([st.column[0], st.from, st.column[1]], bot)
      for (let y = st.from - 1; y >= st.to; y--) { assert.ok(world.isScaffold(st.column[0], y, st.column[1]), 'only digs its own scaffold'); world.removeScaffold(st.column[0], y, st.column[1]); scaffold-- }
      bot = [st.column[0], st.to, st.column[1]]
    }
  }
  return { bot, scaffold, peak }
}

// ---------- materials ----------

test('materials: items and counts per block state', () => {
  assert.deepStrictEqual(itemFor('oak_slab[type=double]'), { item: 'oak_slab', count: 2 })
  assert.deepStrictEqual(itemFor('wall_torch[facing=north]'), { item: 'torch', count: 1 })
  assert.deepStrictEqual(itemFor('oak_wall_sign[facing=east]'), { item: 'oak_sign', count: 1 })
  assert.deepStrictEqual(itemFor('oak_door[half=upper,facing=north]'), { auto: true })
  assert.deepStrictEqual(itemFor('red_bed[part=head,facing=north]'), { auto: true })
  assert.deepStrictEqual(itemFor('redstone_wire[power=0]'), { item: 'redstone', count: 1 })
  assert.ok(itemFor('water[level=0]').unsupported)
  assert.ok(itemFor('potted_poppy').unsupported)
  assert.deepStrictEqual(itemFor('air'), { air: true })
  const bom = billOfMaterials(new Map([['0,0,0', 'stone'], ['1,0,0', 'stone'], ['2,0,0', 'oak_slab[type=double]'], ['3,0,0', 'water'], ['4,0,0', 'oak_door[half=lower]'], ['4,1,0', 'oak_door[half=upper]']]))
  assert.deepStrictEqual([...bom.items], [['stone', 2], ['oak_slab', 2], ['oak_door', 1]])
  assert.strictEqual(bom.unsupported.get('water').count, 1)
  assert.strictEqual(bom.auto, 1)
  assert.strictEqual(slotsFor(new Map([['stone', 65], ['oak_sign', 17], ['red_bed', 2]])), 2 + 2 + 2)
  assert.strictEqual(describeItems(new Map([['glass_pane', 3], ['oak_planks', 64]])), '64 Oak Planks, 3 Glass Pane')
})

// ---------- rotation ----------

test('rotation: which faces to click for stairs, slabs, logs and wall blocks', () => {
  assert.deepStrictEqual(placementRule('oak_stairs[facing=east,half=top]').refDirs, ['up', 'north', 'south', 'east', 'west'])
  assert.deepStrictEqual(placementRule('oak_stairs[facing=east,half=top]').hit('north')[1], 0.75)
  assert.deepStrictEqual(placementRule('oak_log[axis=x]').refDirs, ['east', 'west'])
  assert.deepStrictEqual(placementRule('wall_torch[facing=north]').refDirs, ['south'])
  assert.strictEqual(placementRule('wall_torch[facing=north]').support, 'south')
  assert.strictEqual(placementRule('sand').gravity, true)
  assert.strictEqual(placementRule('oak_slab[type=double]').double, true)
  assert.deepStrictEqual(placementRule('oak_door[facing=west,half=lower]').needsFree, ['up'])
  const f = placementRule('furnace[facing=south]').look()
  assert.ok(Math.abs(f.yaw - 0) < 1e-9, 'a furnace facing south is placed looking north')
  assert.ok(rotationMatches('oak_stairs[facing=east,half=top]', { facing: 'east', half: 'top', shape: 'inner_left' }, ['facing', 'half']))
  assert.ok(!rotationMatches('oak_log[axis=x]', { axis: 'z' }, ['axis']))
})

// ---------- planner ----------

test('planner: a small house needs no scaffolding and every step is possible', () => {
  const b = parseBuild(require('../examples/tiny-house.json'))
  const abs = applyOrigin(b.blocks, [0, 64, 0])
  const world = flatWorld()
  const r = planSurvival({ world: flatWorld(), targets: abs, start: [-3, 64, -3] })
  assert.strictEqual(r.remaining.size, 0)
  assert.strictEqual(r.stats.scaffoldPeak, 0)
  replay(world, r.steps, [-3, 64, -3])
  for (const [k, s] of abs) { const [x, y, z] = k.split(',').map(Number); assert.strictEqual(base(world.get(x, y, z)), base(s), k) }
})

test('planner: tall walls use one pillar at a time and remove it', () => {
  const targets = house({ h: 12, roof: null, door: false })
  const world = flatWorld()
  const r = planSurvival({ world: flatWorld(), targets, start: [-3, 64, -3] })
  assert.strictEqual(r.remaining.size, 0)
  const rp = replay(world, r.steps, [-3, 64, -3])
  assert.strictEqual(rp.scaffold, 0, 'no scaffolding left standing')
  assert.strictEqual(world.scaffold.size, 0)
  assert.strictEqual(rp.peak, r.stats.scaffoldPeak, 'reported peak matches the replay')
  // one pillar at a time: never more than the tallest pillar (12 high walls -> about 10)
  assert.ok(r.stats.scaffoldPeak <= 11 && r.stats.scaffoldPeak >= 7, `peak ${r.stats.scaffoldPeak}`)
  // pillars never stand on cells the build needs
  for (const st of r.steps.filter(s => s.type === 'pillar')) for (let y = st.from; y < st.to; y++) assert.ok(!targets.has(`${st.column[0]},${y},${st.column[1]}`))
})

test('planner: column by column needs far less scaffolding than layer by layer would', () => {
  const targets = house({ w: 15, h: 12, roof: null, door: false })
  const r = estimateSurvival(targets)
  const layerByLayer = r.stats.towers * r.stats.scaffoldPeak // every pillar left up at once
  assert.ok(r.stats.scaffoldPeak * 3 < layerByLayer, `peak ${r.stats.scaffoldPeak} vs ${layerByLayer}`)
})

test('planner: roof middle from an inside pillar, door last and from outside', () => {
  const targets = house({ h: 8 })
  const world = flatWorld()
  const r = planSurvival({ world: flatWorld(), targets, start: [-3, 64, -3] })
  assert.strictEqual(r.remaining.size, 0, JSON.stringify([...r.remaining]))
  replay(world, r.steps, [-3, 64, -3])
  const places = r.steps.filter(s => s.type === 'place')
  const last = places[places.length - 1]
  assert.match(last.block, /oak_door/)
  assert.ok(last.stand[2] < 0, 'door placed from outside the house')
})

test('planner: a closed box can\'t be roofed from inside, and says so', () => {
  const targets = house({ h: 6, door: false })
  const r = estimateSurvival(targets)
  assert.ok(r.remaining.size > 0)
  for (const v of r.remaining.values()) assert.strictEqual(v.reason, 'could not reach it')
})

test('planner: sand waits for its support, torches never hang on scaffolding', () => {
  const targets = new Map([['0,64,0', 'stone'], ['0,65,0', 'sand'], ['1,64,0', 'stone'], ['1,65,0', 'wall_torch[facing=east]']])
  // the torch at 1,65,0 facing east hangs on 0,65,0 (the sand)
  const world = flatWorld()
  const r = planSurvival({ world: flatWorld(), targets, start: [-2, 64, -2] })
  const order = r.steps.filter(s => s.type === 'place').map(s => base(s.block))
  assert.ok(order.indexOf('sand') > order.indexOf('stone'))
  assert.ok(order.indexOf('wall_torch') > order.indexOf('sand'))
  replay(world, r.steps, [-2, 64, -2])
})

test('planner: missing items are left out, and reported as missing', () => {
  const targets = new Map([['0,64,0', 'stone'], ['1,64,0', 'glass']])
  const r = planSurvival({ world: flatWorld(), targets, start: [-2, 64, -2], opts: { unavailable: new Set(['glass']) } })
  assert.strictEqual(r.steps.filter(s => s.type === 'place').length, 1)
  assert.strictEqual(r.remaining.get('1,64,0').reason, 'missing from the chests')
})

test('planner: double slabs are two clicks into the same spot', () => {
  const r = planSurvival({ world: flatWorld(), targets: new Map([['0,64,0', 'oak_slab[type=double]']]), start: [-2, 64, -2] })
  const places = r.steps.filter(s => s.type === 'place')
  assert.strictEqual(places.length, 2)
  assert.ok(places[0].double && places[1].secondHalf && places[1].refDir === 'self')
})

test('planner: digs out a block in the way first', () => {
  const world = new PlanWorld((x, y, z) => y <= 63 ? 'stone' : (x === 0 && y === 64 && z === 0 ? 'cobblestone' : 'air'))
  const r = planSurvival({ world, targets: new Map([['0,64,0', 'oak_planks']]), start: [-2, 64, -2] })
  assert.deepStrictEqual(r.steps.filter(s => s.type !== 'walk' && s.type !== 'section').map(s => s.type), ['dig', 'place'])
})

// ---------- chat ----------

test('chat: commands are found in chat lines and whispers', () => {
  assert.deepStrictEqual(parseCommand('<Steve> !recheck'), { cmd: 'recheck', arg: '' })
  assert.deepStrictEqual(parseCommand('!skip Oak Planks'), { cmd: 'skip', arg: 'oak_planks' })
  assert.deepStrictEqual(parseCommand('!skip minecraft:glass'), { cmd: 'skip', arg: 'glass' })
  assert.strictEqual(parseCommand('recheck'), null, 'public chat needs the !')
  assert.deepStrictEqual(parseCommand('recheck', { whisper: true }), { cmd: 'recheck', arg: '' })
  assert.strictEqual(parseCommand('<Steve> !explode'), null)
  assert.strictEqual(parseCommand('<Steve> I like this'), null)
})

function fakeBot () {
  const bot = new EventEmitter()
  bot.username = 'Builder'
  bot.players = { Owner: { username: 'Owner', uuid: '11111111-2222-3333-4444-555555555555' }, Mallory: { username: 'Mallory', uuid: '99999999-2222-3333-4444-555555555555' } }
  return bot
}

test('chat: only the owner can give commands (checked by UUID when the server sends one)', () => {
  const bot = fakeBot(); const got = []
  listenForCommands(bot, 'Owner', c => got.push(c))
  bot.emit('message', '<Owner> !recheck', 'chat', '11111111-2222-3333-4444-555555555555')
  bot.emit('message', '<Owner> !stop', 'chat', '99999999-2222-3333-4444-555555555555') // Mallory faking the name
  bot.emit('message', '<Mallory> <Owner> !stop', 'chat', null) // no UUID: the real sender is Mallory
  bot.emit('message', 'Owner whispers to you: status', 'chat', '11111111222233334444555555555555')
  bot.emit('message', '<Owner> !pause', 'chat', null) // old server, no sender: name fallback
  assert.deepStrictEqual(got.map(c => c.cmd), ['recheck', 'status', 'pause'])
})

test('chat: rate limited, duplicates dropped, long lines cut', async () => {
  const sent = []; let t = 0
  const c = new ChatOut(l => sent.push([l, t]), { gap: 3000, now: () => t, timer: (fn, ms) => { t += ms; setImmediate(fn) } })
  c.say('one'); c.say('two'); c.say('one')
  await c.flush()
  assert.deepStrictEqual(sent.map(s => s[0]), ['one', 'two'])
  assert.ok(sent[1][1] - sent[0][1] >= 3000)
  const long = 'I\'m missing ' + Array.from({ length: 40 }, (_, i) => `${i} Block Number ${i}`).join(', ')
  const parts = splitLine(long, 240)
  assert.ok(parts.length <= 3 && parts.every(p => p.length <= 240))
  assert.deepStrictEqual([0, 1, 4, 5, 6].map(nextReminder), [2, 5, 30, 60, 90].map(m => m * 60000))
})

// ---------- supplies ----------

test('supplies: nearest chests first, and what is short', () => {
  const idx = new ChestIndex()
  idx.update([10, 64, 0], new Map([['stone', 100]]))
  idx.update([2, 64, 0], new Map([['stone', 30], ['glass', 2]]))
  const r = idx.planWithdraw(new Map([['stone', 50], ['glass', 5]]), [0, 64, 0])
  assert.deepStrictEqual(r.take.map(t => [t.pos[0], t.item, t.count]), [[2, 'stone', 30], [2, 'glass', 2], [10, 'stone', 20]])
  assert.deepStrictEqual([...r.missing], [['glass', 3]])
})

test('supplies: a trip covers a whole pillar, never climbing without what it needs', () => {
  const steps = [
    { type: 'place', item: 'stone' },
    { type: 'pillar', from: 64, to: 70 },
    { type: 'place', item: 'glass' }, { type: 'place', item: 'glass' },
    { type: 'pillar', from: 70, to: 72 },
    { type: 'place', item: 'stone' },
    { type: 'unpillar', from: 72, to: 64 },
    { type: 'place', item: 'oak_planks' }
  ]
  const r = needsAhead(steps, 0, { have: new Map([['stone', 1]]) })
  assert.deepStrictEqual(Object.fromEntries(r.need), { glass: 2, stone: 1 })
  assert.strictEqual(r.scaffold, 8)
  assert.strictEqual(r.end, 7)
})

// ---------- the whole thing, in a simulated world ----------

function runIn (io, targets, opts = {}) {
  const lines = []
  const run = new SurvivalRun({ io, targets, opts: { owner: 'Owner', chatGap: 0, autoRecheck: 0, ...opts }, log: l => lines.push(l) })
  return { run, lines, done: run.run() }
}

function checkBuilt (io, targets) {
  const bad = []
  for (const [k, s] of targets) { const [x, y, z] = k.split(',').map(Number); if (base(io.get(x, y, z)) !== base(s)) bad.push(`${k}: wanted ${s}, got ${io.get(x, y, z)}`) }
  return bad
}

test('run: builds a house with stairs, logs, slabs and a torch from the chest, then tidies up', async () => {
  const targets = house({ h: 9, roof: 'oak_slab[type=bottom]' })
  targets.set('4,66,1', 'wall_torch[facing=south]')
  targets.set('3,69,-1', 'stone_brick_stairs[facing=south,half=top]')
  targets.set('2,67,-1', 'oak_log[axis=z]')
  targets.set('6,64,-1', 'oak_slab[type=double]')
  const items = billOfMaterials(targets).items
  items.set('dirt', 40)
  const io = new FakeIO({ bot: [-3, 64, -3], chests: [{ pos: [-5, 64, -5], items }] })
  const { done, lines } = runIn(io, targets, { ledgerFile: path.join(tmp, 'a.survival.json') })
  const r = await done
  assert.deepStrictEqual(checkBuilt(io, targets), [])
  assert.deepStrictEqual(r.failed, [])
  assert.deepStrictEqual(r.wrongRotation, [], 'stairs, logs and torch turned the right way')
  assert.strictEqual(io.get(3, 69, -1), 'stone_brick_stairs[facing=south,half=top,shape=straight]')
  assert.strictEqual(io.get(6, 64, -1), 'oak_slab[type=double]')
  assert.ok(io.scaffoldMax > 0, 'it used pillars')
  assert.strictEqual([...io.world.values()].filter(v => v === 'dirt').length, 0, 'no scaffolding left in the world')
  assert.ok(!fs.existsSync(path.join(tmp, 'a.survival.json')), 'scaffold record cleared')
  assert.strictEqual(io.items().size, 0, 'everything put back')
  assert.strictEqual(io.chests.get('-5,64,-5').items.get('dirt'), 40, 'all dirt back in the chest')
  assert.ok(io.lines.some(l => /got everything/.test(l)))
  assert.ok(lines.some(l => /Material list/.test(l)))
})

test('run: says what is missing, waits, and carries on after !recheck', async () => {
  const targets = house({ h: 5, roof: null, door: false })
  targets.set('4,66,-1', 'glass')
  targets.set('2,64,-1', 'glass')
  const items = billOfMaterials(targets).items
  items.delete('glass'); items.set('dirt', 10)
  const chest = { pos: [-5, 64, -5], items }
  const io = new FakeIO({ bot: [-3, 64, -3], chests: [chest] })
  const { done } = runIn(io, targets)
  // the owner restocks once the bot asks
  const poll = setInterval(() => {
    if (io.lines.some(l => /I'm missing 2 Glass\. Put them in one of my chests and type !recheck/.test(l))) {
      clearInterval(poll)
      io.chests.get('-5,64,-5').items.set('glass', 2)
      io.command('recheck')
    }
  }, 5)
  const r = await done
  clearInterval(poll)
  assert.deepStrictEqual(checkBuilt(io, targets), [])
  assert.deepStrictEqual(r.failed, [])
  assert.ok(io.lines.some(l => /short of 2 Glass/.test(l)), 'warned at the start')
  assert.ok(io.lines.some(l => /Got it/.test(l)))
  // everything else was built before it stopped to wait
  assert.ok(io.lines.indexOf(io.lines.find(l => /I'm missing/.test(l))) > 0)
})

test('run: !skip builds without the missing block', async () => {
  const targets = new Map([['0,64,0', 'stone'], ['1,64,0', 'gold_block'], ['2,64,0', 'stone']])
  const io = new FakeIO({ bot: [-3, 64, -3], chests: [{ pos: [-5, 64, -5], items: new Map([['stone', 2]]) }] })
  const { done } = runIn(io, targets)
  const poll = setInterval(() => { if (io.lines.some(l => /I'm missing/.test(l))) { clearInterval(poll); io.command('skip', 'gold_block') } }, 5)
  const r = await done
  clearInterval(poll)
  assert.strictEqual(io.get(0, 64, 0), 'stone'); assert.strictEqual(io.get(2, 64, 0), 'stone'); assert.strictEqual(io.get(1, 64, 0), 'air')
  assert.ok(io.lines.some(l => /building without Gold Block/.test(l)))
  assert.strictEqual(r.placed, 2)
})

test('run: with no scaffold blocks it asks for them before climbing', async () => {
  const targets = house({ h: 7, roof: null, door: false })
  const items = billOfMaterials(targets).items
  const io = new FakeIO({ bot: [-3, 64, -3], chests: [{ pos: [-5, 64, -5], items }] })
  const { done } = runIn(io, targets)
  const poll = setInterval(() => { if (io.lines.some(l => /I'm missing \d+ Dirt/.test(l))) { clearInterval(poll); io.chests.get('-5,64,-5').items.set('dirt', 30); io.command('recheck') } }, 5)
  const r = await done
  clearInterval(poll)
  assert.deepStrictEqual(checkBuilt(io, targets), [])
  assert.deepStrictEqual(r.failed, [])
})

test('run: takes down scaffolding left over from a crash first', async () => {
  const ledgerFile = path.join(tmp, 'b.survival.json')
  fs.writeFileSync(ledgerFile, JSON.stringify({ scaffoldBlock: 'dirt', scaffold: ['10,64,10', '10,65,10', '10,66,10'] }))
  const io = new FakeIO({ bot: [10, 67, 10], chests: [{ pos: [12, 64, 12], items: new Map([['stone', 1]]) }] })
  for (let y = 64; y <= 66; y++) io.set(10, y, 10, 'dirt')
  // the bot was left standing on top of its pillar
  const { done } = runIn(io, new Map([['14,64,14', 'stone']]), { ledgerFile })
  await done
  for (let y = 64; y <= 66; y++) assert.strictEqual(io.get(10, y, 10), 'air')
  assert.ok(!fs.existsSync(ledgerFile))
  assert.strictEqual(io.get(14, 64, 14), 'stone')
})

test('run: !stop takes the pillar down and leaves', async () => {
  const targets = house({ h: 12, roof: null, door: false })
  const items = billOfMaterials(targets).items; items.set('dirt', 30)
  const io = new FakeIO({ bot: [-3, 64, -3], chests: [{ pos: [-5, 64, -5], items }] })
  let run = null
  const step = io.pillarStep.bind(io)
  io.pillarStep = async (...a) => { const r = await step(...a); if (io.scaffoldCount === 4) run.onCommand({ cmd: 'stop', arg: '' }); return r }
  const started = runIn(io, targets); run = started.run
  const r = await started.done
  assert.ok(io.scaffoldMax >= 4)
  assert.ok(r.placed < targets.size, 'stopped before finishing')
  assert.strictEqual([...io.world.values()].filter(v => v === 'dirt').length, 0, 'pillar removed')
  assert.ok(io.lines.some(l => /Stopping/.test(l)))
  assert.ok(io.lines.some(l => /Stopped/.test(l)))
})

// ---------- web page settings ----------

test('web page: survival settings become the right command', () => {
  const McArgs = require('../src/ui/args')
  const a = McArgs.buildArgs({ action: 'build', origin: '0,64,0', mode: 'survival', owner: 'Steve', chests: '100 64 200; 104,64,200', scaffoldBlock: 'cobblestone', waitTimeout: '30', keepAtNight: true }, 'house.json')
  assert.deepStrictEqual(a.slice(4), ['--mode', 'survival', '--owner', 'Steve', '--chests', '100,64,200 104,64,200', '--scaffold-block', 'cobblestone', '--wait-timeout', '30', '--keep-building-at-night'])
  assert.ok(McArgs.validate({ action: 'build', origin: '0,64,0', mode: 'survival', chests: '100 64' }).chests)
  assert.ok(McArgs.validate({ action: 'build', origin: '0,64,0', mode: 'survival', clearArea: true }).clearArea)
})

test('run: takes a little food from the chest and puts it back at the end', async () => {
  const targets = new Map([['0,64,0', 'stone']])
  const io = new FakeIO({ bot: [-3, 64, -3], chests: [{ pos: [-5, 64, -5], items: new Map([['stone', 1], ['bread', 20]]) }] })
  let carried = 0
  const place = io.place.bind(io)
  io.place = async (...a) => { carried = io.items().get('bread') || 0; return place(...a) }
  await runIn(io, targets).done
  assert.strictEqual(carried, 8, 'carried 8 bread while building')
  assert.strictEqual(io.chests.get('-5,64,-5').items.get('bread'), 20, 'all bread back')
})

test('nearby and marked chest scans wait for terrain before inspecting blocks', async () => {
  const { createIO } = require('../src/survival/io')
  const { Vec3 } = require('vec3')
  for (const chests of [null, [[1, 64, 0]]]) {
    let loaded = false
    const bot = {
      registry: { blocksByName: { chest: { id: 1 } } },
      entity: { position: new Vec3(0, 64, 0) },
      async waitForChunksToLoad () { await Promise.resolve(); loaded = true },
      blockAt (p) { assert.ok(loaded); return { name: p.x ? 'chest' : 'air' } },
      findBlocks () { assert.ok(loaded); return [new Vec3(1, 64, 0)] }
    }
    assert.deepStrictEqual(await createIO(bot, { chests }).findChests(), [[1, 64, 0]])
  }
})

test('!recheck retries a chest that had no path at startup', async () => {
  const io = new FakeIO({ chests: [{ pos: [6, 64, 0], items: [['glass', 2]] }] })
  const lines = []
  const run = new SurvivalRun({ io, targets: [], opts: { owner: 'Owner', chatGap: 0 }, log: line => lines.push(line) })
  for (const [x, z] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) io.set(x, 64, z, 'oak_fence')
  await run.indexChests()
  assert.ok(lines.some(l => l.includes("can't find a way from 0 64 0 to 6 64 0")))
  assert.ok(lines.some(l => l.includes('contents unknown')))
  io.set(1, 64, 0, 'air')
  const waiting = run.waitForRestock(new Map([['glass', 2]]))
  run.onCommand({ cmd: 'recheck' })
  await waiting
  assert.strictEqual(run.chests.totals().get('glass'), 2)
})

test('marked ground suggests the chest above without opening unselected storage', async () => {
  const io = new FakeIO({ ground: 67, bot: [748, 68, 635], chests: [{ pos: [759, 68, 627], items: [['glass', 2]] }] })
  io.findChests = async () => [[759, 67, 627]]
  let opened = false
  io.openChest = async () => { opened = true }
  const lines = []
  const run = new SurvivalRun({ io, targets: [], log: line => lines.push(line) })
  await run.indexChests()
  assert.match(lines.join('\n'), /found grass_block\. Nearby: chest at 759 68 627/)
  assert.strictEqual(opened, false)
  assert.deepStrictEqual(io.feet(), [748, 68, 635])
})

test('can walk from the reported start to a chest above the mark on flat ground', async () => {
  const io = new FakeIO({ ground: 67, bot: [748, 68, 635], chests: [{ pos: [759, 68, 627], items: [['glass', 2]] }] })
  const run = new SurvivalRun({ io, targets: [], log: () => {} })
  await run.indexChests()
  assert.strictEqual(run.chests.totals().get('glass'), 2)
})
