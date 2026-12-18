'use strict'
const test = require('node:test')
const assert = require('node:assert')
const { Vec3 } = require('vec3')
const { createIO } = require('../src/survival/io')

// A fake bot that moves 0.2 blocks per tick along +x and records control-state changes.
function fakeBot (food) {
  const states = {}; const seen = { sneak: false, sprint: false }
  const bot = {
    food, registry: {}, entity: { position: new Vec3(0.5, 64, 0.5), velocity: new Vec3(0, 0, 0), onGround: true },
    setControlState (k, v) { states[k] = v; if (v && k in seen) seen[k] = true },
    clearControlStates () { for (const k in states) states[k] = false },
    look: async () => {},
    blockAt: () => ({ name: 'air', position: new Vec3(0, 0, 0), getProperties: () => ({}) }),
    waitForTicks: async () => { if (states.forward) bot.entity.position.x += states.sprint ? 0.3 : 0.2 }
  }
  return { bot, seen }
}

test('walking a straight path sprints and never sneaks until the last step', async () => {
  const { bot, seen } = fakeBot(20)
  const io = createIO(bot)
  const seenSneak = []
  const orig = bot.setControlState
  bot.setControlState = (k, v) => { if (k === 'sneak' && v) seenSneak.push(bot.entity.position.x); orig.call(bot, k, v) }
  await io.walkPath([[0, 64, 0], [1, 64, 0], [2, 64, 0], [3, 64, 0], [4, 64, 0]])
  assert.ok(seen.sprint, 'should sprint on the straight part')
  assert.ok(seenSneak.every(x => x > 3), 'only the final step may sneak')
})

test('low food: walks normally, no sprint', async () => {
  const { bot, seen } = fakeBot(6)
  await createIO(bot).walkPath([[0, 64, 0], [1, 64, 0], [2, 64, 0], [3, 64, 0]])
  assert.strictEqual(seen.sprint, false)
})

test('placing against a chest crouches for the click and closes any open menu', async () => {
  const { bot } = fakeBot(20)
  const log = []
  const chest = { name: 'chest', position: new Vec3(5, 64, 5), getProperties: () => ({}) }
  bot.blockAt = () => chest
  bot.lookAt = async () => {}
  bot.heldItem = { name: 'stone' }
  bot.on = () => {}; bot.removeListener = () => {}
  bot.currentWindow = { id: 1 }
  bot.closeWindow = () => { log.push('close'); bot.currentWindow = null }
  const orig = bot.setControlState
  bot.setControlState = (k, v) => { if (k === 'sneak') log.push('sneak:' + v); orig.call(bot, k, v) }
  bot._genericPlace = async () => { log.push('place') }
  await createIO(bot).place({ pos: [5, 65, 5], refPos: [5, 64, 5], face: [0, 1, 0], hit: [0.5, 1, 0.5], item: 'stone' })
  assert.deepStrictEqual(log, ['close', 'sneak:true', 'place', 'sneak:false'])
})

for (const support of ['furnace', 'smoker', 'chest', 'barrel', 'stone']) {
  test('pillaring on ' + support + ' sets sneak before jumping only for interactive supports', async () => {
    const { bot } = fakeBot(20)
    const controls = {}
    const events = []
    const crouch = support !== 'stone'
    let placed = false
    const start = support === 'chest' ? 63.875 : 64
    bot.entity.position.y = start
    bot.heldItem = { name: 'dirt' }
    bot.blockAt = position => ({ position, name: position.y === 63 ? support : placed ? 'dirt' : 'air' })
    bot.setControlState = (key, value) => {
      controls[key] = value
      if (value) events.push(key)
    }
    bot.waitForTicks = async n => {
      if (controls.jump) {
        assert.strictEqual(!!controls.sneak, crouch)
        bot.entity.position.y += 0.21 * n
        bot.entity.onGround = false
      } else if (placed) {
        bot.entity.position.y = 65
        bot.entity.onGround = true
      }
    }
    let update
    bot.on = (name, fn) => { update = fn }
    bot.removeListener = () => {}
    bot._genericPlace = async ref => {
      assert.strictEqual(ref.name, support)
      assert.strictEqual(!!controls.sneak, crouch)
      assert.ok(bot.entity.position.y >= 65)
      events.push('place')
      placed = true
      update(null, bot.blockAt(new Vec3(0, 64, 0)))
    }
    await createIO(bot).pillarStep('dirt')
    assert.deepStrictEqual(events, crouch ? ['sneak', 'jump', 'place'] : ['jump', 'place'])
    assert.ok(!controls.sneak && !controls.jump)
  })
}

test('a failed scaffold jump releases sneak and jump', async () => {
  const { bot } = fakeBot(20)
  const controls = {}
  bot.heldItem = { name: 'dirt' }
  bot.blockAt = position => ({ position, name: position.y === 63 ? 'barrel' : 'air' })
  bot.setControlState = (key, value) => { controls[key] = value }
  bot.waitForTicks = async () => { if (controls.jump) throw new Error('interrupted') }
  await assert.rejects(createIO(bot).pillarStep('dirt'), /interrupted/)
  assert.deepStrictEqual(controls, { sneak: false, jump: false })
})
