#!/usr/bin/env node
// ONE command: the bot (must be op) places as many chests as needed in a row and fills them
// with everything a survival build of <file> needs (+128 dirt for scaffolding).
//   node examples/fill-chests.js <file.json|.schem> --at X,Y,Z --port LANPORT [--host localhost]
//        [--version 1.21.11] [--bot Builder] [--cut-below 11] [--scaffold 128]
// Chests go in a row at X..X+n-1 (same Y,Z), side by side, facing south. Those spots must be air.
const path = require('path')
const { connect, sleep } = require('../src/bot')
const { loadBuildFile, applyOrigin, sliceLayers } = require('../src/buildfile')
const { loadSchematic, isSchematic } = require('../src/schematic')
const { billOfMaterials } = require('../src/survival/materials')
const a = process.argv.slice(2)
const file = a.find(x => !x.startsWith('--') && (a[a.indexOf(x) - 1] || '').startsWith('--') === false)
const opt = (n, d) => { const i = a.indexOf('--' + n); return i >= 0 ? a[i + 1] : d }
if (!file || !opt('at')) { console.error('Usage: node examples/fill-chests.js <file> --at X,Y,Z --port LANPORT [--version V] [--cut-below N]'); process.exit(1) }
const [x, y, z] = opt('at').split(',').map(Number)
;(async () => {
  let blocks = isSchematic(file) ? (await loadSchematic(file, {})).blocks : loadBuildFile(file).blocks
  if (opt('cut-below') !== undefined) blocks = sliceLayers(blocks, { cutBelow: Number(opt('cut-below')) }).blocks
  const bom = billOfMaterials(applyOrigin(blocks, [0, 0, 0]))
  const items = new Map(bom.items)
  items.set('dirt', (items.get('dirt') || 0) + Number(opt('scaffold', 128)))
  const data = require('minecraft-data')(opt('version', '1.21.11'))
  const stacks = []
  for (const [name, count] of [...items].sort((p, q) => q[1] - p[1])) {
    const size = (data.itemsByName[name] || {}).stackSize || 64
    for (let left = count; left > 0; left -= size) stacks.push([name, Math.min(left, size)])
  }
  const nChests = Math.ceil(stacks.length / 27)
  console.log(`${stacks.length} stacks -> ${nChests} chests`)
  if (bom.unsupported.size) console.log('Not placeable in survival (bot skips these): ' + [...bom.unsupported].map(([k, u]) => `${u.count} ${k}`).join(', '))
  const bot = await connect({ host: opt('host', 'localhost'), port: +opt('port', 25565), username: opt('bot', 'Builder'), auth: 'offline', version: opt('version') }, console.log)
  await sleep(1500)
  for (let c = 0; c < nChests; c++) {
    bot.chat(`/setblock ${x + c} ${y} ${z} minecraft:chest[facing=south,type=single]`)
    await sleep(400)
    stacks.slice(c * 27, c * 27 + 27).forEach(([n, k], slot) => bot.chat(`/item replace block ${x + c} ${y} ${z} container.${slot} with minecraft:${n} ${k}`))
    await sleep(27 * 150)
  }
  const list = Array.from({ length: nChests }, (_, c) => `${x + c},${y},${z}`).join(' ')
  console.log(`Done. Use: --chests "${list}"`)
  await sleep(1500); bot.quit(); process.exit(0)
})().catch(e => { console.error(e.message); process.exit(1) })
