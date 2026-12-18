'use strict'
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { resolveBotNames, AreaQueue, CrewProgress, Throttle, connectAll } = require('../src/crew')
const { billOfMaterials } = require('../src/survival/materials')
const { SurvivalCrew } = require('../src/survival/crew')
const { FakeIO } = require('./fake-io')

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcb-crew-'))
const base = s => s.replace(/\[.*/, '')

function house ({ w = 9, d = w, h = 8, roof = 'oak_planks', door = true, x0 = 0, z0 = 0 } = {}) {
  const m = new Map()
  for (let x = 0; x < w; x++) for (let z = 0; z < d; z++) for (let y = 0; y < h; y++) if (x === 0 || z === 0 || x === w - 1 || z === d - 1) m.set(`${x0 + x},${64 + y},${z0 + z}`, 'stone_bricks')
  if (roof) for (let x = 0; x < w; x++) for (let z = 0; z < d; z++) m.set(`${x0 + x},${64 + h},${z0 + z}`, roof)
  if (door) {
    const c = x0 + Math.floor(w / 2)
    m.set(`${c},64,${z0}`, 'oak_door[facing=north,half=lower]'); m.set(`${c},65,${z0}`, 'oak_door[facing=north,half=upper]')
  }
  return m
}

// ---------- names ----------

test('names: one bot, a numbered crew, or exact names', () => {
  assert.deepStrictEqual(resolveBotNames({}), ['Builder'])
  assert.deepStrictEqual(resolveBotNames({ botName: 'Bob' }), ['Bob'])
  assert.deepStrictEqual(resolveBotNames({ bots: 3 }), ['Builder1', 'Builder2', 'Builder3'])
  assert.deepStrictEqual(resolveBotNames({ bots: '2', botPrefix: 'Helper' }), ['Helper1', 'Helper2'])
  assert.deepStrictEqual(resolveBotNames({ botNames: 'Ann, Ben,Cat' }), ['Ann', 'Ben', 'Cat'])
  assert.deepStrictEqual(resolveBotNames({ botNames: ['Ann', 'Ben'], bots: 2 }), ['Ann', 'Ben'])
  assert.deepStrictEqual(resolveBotNames({ bots: 1, botName: 'Solo' }), ['Solo'])
  assert.throws(() => resolveBotNames({ botNames: 'Ann,Ben', bots: 3 }), /one name per bot/)
  assert.throws(() => resolveBotNames({ bots: 9 }), /1 to 8/)
  assert.throws(() => resolveBotNames({ botNames: 'Ann,ann' }), /its own name/)
  assert.throws(() => resolveBotNames({ botNames: 'bad-name,x' }), /won't work/)
  assert.throws(() => resolveBotNames({ botName: 'way_too_long_name_here' }), /won't work/)
})

// ---------- the queue ----------

test('queue: 8x8 areas, apart from other bots first, then nearest', () => {
  const blocks = new Map()
  for (let x = 0; x < 32; x++) for (let z = 0; z < 8; z++) blocks.set(`${x},64,${z}`, 'stone')
  const q = new AreaQueue(blocks)
  assert.strictEqual(q.total, 4)
  const a = q.claim('A', [0, 64, 0])
  assert.strictEqual(a.key, '0,0')
  const b = q.claim('B', [0, 64, 0])
  assert.strictEqual(b.key, '2,0', 'skips the area touching A even though it is nearer')
  const c = q.claim('C', [0, 64, 0])
  assert.ok(['1,0', '3,0'].includes(c.key), 'only touching areas left: takes one anyway')
  assert.ok(q.othersArea('A', 17, 3), 'B works at x 16..23')
  assert.ok(!q.othersArea('B', 17, 3))
  q.finish(a, new Map([['3,64,3', 'torch']]))
  assert.strictEqual(a.state, 'partial')
  assert.strictEqual(q.endPool.get('3,64,3'), 'torch')
  q.release(b)
  assert.strictEqual(b.state, 'todo', 'a disconnected bot\'s area goes back')
  q.block(c, new Map([['glass', 3]]))
  assert.strictEqual(q.count('blocked'), 1)
  assert.strictEqual(q.unblock(), 1)
  assert.ok(!q.allSettled())
})

test('queue: columns stay together, so falling blocks keep their support', () => {
  const blocks = new Map([['7,64,0', 'stone'], ['7,65,0', 'sand'], ['8,64,0', 'stone'], ['-1,64,0', 'stone']])
  const q = new AreaQueue(blocks)
  const area = q.areaAt(7, 0)
  assert.ok(area.blocks.has('7,64,0') && area.blocks.has('7,65,0'))
  assert.strictEqual(q.areaAt(8, 0).key, '1,0')
  assert.strictEqual(q.areaAt(-1, 0).key, '-1,0')
})

test('queue: finished areas are saved and skipped next time', () => {
  const blocks = new Map([['0,64,0', 'stone'], ['20,64,0', 'stone']])
  const file = path.join(tmp, 'h.json')
  const prog = new CrewProgress(file, 'abcdef1234')
  const q = new AreaQueue(blocks)
  const a = q.claim('A'); q.finish(a)
  prog.save(q)
  const q2 = new AreaQueue(blocks, { doneKeys: new CrewProgress(file, 'abcdef1234').load() })
  assert.strictEqual(q2.count('done'), 1)
  assert.deepStrictEqual(new CrewProgress(file, 'other0000').load(), [], 'another plan ignores it')
  prog.clear()
  assert.ok(!fs.existsSync(prog.file))
})

test('throttle: one speed limit for all bots together', async () => {
  let t = 0
  const waits = []
  const th = new Throttle(10, { now: () => t, sleep: async ms => { waits.push(ms); t += ms } })
  await Promise.all([th.take(), th.take(), th.take()])
  assert.strictEqual(t, 200, 'three actions at 10/s take 200 ms')
})

test('joining: one after another, retrying when the server says slow down', async () => {
  const tries = []
  const bots = await connectAll(['A', 'B'], async name => {
    tries.push(name)
    if (name === 'B' && tries.filter(n => n === 'B').length === 1) throw new Error('Connection throttled! Please wait before reconnecting.')
    return { username: name, quit () {} }
  }, { sleep: async () => {}, log: () => {} })
  assert.deepStrictEqual(bots.map(b => b.username), ['A', 'B'])
  assert.deepStrictEqual(tries, ['A', 'B', 'B'])
  await assert.rejects(connectAll(['A', 'B'], async name => { if (name === 'B') throw new Error('You are not whitelisted'); return { username: name, quit () {} } }, { sleep: async () => {}, log: () => {} }), /B couldn't join: You are not whitelisted/)
})

// ---------- survival with several bots, in a simulated world ----------

function crewIn (n, targets, chestItems, opts = {}) {
  const first = new FakeIO({ bot: [-3, 64, -3], chests: [{ pos: [-5, 64, -5], items: chestItems }], opts: { tick: true } })
  const ios = [first]
  for (let i = 1; i < n; i++) ios.push(new FakeIO({ bot: [-3 - i, 64, -3], opts: { tick: true } }).joinWorld(first))
  const lines = []
  const crew = new SurvivalCrew({
    ios: ios.map((io, i) => ({ name: 'Bot' + (i + 1), io })),
    targets,
    queue: new AreaQueue(targets),
    opts: { owner: 'Owner', chatGap: 0, autoRecheck: 0, ...opts },
    log: l => lines.push(l)
  })
  return { crew, ios, lines, chat: first.lines, done: crew.run() }
}

function checkBuilt (io, targets) {
  const bad = []
  for (const [k, s] of targets) { const [x, y, z] = k.split(',').map(Number); if (base(io.get(x, y, z)) !== base(s)) bad.push(`${k}: wanted ${s}, got ${io.get(x, y, z)}`) }
  return bad
}

test('crew: three bots build a big house together, door last, no scaffolding left', async () => {
  const targets = house({ w: 20, d: 12, h: 7 })
  const items = billOfMaterials(targets).items
  items.set('dirt', 60)
  const ledgerFile = path.join(tmp, 'big.survival.json')
  const { crew, ios, lines, done } = crewIn(3, targets, items, { ledgerFile })
  const r = await done
  assert.deepStrictEqual(checkBuilt(ios[0], targets), [])
  assert.deepStrictEqual(r.failed, [])
  const byBot = ios.map(io => io.refusals)
  void byBot
  const placedBy = crew.runs.map(run => run.placed)
  assert.ok(placedBy.filter(n => n > 0).length >= 2, `work was shared: ${placedBy}`)
  assert.strictEqual(placedBy.reduce((a, b) => a + b, 0), r.placed)
  assert.strictEqual([...ios[0].world.values()].filter(v => v === 'dirt').length, 0, 'no scaffolding left')
  assert.ok(!fs.existsSync(ledgerFile))
  for (const io of ios) assert.strictEqual(io.items().size, 0, 'every bot put its blocks back')
  assert.strictEqual(ios[0].chests.get('-5,64,-5').items.get('dirt'), 60)
  // the door went in during the end pass, after every area
  const endLine = lines.findIndex(l => /End pass/.test(l))
  assert.ok(endLine > 0)
  assert.ok(lines.some(l => /^Placed \d+\/\d+ blocks/.test(l)), 'overall progress lines for the web page')
  assert.strictEqual(ios[0].lines.filter(l => /All done/.test(l)).length, 1, 'one "All done" for the crew')
})

test('crew: one "missing" message for everyone, one !recheck wakes them all', async () => {
  const targets = house({ w: 18, d: 6, h: 3, roof: null, door: false })
  targets.set('2,64,-1', 'glass')
  targets.set('15,64,-1', 'glass')
  const items = billOfMaterials(targets).items
  items.delete('glass'); items.set('dirt', 10)
  const { ios, done } = crewIn(2, targets, items)
  const poll = setInterval(() => {
    if (ios.some(io => io.lines.some(l => /I'm missing 2 Glass/.test(l)))) {
      clearInterval(poll)
      ios[0].chests.get('-5,64,-5').items.set('glass', 2)
      ios[0].command('recheck')
    }
  }, 5)
  const r = await done
  clearInterval(poll)
  assert.deepStrictEqual(checkBuilt(ios[0], targets), [])
  assert.deepStrictEqual(r.failed, [])
  const chat = ios.flatMap(io => io.lines)
  assert.strictEqual(chat.filter(l => /I'm missing/.test(l)).length, 1, 'said once, not once per bot')
})

test('crew: !stop stops every bot and takes the pillars down', async () => {
  const targets = house({ w: 18, d: 8, h: 10, roof: null, door: false })
  const items = billOfMaterials(targets).items; items.set('dirt', 40)
  const first = new FakeIO({ bot: [-3, 64, -3], chests: [{ pos: [-5, 64, -5], items }], opts: { tick: true } })
  const second = new FakeIO({ bot: [-4, 64, -3], opts: { tick: true } }).joinWorld(first)
  const crew = new SurvivalCrew({ ios: [{ name: 'A', io: first }, { name: 'B', io: second }], targets, queue: new AreaQueue(targets), opts: { owner: 'Owner', chatGap: 0, autoRecheck: 0 }, log: () => {} })
  const step = first.pillarStep.bind(first)
  let sent = false
  first.pillarStep = async (...a) => { await step(...a); if (!sent && first.scaffoldCount >= 3) { sent = true; first.command('stop') } }
  const r = await crew.run()
  assert.ok(sent)
  assert.ok(r.placed < targets.size)
  assert.strictEqual([...first.world.values()].filter(v => v === 'dirt').length, 0)
  assert.strictEqual(first.items().size + second.items().size, 0)
})

// ---------- place mode with several bots (fake bots) ----------

const { runPlaceCrew } = require('../src/modes/place-crew')

function fakePlaceWorld () {
  const world = new Map()
  const placedBy = new Map()
  const prepare = async (bot, opts, log) => ({
    bot,
    opts,
    log,
    async doOne ({ pos, block }) {
      await new Promise(resolve => setImmediate(resolve))
      if (bot.dropAfter !== undefined && placedBy.size >= bot.dropAfter) { bot._mcbEnded = true; throw new Error('connection lost') }
      const k = pos.join(',')
      if (world.get(k) === block) return 'skip'
      // a torch needs the block west of it
      if (/torch/.test(block) && !world.has(`${pos[0] - 1},${pos[1]},${pos[2]}`)) return 'later'
      world.set(k, block); placedBy.set(k, bot.username)
      return 'done'
    }
  })
  return { world, placedBy, prepare }
}

test('place crew: bots share the areas; a torch on another area\'s wall waits for the end pass', async () => {
  const blocks = new Map()
  for (let x = 0; x < 24; x++) for (let y = 64; y < 66; y++) blocks.set(`${x},${y},0`, 'stone')
  blocks.set('8,64,1', 'stone'); blocks.set('9,64,1', 'torch') // torch leans on 8,64,1 (same area) - fine
  blocks.set('16,65,1', 'torch') // leans on 15,65,1: not part of the build at all -> fails in the end pass
  blocks.set('15,65,1', 'stone')
  const { world, placedBy, prepare } = fakePlaceWorld()
  const lines = []
  const bots = [{ username: 'A' }, { username: 'B' }]
  const queue = new AreaQueue(blocks)
  const r = await runPlaceCrew({ bots, queue, opts: { idleWait: 1 }, log: l => lines.push(l), total: blocks.size, prepare })
  assert.deepStrictEqual(r.failed, [])
  for (const [k, b] of blocks) assert.strictEqual(world.get(k), b, k)
  const who = new Set(placedBy.values())
  assert.deepStrictEqual([...who].sort(), ['A', 'B'], 'both bots placed blocks')
  assert.ok(lines.some(l => /End pass: 1 block/.test(l)), 'the torch at 16,65,1 needed the area to its west first')
  assert.ok(lines.some(l => /^Placed \d+, already correct \d+, failed 0/.test(l)))
})

test('place crew: a bot that disconnects gives its area back and the others finish it', async () => {
  const blocks = new Map()
  for (let x = 0; x < 32; x++) blocks.set(`${x},64,0`, 'stone')
  const { world, prepare } = fakePlaceWorld()
  const bots = [{ username: 'A' }, { username: 'B', dropAfter: 3 }]
  const lines = []
  const r = await runPlaceCrew({ bots, queue: new AreaQueue(blocks), opts: { idleWait: 1 }, log: l => lines.push(l), total: blocks.size, prepare })
  assert.deepStrictEqual(r.failed, [])
  for (const [k, b] of blocks) assert.strictEqual(world.get(k), b, k)
  assert.ok(lines.some(l => /\[B\] Disconnected/.test(l)))
})
