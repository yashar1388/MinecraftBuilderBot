'use strict'
// Survival mode: the bridge between the run loop (src/survival/run.js) and a
// real Mineflayer bot. Everything here talks to the server; everything else
// is plain logic that is tested with a simulated world.

const { Vec3 } = require('vec3')
const { cellOf } = require('./world')
const { listenForCommands } = require('./commands')

const CONTAINERS = ['chest', 'trapped_chest', 'barrel']
const BAD_FOOD = /^(rotten_flesh|spider_eye|poisonous_potato|pufferfish|chorus_fruit|suspicious_stew)$/
const TOOL = /(_pickaxe|_axe|_shovel|_hoe|^shears)$/
// Blocks that do something when right-clicked: placing against them needs sneak held.
const USABLE = /(^|_)(chest|barrel|furnace|blast_furnace|smoker|crafting_table|anvil|enchanting_table|grindstone|loom|stonecutter|cartography_table|smithing_table|brewing_stand|hopper|dropper|dispenser|shulker_box|ender_chest|lectern|beacon|jukebox|note_block|bed|door|trapdoor|fence_gate|button|lever|repeater|comparator|cauldron|composter|bell|decorated_pot|crafter)$|_(bed|door|trapdoor|fence_gate|button|shulker_box|sign|hanging_sign)$/
const HORIZ = [[1, 0], [-1, 0], [0, 1], [0, -1]]

function withTimeout (promise, ms, what) {
  let t
  return Promise.race([promise, new Promise((resolve, reject) => { t = setTimeout(() => reject(new Error(`${what} took too long`)), ms) })]).finally(() => clearTimeout(t))
}

function createIO (bot, { owner = null, chests = null, chestArea = null, searchRadius = 16, log = () => {} } = {}) {
  const v = p => new Vec3(p[0], p[1], p[2])
  const registry = bot.registry
  const ticks = n => bot.waitForTicks(n)

  function stateAt (x, y, z) {
    const b = bot.blockAt(new Vec3(x, y, z))
    if (!b) return null
    const props = b.getProperties ? b.getProperties() : {}
    const keys = Object.keys(props)
    return keys.length ? `${b.name}[${keys.map(k => `${k}=${props[k]}`).join(',')}]` : b.name
  }

  // The cell the bot's feet are in (standing on a slab puts them in the cell above it).
  function feet () {
    const p = bot.entity.position
    const x = Math.floor(p.x); const z = Math.floor(p.z)
    let y = Math.floor(p.y + 0.01)
    if (!cellOf(stateAt(x, y, z)).pass) y++
    return [x, y, z]
  }

  async function stop () { bot.clearControlStates() }

  // Walk one cell (feet cell `from` -> `to`), using normal physics.
  // Sprinting needs more than 6 food points (unknown food counts as fine).
  const canSprint = () => (bot.food == null ? 20 : bot.food) > 6

  // `last`: the final cell of the path, where it must stop on the spot (sneaking
  // only then); on the way it just keeps walking, and sprints when the next step
  // continues in the same direction (so a sprint never has to turn on a narrow bridge).
  async function stepTo (from, to, last = true, straight = false) {
    const target = new Vec3(to[0] + 0.5, to[1], to[2] + 0.5)
    const up = to[1] > from[1]; const drop = to[1] < from[1]
    const limit = Date.now() + 3500 + 500 * Math.abs(to[1] - from[1])
    for (;;) {
      const p = bot.entity.position
      const dx = target.x - p.x; const dz = target.z - p.z
      const hd = Math.hypot(dx, dz)
      if (hd < 0.25 && Math.abs(p.y - target.y) < 0.55 && bot.entity.onGround) break
      if (Date.now() > limit) { await stop(); throw new Error(`stuck walking to ${to.join(' ')}`) }
      await bot.look(Math.atan2(-dx, -dz), 0, true)
      bot.setControlState('forward', hd > 0.15)
      // only the very last step sneaks, so it doesn't overshoot or walk off an edge
      bot.setControlState('sneak', last && !drop && hd < 0.8)
      bot.setControlState('sprint', !last && straight && !drop && canSprint())
      bot.setControlState('jump', up && p.y < target.y - 0.3 && hd < 1.4)
      await ticks(1)
    }
    if (last) { bot.setControlState('forward', false); bot.setControlState('sneak', false); bot.setControlState('sprint', false) }
    bot.setControlState('jump', false)
  }

  async function walkPath (path) {
    try {
      for (let i = 1; i < path.length; i++) {
        const a = path[i - 1]; const b = path[i]; const c = path[i + 1]
        const straight = !!c && c[0] - b[0] === b[0] - a[0] && c[2] - b[2] === b[2] - a[2] && c[1] >= b[1]
        await stepTo(a, b, i === path.length - 1, straight)
      }
    } finally { await stop() }
    for (let i = 0; i < 10 && Math.hypot(bot.entity.velocity.x, bot.entity.velocity.z) > 0.01; i++) await ticks(1)
  }

  function findItem (name) { return bot.inventory.items().find(i => i.name === name) }
  async function equip (name) {
    if (bot.heldItem && bot.heldItem.name === name) return
    const it = findItem(name)
    if (!it) throw new Error(`no ${name} in my inventory`)
    await bot.equip(it, 'hand')
  }

  // Click `face` of the block at refPos at point `hit` (0..1 on that block).
  async function click (refPos, face, hit, look) {
    const ref = bot.blockAt(v(refPos))
    if (!ref) throw new Error('that part of the world isn\'t loaded')
    if (look) await bot.look(look.yaw, look.pitch, true)
    else await bot.lookAt(ref.position.offset(hit[0], hit[1], hit[2]), true)
    await ticks(2) // the rotation is sent on the next tick; the server must have it first
    // Right-clicking a chest, door, etc. would open/use it: crouch so it places instead.
    const crouch = USABLE.test(ref.name)
    if (crouch) { bot.setControlState('sneak', true); await ticks(2) }
    try {
      await bot._genericPlace(ref, v(face), { forceLook: 'ignore', delta: v(hit), swingArm: 'right' })
    } finally {
      if (crouch) bot.setControlState('sneak', false)
      await closeMenu()
    }
  }

  // A menu left open blocks placing: close it if there is one.
  async function closeMenu () {
    if (!bot.currentWindow) return
    try { bot.closeWindow(bot.currentWindow) } catch {}
    await ticks(2)
  }

  function waitForChange (pos, ms = 1500) {
    const before = stateAt(...pos)
    const ev = `blockUpdate:${v(pos)}`
    return new Promise(resolve => {
      const done = () => { clearTimeout(t); bot.removeListener(ev, on); resolve(stateAt(...pos)) }
      const on = (o, n) => { if (!n || stateAt(...pos) !== before) done() }
      const t = setTimeout(done, ms)
      bot.on(ev, on)
    })
  }

  async function place ({ pos, refPos, face, hit, look, item }) {
    await closeMenu()
    await equip(item)
    const changed = waitForChange(pos)
    await click(refPos, face, hit, look)
    return changed
  }

  async function equipBestFor (block) {
    let best = null; let bestTime = block.digTime(null, false, false, false, [], {})
    for (const it of bot.inventory.items()) {
      if (!TOOL.test(it.name)) continue
      const t = block.digTime(it.type, false, false, false, [], {})
      if (t < bestTime) { best = it; bestTime = t }
    }
    if (best) await bot.equip(best, 'hand')
    else if (bot.heldItem && TOOL.test(bot.heldItem.name)) await bot.unequip('hand')
  }

  async function dig (pos) {
    const b = bot.blockAt(v(pos))
    if (!b || cellOf(stateAt(...pos)).pass) return
    if (!bot.canDigBlock(b)) throw new Error(`can't dig ${b.name} at ${pos.join(' ')}`)
    await equipBestFor(b)
    await bot.dig(b, true)
  }

  async function landed (minY, maxTicks = 30) {
    for (let i = 0; i < maxTicks; i++) {
      if (bot.entity.onGround && bot.entity.position.y >= minY - 0.05) return true
      await ticks(1)
    }
    return bot.entity.onGround
  }

  // Jump and put a block under the feet: the bot ends up one block higher.
  async function pillarStep (item) {
    await closeMenu()
    await equip(item)
    const [x, y, z] = feet()
    const y0 = bot.entity.position.y
    await bot.look(bot.entity.yaw, -Math.PI / 2, true)
    await ticks(1)
    for (let attempt = 0; attempt < 2; attempt++) {
      const support = bot.blockAt(new Vec3(x, y - 1, z))
      if (!support) throw new Error('the block under me is not loaded')
      const crouch = USABLE.test(support.name)
      try {
        // Send sneak before takeoff and hold it through the placement packet.
        if (crouch) { bot.setControlState('sneak', true); await ticks(2) }
        bot.setControlState('jump', true)
        // A chest is shorter than a full block. Clear the new block's top.
        for (let i = 0; i < 20 && bot.entity.position.y < y + 1; i++) await ticks(1)
        bot.setControlState('jump', false)
        if (bot.entity.position.y >= y + 1) {
          const changed = waitForChange([x, y, z])
          await bot._genericPlace(support, new Vec3(0, 1, 0), { forceLook: 'ignore', delta: new Vec3(0.5, 1, 0.5), swingArm: 'right' })
          await changed
        }
      } finally {
        bot.setControlState('jump', false)
        if (crouch) bot.setControlState('sneak', false)
        await closeMenu()
      }
      await landed(y + 1)
      if (cellOf(stateAt(x, y, z)).stand) return
      await landed(y0)
    }
    throw new Error('couldn\'t place a block under myself')
  }

  // Dig the block under the feet and drop onto the next one.
  async function digBelow () {
    const [x, y, z] = feet()
    const b = bot.blockAt(new Vec3(x, y - 1, z))
    if (!b) throw new Error('nothing below me')
    await equipBestFor(b)
    await bot.dig(b, true)
    // wait for the fall to start, then to land
    for (let i = 0; i < 20 && bot.entity.position.y > y - 0.5; i++) await ticks(1)
    await landed(-Infinity, 40)
  }

  // Walk over dropped items close by so they're picked up.
  async function collectDrops (radius = 4) {
    const start = bot.entity.position.clone()
    const drops = Object.values(bot.entities).filter(e => e.name === 'item' && e.position.distanceTo(start) < radius && Math.abs(e.position.y - start.y) < 1.5)
    for (const e of drops) {
      const until = Date.now() + 1500
      while (bot.entities[e.id] && Date.now() < until) {
        const dx = e.position.x - bot.entity.position.x; const dz = e.position.z - bot.entity.position.z
        if (Math.hypot(dx, dz) < 0.3) break
        await bot.look(Math.atan2(-dx, -dz), 0, true)
        // sneak only when there's no floor just ahead (never walk off an edge for an item)
        const p = bot.entity.position; const d = Math.hypot(dx, dz) || 1
        const ahead = bot.blockAt(new Vec3(Math.floor(p.x + dx / d * 0.8), Math.floor(p.y) - 1, Math.floor(p.z + dz / d * 0.8)))
        bot.setControlState('sneak', !ahead || cellOf(stateAt(ahead.position.x, ahead.position.y, ahead.position.z)).pass)
        bot.setControlState('forward', true)
        await ticks(1)
      }
      await stop()
    }
    await ticks(5)
  }

  function items () {
    const m = new Map()
    for (const it of bot.inventory.items()) m.set(it.name, (m.get(it.name) || 0) + it.count)
    return m
  }

  // Both halves of a double chest open the same inventory: keep one.
  function dedupe (positions) {
    const keep = []; const seen = new Set()
    for (const p of positions) {
      const k = p.join(',')
      if (seen.has(k)) continue
      seen.add(k)
      const b = bot.blockAt(v(p))
      const props = b && b.getProperties ? b.getProperties() : {}
      if (props.type === 'left' || props.type === 'right') {
        for (const [dx, dz] of HORIZ) {
          const q = [p[0] + dx, p[1], p[2] + dz]
          const o = bot.blockAt(v(q))
          if (o && o.name === b.name && o.getProperties().facing === props.facing && o.getProperties().type !== 'single' && o.getProperties().type !== props.type) seen.add(q.join(','))
        }
      }
      keep.push(p)
    }
    return keep
  }

  async function findChests () {
    // Spawn can precede terrain packets, especially through a proxy.
    try { await bot.waitForChunksToLoad() } catch (err) {
      log(`Nearby terrain isn't fully loaded (${err.message}). Checking loaded blocks only.`)
    }
    log(`Checking supply chests from ${feet().join(' ')}.`)
    if (chests && chests.length) return dedupe(chests)
    const ids = CONTAINERS.map(n => registry.blocksByName[n] && registry.blocksByName[n].id).filter(id => id !== undefined)
    let center = bot.entity.position; let maxDistance = searchRadius; let inside = () => true
    if (chestArea) {
      const [a, b] = chestArea
      const lo = [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.min(a[2], b[2])]
      const hi = [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.max(a[2], b[2])]
      center = new Vec3((lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2)
      maxDistance = Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) / 2 + 2
      inside = p => p.x >= lo[0] && p.x <= hi[0] && p.y >= lo[1] && p.y <= hi[1] && p.z >= lo[2] && p.z <= hi[2]
    }
    const found = bot.findBlocks({ point: center, matching: ids, maxDistance, count: 256 }).filter(inside)
    return dedupe(found.map(p => [p.x, p.y, p.z]))
  }

  async function openChest (pos) {
    const b = bot.blockAt(v(pos))
    if (!b || !CONTAINERS.includes(b.name)) throw new Error(`no chest at ${pos.join(' ')} any more`)
    const w = await withTimeout(bot.openContainer(b), 5000, 'opening the chest (is a block on top of it?)')
    const inChest = () => { const m = new Map(); for (const it of w.containerItems()) m.set(it.name, (m.get(it.name) || 0) + it.count); return m }
    return {
      items: inChest,
      async withdraw (item, n) {
        const before = inChest().get(item) || 0
        const id = registry.itemsByName[item].id
        let left = Math.min(n, before)
        while (left > 0) {
          const step = Math.min(left, registry.itemsByName[item].stackSize || 64)
          try { await w.withdraw(id, null, step) } catch (e) { if (/full/i.test(e.message)) break; throw e }
          left -= step
        }
        return before - (inChest().get(item) || 0)
      },
      async deposit (item, n) {
        const it = registry.itemsByName[item]
        const have = items().get(item) || 0
        try { await w.deposit(it.id, null, Math.min(n, have)) } catch {}
        return have - (items().get(item) || 0)
      },
      async close () { try { w.close() } catch {} await closeMenu() }
    }
  }

  async function eat () {
    const foods = registry.foodsByName || {}
    const food = bot.inventory.items().filter(i => foods[i.name] && !BAD_FOOD.test(i.name)).sort((a, b) => (foods[b.name].foodPoints || 0) - (foods[a.name].foodPoints || 0))[0]
    if (!food) return false
    try { await bot.equip(food, 'hand'); await bot.consume(); return true } catch { return false }
  }

  return {
    feet,
    closeMenu,
    blockState: stateAt,
    walkPath,
    place,
    dig,
    pillarStep,
    digBelow,
    collectDrops,
    items,
    emptySlots: () => bot.inventory.emptySlotCount(),
    gone: () => Boolean(bot._mcbEnded),
    isFood: name => !!(registry.foodsByName || {})[name] && !BAD_FOOD.test(name),
    findChests,
    openChest,
    chat: text => bot.chat(text),
    status: () => ({ health: bot.health, food: bot.food, timeOfDay: bot.time && bot.time.timeOfDay, difficulty: bot.game.difficulty, gameMode: bot.game.gameMode }),
    eat,
    onCommand: fn => listenForCommands(bot, owner, fn, log),
    onDeath: fn => bot.on('death', fn),
    sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
    now: () => Date.now()
  }
}

module.exports = { createIO }
