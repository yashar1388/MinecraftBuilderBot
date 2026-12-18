'use strict'
// Place mode with several bots: each takes the next free 8x8 area, places it,
// and takes another. Whatever needs another area goes to the end pass, done by
// one bot once every area is finished. See docs/multi-bot.md.

const { planPlacements } = require('../planner')
const { preparePlaceBot, placeItems } = require('./place')
const { sleep } = require('../bot')

/**
 * bots: [mineflayer bot]. reconnect(name) -> new bot (optional).
 * Returns { placed, skipped, failed }.
 */
async function runPlaceCrew ({ bots, queue, progress, opts, log, reconnect = null, total = 0, prepare = preparePlaceBot }) {
  let placed = 0; let skipped = 0
  const failed = []
  let endPassBy = null
  let lastLog = 0
  const report = (force) => {
    const now = Date.now()
    if (!force && now - lastLog < 5000) return
    lastLog = now
    log(`Progress: ${placed + skipped}/${total} blocks, ${queue.count('done') + queue.count('partial')}/${queue.total} areas done`)
  }
  const onPlaced = n => { if (n) placed++; else skipped++; report(false) }

  async function work (bot) {
    const name = bot.username
    const say = m => log(`[${name}] ${m}`)
    let ctx = await prepare(bot, opts, say)
    for (;;) {
      const p = bot.entity && bot.entity.position
      const area = queue.claim(name, p ? [p.x, p.y, p.z] : null)
      if (area) {
        say(`Area ${area.index + 1}/${queue.total} (x ${area.x0}..${area.x1}, z ${area.z0}..${area.z1}), ${area.blocks.size} blocks`)
        try {
          const r = await placeItems(ctx, planPlacements(area.blocks), { final: false, quiet: true, onPlaced })
          const leftover = new Map(r.later.map(it => [it.pos.join(','), it.block]))
          queue.finish(area, leftover)
          if (leftover.size) say(`${leftover.size} block(s) need a neighbour from another area, leaving them for the end`)
          if (progress) progress.save(queue)
          report(true)
        } catch (e) {
          queue.release(area)
          if (!bot._mcbEnded) throw e
          say(`Disconnected (${e.message}). Its area goes back in the queue.`)
          if (!reconnect) return
          await sleep(opts.reconnectWait ?? 10000)
          try { bot = await reconnect(name); ctx = await prepare(bot, opts, say); say('Back in.') } catch (err) { say(`Couldn't come back: ${err.message}`); return }
        }
        continue
      }
      // nothing to take: someone else may still be working (and may disconnect)
      if (!queue.allSettled()) { await sleep(opts.idleWait ?? 1000); continue }
      if (queue.endPool.size && !endPassBy) {
        endPassBy = name
        const items = planPlacements(queue.endPool)
        say(`End pass: ${items.length} block(s) that needed other areas first`)
        const r = await placeItems(ctx, items, { final: true, quiet: true, onPlaced })
        failed.push(...r.failed)
        queue.endPool.clear()
      }
      say('Finished.')
      return
    }
  }

  const results = await Promise.allSettled(bots.map(b => work(b)))
  const errors = results.filter(r => r.status === 'rejected').map(r => r.reason)
  if (errors.length === bots.length) throw errors[0]
  for (const e of errors) log(`A bot stopped with an error: ${e.message}`)
  if (queue.endPool.size || !queue.allSettled()) {
    // every bot still able to work is gone
    const left = [...queue.endPool].map(([k, b]) => ({ pos: k.split(',').map(Number), block: b, reason: 'no bot left to do it' }))
    failed.push(...left)
    if (!queue.allSettled()) throw new Error('Every bot got disconnected. Run the same command again to carry on.')
  }
  report(true)
  log(`Placed ${placed}, already correct ${skipped}, failed ${failed.length}`)
  failed.slice(0, 10).forEach(f => log(`  - ${f.block} at ${f.pos.join(' ')}: ${f.reason}`))
  if (failed.length > 10) log(`  ...and ${failed.length - 10} more`)
  return { placed, skipped, failed }
}

module.exports = { runPlaceCrew }
