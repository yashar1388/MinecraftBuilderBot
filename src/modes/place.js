'use strict'
const { Vec3 } = require('vec3')
const { baseName } = require('../buildfile')
const { sleep } = require('../bot')

const AIR = new Set(['air', 'cave_air', 'void_air'])
const REPLACEABLE = new Set(['air', 'cave_air', 'void_air', 'water', 'lava', 'short_grass', 'grass', 'tall_grass',
  'fern', 'large_fern', 'dead_bush', 'snow', 'seagrass', 'tall_seagrass', 'vine', 'fire'])

// Blocks whose item has another name. "_wall_" variants come from placing the
// normal item against the side of a block.
function itemNameFor (block) {
  const special = { redstone_wire: 'redstone', tripwire: 'string', water: 'water_bucket', lava: 'lava_bucket' }
  if (special[block]) return special[block]
  return block.replace('_wall_', '_').replace(/^wall_/, '')
}

// Neighbour order: below first (most natural), then sides, then above.
const FACES = [new Vec3(0, -1, 0), new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1), new Vec3(0, 1, 0)]

/**
 * Gets one bot ready for place mode (creative, flying). Returns a context for placeItems.
 */
async function preparePlaceBot (bot, opts, log) {
  const Item = require('prismarine-item')(bot.registry)

  if (bot.game.gameMode !== 'creative') {
    log(`${bot.username} is in ${bot.game.gameMode}, switching it to creative (needs op)...`)
    bot.chat(`/gamemode creative ${bot.username}`)
    await sleep(1000)
    if (bot.game.gameMode !== 'creative') throw new Error(`Place mode needs creative. Run: /gamemode creative ${bot.username}`)
  }
  bot.creative.startFlying()

  const ctx = { bot, opts, log, warnedStates: false, held: null }

  ctx.hold = async (name) => {
    if (ctx.held === name) return true
    const item = bot.registry.itemsByName[name]
    if (!item) return false
    await bot.creative.setInventorySlot(36, new Item(item.id, 1))
    bot.setQuickBarSlot(0)
    ctx.held = name
    return true
  }

  ctx.goNear = async (pos) => {
    const stand = new Vec3(pos.x + 0.5, pos.y + 2, pos.z + 0.5)
    if (bot.entity.position.distanceTo(stand) < 0.8) return
    const far = bot.entity.position.distanceTo(stand) > 24
    if (opts.move === 'tp' || (opts.move === 'auto' && far)) {
      if (opts.throttle) await opts.throttle.take()
      bot.chat(`/tp ${bot.username} ${stand.x} ${stand.y} ${stand.z}`)
      await sleep(opts.tpWait)
    } else {
      await bot.creative.flyTo(stand)
    }
    if (!bot.blockAt(pos)) await bot.waitForChunksToLoad()
  }

  // Returns 'done' | 'skip' | 'later' (no support yet) | throws
  ctx.doOne = async ({ pos: p, block }) => {
    const pos = new Vec3(p[0], p[1], p[2])
    const want = baseName(block)
    if (want !== block && !ctx.warnedStates && !AIR.has(want)) {
      ctx.warnedStates = true
      log('Note: place mode ignores block states like [facing=north]; use --mode command for exact states.')
    }
    let cur = bot.blockAt(pos)
    if (!cur || bot.entity.position.distanceTo(pos.offset(0.5, 0.5, 0.5)) > opts.reach) {
      await ctx.goNear(pos)
      cur = bot.blockAt(pos)
    }
    if (!cur) throw new Error('chunk not loaded')
    if (cur.name === want || (AIR.has(want) && AIR.has(cur.name))) return 'skip'

    // Something else is in the way: break it (instant in creative).
    if (!REPLACEABLE.has(cur.name)) {
      if (opts.throttle) await opts.throttle.take()
      await bot.dig(cur, true)
      cur = bot.blockAt(pos)
    }
    if (AIR.has(want)) return 'done'

    let ref = null; let face = null
    const wallOnly = want.includes('wall_') && !want.endsWith('_wall')
    for (const f of FACES) {
      if (wallOnly && f.y !== 0) continue
      const b = bot.blockAt(pos.plus(f))
      if (b && b.boundingBox === 'block' && !REPLACEABLE.has(b.name)) { ref = b; face = f.scaled(-1); break }
    }
    if (!ref) return 'later'
    if (!(await ctx.hold(itemNameFor(want)))) throw new Error(`no item for block "${want}", use --mode command for this one`)
    if (opts.throttle) await opts.throttle.take()
    try {
      await bot.placeBlock(ref, face)
    } catch (err) {
      // One retry: the server sometimes answers late.
      await sleep(200)
      const now = bot.blockAt(pos)
      if (now && now.name === want) return 'done'
      await bot.placeBlock(ref, face)
    }
    return 'done'
  }
  return ctx
}

/**
 * Places `items` in passes (blocks with nothing to place against yet are retried
 * after the rest). final = false (one area of a multi-bot build): what still
 * can't be done is handed back in `later` instead of failing, for the end pass.
 */
async function placeItems (ctx, items, { final = true, quiet = false, onPlaced = null } = {}) {
  const { opts, log } = ctx
  const failed = []
  let placed = 0; let skipped = 0
  let queue = items
  let later = []
  for (let pass = 1; queue.length; pass++) {
    later = []
    for (let i = 0; i < queue.length; i++) {
      const it = queue[i]
      try {
        const r = await ctx.doOne(it)
        if (r === 'done') { placed++; if (onPlaced) onPlaced(1) } else if (r === 'skip') { skipped++; if (onPlaced) onPlaced(0) } else later.push(it)
      } catch (err) {
        if (ctx.bot._mcbEnded) throw err
        if (final) failed.push({ ...it, reason: err.message }); else later.push({ ...it, reason: err.message })
      }
      if (opts.delay) await sleep(opts.delay)
      if (!quiet && (i + 1) % 50 === 0) log(`  pass ${pass}: ${i + 1}/${queue.length} (placed ${placed}, already there ${skipped})`)
    }
    if (later.length === queue.length) break
    queue = later
    if (queue.length && !quiet) log(`  ${queue.length} block(s) had nothing to stand on yet, trying them again...`)
  }
  if (final) {
    later.forEach(it => failed.push({ ...it, reason: it.reason || 'nothing next to it to place against (floating block)' }))
    later = []
  }
  return { placed, skipped, failed, later }
}

async function runPlaceMode ({ bot, items, opts, log }) {
  const ctx = await preparePlaceBot(bot, opts, log)
  const { placed, skipped, failed } = await placeItems(ctx, items)
  log(`Placed ${placed}, already correct ${skipped}, failed ${failed.length}`)
  failed.slice(0, 10).forEach(f => log(`  - ${f.block} at ${f.pos.join(' ')}: ${f.reason}`))
  if (failed.length > 10) log(`  ...and ${failed.length - 10} more`)
  return { placed, skipped, failed }
}

module.exports = { runPlaceMode, preparePlaceBot, placeItems, itemNameFor }
