#!/usr/bin/env node
// ONE command that fills two supply chests with every item for the medieval house.
// The bot (must be op) places the chests and fills them from medieval-house-give.txt.
//   node examples/give-materials.js --at X,Y,Z --port 54321 [--host localhost] [--version 1.21.11] [--bot Builder]
// Chest 1 is at X,Y,Z and chest 2 at X+2,Y,Z. Both spots must be free (air) and near the bot.
const fs = require('fs')
const path = require('path')
const { connect, sleep } = require('../src/bot')
const a = process.argv.slice(2)
const opt = (n, d) => { const i = a.indexOf('--' + n); return i >= 0 ? a[i + 1] : d }
if (!opt('at')) { console.error('Need --at X,Y,Z (an empty spot on the ground, e.g. next to you)'); process.exit(1) }
const [x, y, z] = opt('at').split(',').map(Number)
const batches = fs.readFileSync(path.join(__dirname, 'medieval-house-give.txt'), 'utf8').split(/# ---- Batch B/)
;(async () => {
  const bot = await connect({ host: opt('host', 'localhost'), port: +opt('port', 25565), username: opt('bot', 'Builder'), auth: 'offline', version: opt('version') }, console.log)
  await sleep(1500)
  for (let c = 0; c < 2; c++) {
    const cx = x + c * 2
    bot.chat(`/setblock ${cx} ${y} ${z} minecraft:chest[facing=south]`)
    await sleep(500)
    let slot = 0
    for (const l of batches[c].split('\n')) {
      const m = /^\/give @s minecraft:(\w+) (\d+)/.exec(l)
      if (!m || m[1] === 'chest' && c === 0) continue // the 2 chests are placed by the bot
      let left = +m[2]
      while (left > 0) {
        const n = Math.min(left, m[1] === 'red_bed' ? 1 : 64)
        bot.chat(`/item replace block ${cx} ${y} ${z} container.${slot++} with minecraft:${m[1]} ${n}`)
        left -= n; await sleep(250)
      }
    }
    console.log(`Chest ${c + 1} at ${cx},${y},${z}: ${slot} stacks`)
  }
  console.log(`Done. Use: --chests "${x},${y},${z} ${x + 2},${y},${z}"`)
  await sleep(1500); bot.quit(); process.exit(0)
})().catch(e => { console.error(e.message); process.exit(1) })
