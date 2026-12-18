#!/usr/bin/env node
'use strict'
const fs = require('fs')
const path = require('path')
const { parseArgs } = require('util')
const { loadBuildFile, applyOrigin, parseOriginArg, baseName, sliceLayers, parseLayersArg } = require('./buildfile')
const { planCommands, planUndo, opToCommand, planPlacements, planHash, bounds } = require('./planner')
const { Progress } = require('./progress')

const HELP = `
mcbuild: builds a blueprint or schematic in Minecraft Java with one or more bots

USAGE
  mcbuild build   <file> [options]    join the server and build it
  mcbuild undo    <file> [options]    remove a build (same file and --origin as the build)
  mcbuild preview <file> [options]    no server needed: size, blocks and layers
  mcbuild export  <file> --out f.mcfunction [--origin x,y,z]
                                      write the /fill and /setblock commands to a file
  mcbuild import  <schematic> [--out file.json]
                                      turn a .schem/.litematic/.schematic into a blueprint
  mcbuild materials <file> [--json]   survival: the blocks to put in the chests. Works on
                                      huge schematics (counts them without loading them);
                                      honours --cut-below/--cut-above/--layers/--with-air,
                                      --scaffold-block, --bots and --version (stack sizes)

  <file> is a blueprint .json or a schematic (.schem, .litematic, .schematic).
  Add --dry-run to build/undo to see what would happen without joining.

WHERE
  --origin x,y,z        world position of the blueprint's corner (its 0,0,0)
  --origin @Name        where player Name is standing (they must be near the bot)
                        (without --origin: "origin" from the blueprint file)

HOW (pick one --mode)
  --mode command        default. /fill and /setblock: very fast, exact rotations.
                        The bot must be op. Always uses one bot.
  --mode place          flies around placing blocks like a creative player.
                        The bot must be op (it switches itself to creative).
  --mode survival       builds like a survival player: no op, no creative. Takes
                        blocks from your chests and uses temporary pillars that it
                        removes again. See SURVIVAL below.

BOTS
  --bot-name Name       the bot's name (default Builder). --username also works.
  --bots N              how many bots join, 1 to 8 (default 1). Several bots split
                        the build into 8x8 areas and share them: place and survival
                        mode only (command mode is limited by the server, not the bot)
  --bot-prefix P        with --bots N: name them P1, P2 ... PN (default Builder)
  --bot-names A,B,C     exact names; how many names = how many bots
                        Every name must be allowed on the server (whitelist, and op
                        for command/place mode).

SERVER
  --host localhost      server address (default localhost)
  --port 25565          (default 25565)
  --auth offline|microsoft
                        offline (default) needs online-mode=false on the server;
                        microsoft needs a Minecraft account for every bot name
  --version 1.21.11     Minecraft version (default: ask the server)
  --config path         settings file (default ./mcbuild.config.json)

SURVIVAL
  --owner Name          your Minecraft name. Only you can use the chat commands
                        !recheck !status !skip !pause !resume !stop !help
                        (default: the player in --origin @Name)
  --chests "x,y,z x,y,z"            where the supply chests are
  --chest-area x1,y1,z1:x2,y2,z2    or: every chest or barrel inside this box
                        (neither: chests within 16 blocks of the bot)
  --scaffold-block b    block for the temporary pillars (default dirt)
  --wait-timeout min    when something is missing, give up after this many minutes
                        (default 0 = wait for !recheck forever)
  --keep-building-at-night          don't wait by the chests at night

SPEED
  --delay ms            wait after every command or block, per bot (default 0)
  --max-rate n          place/survival: at most n blocks a second for all bots
                        together (default 20)
  --max-bps n           command mode: at most n blocks changed a second, so the
                        server doesn't lag (default 20000)
  --sync-every n        command mode: let the server catch up every n commands
                        (default 50)
  --move auto|fly|tp    place mode: how the bot gets around. auto (default) flies
                        short hops and teleports for long ones; fly never teleports

SCHEMATICS AND LAYERS
  --with-air            also clear the air inside the schematic (default: skip air)
  --cut-below n         drop the bottom n layers (e.g. ground saved with the build);
                        layer n then sits at the origin's height
  --cut-above n         drop every layer above layer n
  --layers a-b          only layers a to b (26-80, 26- or -80 also work). Layer
                        numbers are the file's own (0 = bottom). Undo needs the same
                        layer options as the build.
  --skip-unknown        skip blocks this Minecraft version doesn't know instead of
                        stopping (always on for schematics)

OTHER
  --dry-run             join nothing, just print what would happen
  --fresh               ignore saved progress and start from the beginning
  --clear-area          command mode: first set everything in the build's box to AIR
                        (deletes whatever is there!). Off by default.
  --no-forceload        command mode: don't keep chunks loaded with /forceload
  --yes                 undo: skip the 5 second "are you sure" countdown
  --verbose             print every server reply
`

const DEFAULTS = { host: 'localhost', port: 25565, username: 'Builder', auth: 'offline', version: '', mode: 'command', move: 'auto' }

function log (msg) { console.log(msg) }

function loadConfig (file, explicit) {
  if (!fs.existsSync(file)) {
    if (explicit) throw new Error(`Config file not found: ${file}`)
    return {}
  }
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

function summary (abs) {
  const counts = new Map()
  for (const b of abs.values()) counts.set(b, (counts.get(b) || 0) + 1)
  const { lo, hi } = bounds(abs)
  log(`Blocks: ${abs.size}   from ${lo.join(' ')} to ${hi.join(' ')}   (size ${hi[0] - lo[0] + 1} x ${hi[1] - lo[1] + 1} x ${hi[2] - lo[2] + 1}, x*y*z)`)
  ;[...counts].sort((a, b) => b[1] - a[1]).forEach(([b, n]) => log(`  ${String(n).padStart(7)}  ${b}`))
}

// Many downloaded schematics include the terrain they were built on. Spot a
// grass layer with lots of blocks under it and suggest --cut-below.
function groundHint (blocks) {
  const grass = new Map(); const perY = new Map()
  for (const [k, b] of blocks) {
    const y = Number(k.slice(k.indexOf(',') + 1, k.lastIndexOf(',')))
    perY.set(y, (perY.get(y) || 0) + 1)
    if (b.startsWith('grass_block')) grass.set(y, (grass.get(y) || 0) + 1)
  }
  // A few stray blocks far below the build (e.g. a lava column), then a gap?
  const ys = [...perY.keys()].sort((p, q) => p - q)
  let strayBelow = 0
  for (let i = 1; i < ys.length; i++) {
    strayBelow += perY.get(ys[i - 1])
    if (ys[i] - ys[i - 1] >= 6 && strayBelow < blocks.size * 0.001) {
      log(`Heads-up: only ${strayBelow} stray block(s) sit below layer ${ys[i]}, with ${ys[i] - ys[i - 1] - 1} empty layers between them and the build.`)
      log(`  The build itself starts at layer ${ys[i]}. Add --cut-below ${ys[i]} to drop the strays so the build sits right at your origin.`)
      break
    }
  }
  let best = null
  for (const [y, n] of grass) if (!best || n > best[1]) best = [y, n]
  if (!best || best[0] < 3 || best[1] < 200) return
  let below = 0
  for (const [y, n] of perY) if (y < best[0]) below += n
  if (below < blocks.size * 0.2) return
  log(`Heads-up: this schematic looks like it includes the ground it was built on: ${below} blocks (${Math.round(below / blocks.size * 100)}%) are under a grass layer at y=${best[0]}.`)
  log(`  To build just the build on top of your own ground, add --cut-below ${best[0]} (keeps the grass layer) or --cut-below ${best[0] + 1} (drops it).`)
}

// Drops blocks the world can't hold (above the build limit or below the bottom).
function fitWorld (abs, minY, maxY) {
  let n = 0; let top = -Infinity; let bottom = Infinity
  for (const k of [...abs.keys()]) {
    const y = Number(k.slice(k.indexOf(',') + 1, k.lastIndexOf(',')))
    if (y > top) top = y
    if (y < bottom) bottom = y
    if (y < minY || y > maxY) { abs.delete(k); n++ }
  }
  if (!n) return
  let how = ''
  if (top - bottom > maxY - minY) how = ` The build is ${top - bottom + 1} layers tall, taller than the world, so use --cut-below/--cut-above/--layers to build part of it.`
  else if (top > maxY) how = ` Lower your --origin y by ${top - maxY} (or more) to fit the whole build.`
  else how = ` Raise your --origin y by ${minY - bottom} (or more) to fit the whole build.`
  log(`Warning: ${n} block(s) are outside the world's height (${minY} to ${maxY}) and will be skipped.${how}`)
}

function layers (abs) {
  const { lo, hi } = bounds(abs)
  if (hi[0] - lo[0] > 80 || hi[2] - lo[2] > 80) { log('(too wide to draw layers, skipping)'); return }
  const legend = new Map()
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789#%&*+=?'
  for (const b of abs.values()) if (!legend.has(b)) legend.set(b, (b === 'air' ? ' ' : chars[legend.size % chars.length]))
  log('\nLegend: ' + [...legend].map(([b, c]) => `${c === ' ' ? '(space)' : c}=${b}`).join('  ') + '   .=untouched')
  for (let y = lo[1]; y <= hi[1]; y++) {
    log(`\nLayer y=${y}  (x → right, z ↓ down)`)
    for (let z = lo[2]; z <= hi[2]; z++) {
      let row = ''
      for (let x = lo[0]; x <= hi[0]; x++) { const b = abs.get(`${x},${y},${z}`); row += b === undefined ? '.' : legend.get(b) }
      log('  ' + row)
    }
  }
}

// Blocks Mojang renamed. Used both ways, so old schematics work on new servers and back.
const RENAMES = [['chain', 'iron_chain'], ['grass', 'short_grass'], ['grass_path', 'dirt_path']]

function checkBlockNames (registry, abs, mode, skipUnknown) {
  const renamed = new Map()
  for (const [a, b] of RENAMES) {
    if (!registry.blocksByName[a] && registry.blocksByName[b]) renamed.set(a, b)
    if (!registry.blocksByName[b] && registry.blocksByName[a]) renamed.set(b, a)
  }
  if (renamed.size) {
    for (const [k, blk] of abs) {
      const to = renamed.get(baseName(blk))
      if (to) abs.set(k, to + blk.slice(baseName(blk).length))
    }
  }
  const bad = new Set()
  const noItem = new Set()
  for (const b of abs.values()) {
    const name = baseName(b)
    if (!registry.blocksByName[name]) bad.add(name)
    else if (mode === 'place' && name !== 'air' && !registry.itemsByName[require('./modes/place').itemNameFor(name)]) noItem.add(name)
    else if (mode === 'survival' && name !== 'air') { const it = require('./survival/materials').itemFor(b, registry); if (it.unsupported) noItem.add(name) }
  }
  if (bad.size && !skipUnknown) throw new Error(`Unknown block(s) for this Minecraft version: ${[...bad].join(', ')} (--skip-unknown leaves them out)`)
  if (bad.size) {
    let n = 0
    for (const [k, b] of abs) if (bad.has(baseName(b))) { abs.delete(k); n++ }
    log(`Skipping ${n} block(s) this Minecraft version doesn't know: ${[...bad].slice(0, 15).join(', ')}${bad.size > 15 ? ', ...' : ''}`)
  }
  if (noItem.size) log(`Warning: these blocks have no item with the same name, ${mode} mode will skip them: ${[...noItem].join(', ')} (command mode can do them)`)
}

function readSurvivalOpts (o, fileCfg) {
  const { parseChestList } = require('./ui/args')
  const scaffold = String(o['scaffold-block'] ?? fileCfg.scaffoldBlock ?? 'dirt').replace(/^minecraft:/, '')
  if (require('./survival/orient').GRAVITY.test(scaffold)) throw new Error(`--scaffold-block ${scaffold} falls down; pick a block that doesn't, like dirt`)
  let chests = null; let chestArea = null
  const list = o.chests ?? fileCfg.chests
  if (list) {
    chests = Array.isArray(list) ? list : parseChestList(list)
    if (!chests) throw new Error('--chests needs positions like "100,64,200 104,64,200"')
  }
  const area = o['chest-area'] ?? fileCfg.chestArea
  if (area) {
    const parts = String(area).split(':').map(parseChestList)
    if (parts.length !== 2 || parts.some(p => !p || p.length !== 1)) throw new Error('--chest-area needs two corners like 90,60,190:110,70,210')
    chestArea = [parts[0][0], parts[1][0]]
  }
  const waitTimeout = Number(o['wait-timeout'] ?? fileCfg.waitTimeout ?? 0)
  if (!Number.isFinite(waitTimeout) || waitTimeout < 0) throw new Error('--wait-timeout needs a number of minutes (0 = forever)')
  const owner = o.owner ?? fileCfg.owner ?? null
  if (owner && !/^\w{1,16}$/.test(owner)) throw new Error('--owner needs a Minecraft name (1-16 letters, digits or _)')
  return { scaffold, chests, chestArea, waitTimeout, owner, keepAtNight: Boolean(o['keep-building-at-night'] ?? fileCfg.keepBuildingAtNight) }
}

// What survival mode will need, worked out without a server (flat ground assumed).
function survivalDryRun (abs, so, nBots = 1) {
  const { billOfMaterials, describeItems, slotsFor, prettyName } = require('./survival/materials')
  const { estimateSurvival } = require('./survival/planner')
  const bom = billOfMaterials(abs)
  log(`\nSurvival mode: ${bom.placements} placements by hand, with blocks from your chests`)
  log(`Materials: ${describeItems(bom.items) || 'nothing'}`)
  if (bom.unsupported.size) log(`Can't do these yet, they'll be skipped: ${[...bom.unsupported].map(([b, u]) => `${u.count} ${b} (${u.reason})`).join(', ')}`)
  if (bom.waterlogged) log(`Note: ${bom.waterlogged} waterlogged block(s) will be placed dry.`)
  const slots = slotsFor(bom.items)
  let r = null; const t = Date.now()
  if (abs.size <= 40000) {
    // the planner can take minutes on some builds; past 10 s fall back to the rough line below
    try { r = estimateSurvival(abs, { scaffold: so.scaffold, deadline: t + 10000 }) } catch (e) { if (e.code !== 'PLAN_TIMEOUT') throw e }
  }
  if (r) {
    const peak = r.stats.scaffoldPeak
    if (peak) {
      const bring = (Math.ceil(peak * 1.1) + 2) * nBots
      log(`Scaffolding: needs up to ${peak} ${prettyName(so.scaffold)} at once (${r.stats.scaffoldPlaced} placed and removed again in total, ${r.stats.towers} pillar(s)). Bring ${bring}.`)
      if (nBots > 1) log(`  (each of the ${nBots} bots can have a pillar up at the same time, so that's enough for all of them)`)
    } else log('Scaffolding: none needed (everything is in reach from the ground or the build itself).')
    const trips = Math.max(1, Math.ceil((slots + Math.ceil(peak / 64)) / 32))
    log(`Chest trips: about ${trips}`)
    if (r.remaining.size) {
      const why = new Map()
      for (const v of r.remaining.values()) why.set(v.reason, (why.get(v.reason) || 0) + 1)
      log(`Heads-up: ${r.remaining.size} block(s) look impossible to place: ${[...why].map(([w, n]) => `${n} ${w}`).join(', ')}.`)
    }
    log(`(Assumes flat ground under the build; the real plan is made from your world when it runs. Planned in ${Date.now() - t} ms.)`)
  } else {
    log(`Scaffolding: not estimated for builds this big or this slow to plan (${abs.size} blocks). "mcbuild materials" gives a rough number.`)
    log(`Chest trips: about ${Math.max(1, Math.ceil(slots / 32))}`)
  }
}

// `mcbuild materials`: the survival material list on its own. With --json the
// last line of stdout is the report; progress goes to stderr as "PROGRESS 0.42 label".
async function materialsCommand (file, o, fileCfg) {
  const { materialsForFile, printReport } = require('./survival/report')
  if (!fs.existsSync(file)) throw new Error(`No such file: ${file}`)
  const layerNum = name => {
    if (o[name] === undefined) return undefined
    const n = Number(o[name])
    if (!Number.isInteger(n)) throw new Error(`--${name} needs a whole layer number`)
    return n
  }
  const scaffold = String(o['scaffold-block'] ?? fileCfg.scaffoldBlock ?? 'dirt').replace(/^minecraft:/, '')
  const version = o.version ?? fileCfg.version
  let registry = null
  if (version) { try { registry = require('minecraft-data')(version) || null } catch { registry = null } }
  const opts = {
    withAir: Boolean(o['with-air']),
    cutBelow: layerNum('cut-below'),
    cutAbove: layerNum('cut-above'),
    layers: o.layers !== undefined ? parseLayersArg(o.layers) : undefined,
    scaffold,
    bots: o.bots ?? (o['bot-names'] ? String(o['bot-names']).split(',').filter(Boolean).length : 1),
    registry
  }
  let last = -1
  const onProgress = (f, label) => {
    const pct = Math.floor(f * 100)
    if (pct === last) return
    last = pct
    if (o.json) process.stderr.write(`PROGRESS ${f.toFixed(3)} ${label}\n`)
  }
  const r = await materialsForFile(file, opts, onProgress)
  if (o.json) process.stdout.write(JSON.stringify(r) + '\n')
  else printReport(r, log)
}

// How several bots would split the build.
function crewDryRun (abs, names) {
  if (names.length < 2) return
  const { AreaQueue } = require('./crew')
  const q = new AreaQueue(abs)
  const sizes = [...q.areas.values()].map(a => a.blocks.size)
  log(`\nBots: ${names.join(', ')}`)
  log(`They split the build into ${q.total} area(s) of 8x8 (${Math.min(...sizes)} to ${Math.max(...sizes)} blocks each) and take the next free one when they finish.`)
  if (q.total < names.length) log(`Heads-up: only ${q.total} area(s), so ${names.length - q.total} bot(s) will have nothing to do. Fewer bots would do.`)
}

async function main () {
  const { values: o, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      origin: { type: 'string' },
      mode: { type: 'string' },
      move: { type: 'string' },
      'dry-run': { type: 'boolean' },
      fresh: { type: 'boolean' },
      delay: { type: 'string' },
      verbose: { type: 'boolean' },
      host: { type: 'string' },
      port: { type: 'string' },
      username: { type: 'string' },
      auth: { type: 'string' },
      version: { type: 'string' },
      config: { type: 'string' },
      out: { type: 'string' },
      'with-air': { type: 'boolean' },
      'skip-unknown': { type: 'boolean' },
      'max-bps': { type: 'string' },
      'cut-below': { type: 'string' },
      'cut-above': { type: 'string' },
      layers: { type: 'string' },
      'sync-every': { type: 'string' },
      'clear-area': { type: 'boolean' },
      'no-forceload': { type: 'boolean' },
      yes: { type: 'boolean' },
      'tp-wait': { type: 'string' },
      owner: { type: 'string' },
      chests: { type: 'string' },
      'chest-area': { type: 'string' },
      'scaffold-block': { type: 'string' },
      'wait-timeout': { type: 'string' },
      'keep-building-at-night': { type: 'boolean' },
      'bot-name': { type: 'string' },
      bots: { type: 'string' },
      'bot-prefix': { type: 'string' },
      'bot-names': { type: 'string' },
      'max-rate': { type: 'string' },
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' }
    }
  })
  const [cmd, file] = positionals
  if (o.help || !cmd || !file || !['build', 'undo', 'preview', 'export', 'import', 'materials'].includes(cmd)) { log(HELP); process.exit(cmd ? 1 : 0) }

  const cfgPath = o.config || path.resolve('mcbuild.config.json')
  const fileCfg = loadConfig(cfgPath, Boolean(o.config))
  if (cmd === 'materials') return materialsCommand(file, o, fileCfg)
  const pick = k => o[k] ?? fileCfg[k] ?? DEFAULTS[k]
  const cfg = {
    host: pick('host'), port: Number(pick('port')), username: pick('username'), auth: pick('auth'),
    version: pick('version'), mode: pick('mode'), move: pick('move')
  }
  if (!['command', 'place', 'survival'].includes(cfg.mode)) throw new Error('--mode must be command, place or survival')
  const { resolveBotNames } = require('./crew')
  let botNames = resolveBotNames({
    botNames: o['bot-names'] ?? fileCfg.botNames,
    bots: o.bots ?? fileCfg.bots,
    botPrefix: o['bot-prefix'] ?? fileCfg.botPrefix,
    botName: o['bot-name'] ?? o.username ?? fileCfg.botName ?? fileCfg.username
  })
  const crewMode = (cfg.mode === 'place' || cfg.mode === 'survival') && cmd !== 'undo'
  if (botNames.length > 1 && !crewMode && ['build', 'undo'].includes(cmd)) {
    log(`Note: ${cmd === 'undo' ? 'undo' : 'command mode'} always uses one bot (the server does the work, more bots wouldn't make it faster). Using ${botNames[0]}.`)
    botNames = botNames.slice(0, 1)
  }
  cfg.username = botNames[0]
  const maxRate = Number(o['max-rate'] ?? fileCfg.maxRate ?? 20)
  if (!Number.isFinite(maxRate) || maxRate < 0) throw new Error('--max-rate needs a number of blocks per second (0 = no limit)')
  if (!['auto', 'fly', 'tp'].includes(cfg.move)) throw new Error('--move must be auto, fly or tp')
  const runOpts = {
    delay: Number(o.delay ?? fileCfg.delay ?? 0),
    syncEvery: Number(o['sync-every'] ?? fileCfg.syncEvery ?? 50),
    forceload: !o['no-forceload'],
    tpWait: Number(o['tp-wait'] ?? fileCfg.tpWait ?? 1000),
    verbose: Boolean(o.verbose),
    maxBps: Number(o['max-bps'] ?? fileCfg.maxBps ?? 20000),
    move: cfg.move,
    reach: 4,
    throttle: null
  }

  const { loadSchematic, isSchematic, toBlueprint } = require('./schematic')
  let build
  const fromSchematic = isSchematic(file)
  if (fromSchematic) {
    const sch = await loadSchematic(file, { withAir: Boolean(o['with-air']) })
    log(`Read ${sch.format}: ${sch.size.join(' x ')} (x*y*z), ${sch.blocks.size} blocks${o['with-air'] ? ' incl. air' : ' (air skipped)'}`)
    if (sch.unknown && sch.unknown.length) log(`  ${sch.unknown.length} old block id(s) had no modern name and were skipped: ${sch.unknown.slice(0, 10).join(', ')}`)
    build = { name: sch.name, origin: null, blocks: sch.blocks }
    if (cmd === 'import') {
      const out = o.out || file.replace(/\.[^.]+$/, '') + '.json'
      fs.writeFileSync(out, JSON.stringify(toBlueprint(sch.name, sch.blocks)))
      log(`Wrote blueprint ${out}`)
      return
    }
  } else {
    if (cmd === 'import') throw new Error('import needs a .schem, .litematic or .schematic file')
    build = loadBuildFile(file)
  }
  const skipUnknown = Boolean(o['skip-unknown']) || fromSchematic
  const layerNum = (name) => {
    if (o[name] === undefined) return undefined
    const n = Number(o[name])
    if (!Number.isInteger(n)) throw new Error(`--${name} needs a whole layer number`)
    return n
  }
  const cutBelow = layerNum('cut-below'); const cutAbove = layerNum('cut-above')
  const layerRange = o.layers !== undefined ? parseLayersArg(o.layers) : undefined
  if (cutBelow !== undefined || cutAbove !== undefined || layerRange) {
    const before = build.blocks.size
    const r = sliceLayers(build.blocks, { cutBelow, cutAbove, layers: layerRange })
    const fmt = v => Number.isFinite(v) ? v : (v < 0 ? 'bottom' : 'top')
    log(`Keeping layers ${fmt(r.lo)} to ${fmt(r.hi)} of the file: ${r.blocks.size} blocks kept, ${before - r.blocks.size} dropped.` +
      (r.shift ? ` Layer ${r.shift} goes at the origin's height.` : ''))
    if (!r.blocks.size) throw new Error('That layer range has no blocks in it')
    build.blocks = r.blocks
  } else if (fromSchematic) {
    groundHint(build.blocks)
  }
  let origin = parseOriginArg(o.origin) || build.origin
  const needsPlayer = origin && !Array.isArray(origin)
  const dry = (cmd !== 'build' && cmd !== 'undo') || o['dry-run']
  const CLEAR_WARNING = 'WARNING: --clear-area sets EVERYTHING in the build\'s footprint, from its lowest to its highest block, to air before building.\nTerrain, trees and other builds in that space are deleted and undo can\'t bring them back.'
  if (o['clear-area'] && cmd === 'undo') log('(--clear-area does nothing for undo: undo only removes the build\'s own blocks and can\'t restore what was cleared)')
  if (o['clear-area'] && cfg.mode !== 'command' && cmd === 'build') throw new Error('--clear-area only works with --mode command')
  const survivalOpts = cfg.mode === 'survival' ? readSurvivalOpts(o, fileCfg) : null
  const UNDO_WARNING = 'Undo sets every block of this build to AIR. It cannot bring back what was there before you built it\n(terrain, other builds), and anything you changed inside the build area since is removed too.'

  if (dry) {
    if (needsPlayer) { log(`(origin ${o.origin} needs the game, using 0,0,0 for the preview)`); origin = [0, 0, 0] }
    origin = origin || [0, 0, 0]
    const abs = applyOrigin(build.blocks, origin)
    if (o.version && cmd !== 'undo') checkBlockNames(require('minecraft-data')(o.version), abs, cfg.mode, skipUnknown)
    log(`"${build.name}" at origin ${origin.join(' ')}`)
    if (o.origin) fitWorld(abs, -64, 319)
    summary(abs)
    if (cmd === 'export') {
      if (!o.out) throw new Error('export needs --out file.mcfunction')
      const ops = planCommands(abs)
      fs.writeFileSync(o.out, ops.map(opToCommand).join('\n') + '\n')
      log(`Wrote ${ops.length} commands to ${o.out}`)
      return
    }
    if (cmd === 'preview') { layers(abs); return }
    if (cmd === 'undo') {
      const ops = planUndo(abs, { withAir: Boolean(o['with-air']) })
      const n = ops.reduce((t, op) => t + op.count, 0)
      log(`\nUndo: ${ops.length} commands clearing ${n} positions to air (torches etc. first, then top-down)`)
      log(UNDO_WARNING)
      ops.slice(0, 40).forEach(op => log('  /' + opToCommand(op)))
      if (ops.length > 40) log(`  ...and ${ops.length - 40} more`)
    } else if (cfg.mode === 'command') {
      const ops = planCommands(abs, { clearArea: Boolean(o['clear-area']) })
      const regions = new Set(ops.map(op => op.region)).size
      const clears = ops.filter(op => op.clear)
      log(`\nCommand mode: ${ops.length} commands for ${abs.size} blocks, in ${regions} region(s) = ${regions} teleport(s)`)
      if (clears.length) {
        log(`Includes ${clears.length} clearing commands (${clears.reduce((t, op) => t + op.count, 0)} spaces set to air first).`)
        log(CLEAR_WARNING)
      }
      ops.slice(0, 40).forEach(op => log('  /' + opToCommand(op)))
      if (ops.length > 40) log(`  ...and ${ops.length - 40} more (use "export" to see them all)`)
    } else if (cfg.mode === 'survival') {
      survivalDryRun(abs, survivalOpts, botNames.length)
    } else {
      const items = planPlacements(abs)
      log(`\nPlace mode: ${items.length} placements, first few:`)
      items.slice(0, 20).forEach(it => log(`  ${it.block} at ${it.pos.join(' ')}`))
    }
    if (crewMode && cmd === 'build') crewDryRun(abs, botNames)
    log('\nDry run: nothing was sent to the server.')
    return
  }

  if (!origin) throw new Error('No origin: pass --origin x,y,z or --origin @YourName (or set "origin" in the build file)')

  const { connect, resolvePlayerOrigin } = require('./bot')
  const { connectAll, AreaQueue, CrewProgress, Throttle } = require('./crew')
  const joinOne = async (name) => {
    const b = await connect({ ...cfg, username: name }, log)
    b.on('end', () => { b._mcbEnded = true })
    return b
  }
  log(`Connecting to ${cfg.host}:${cfg.port} as ${botNames.join(', ')} (${cfg.auth})...`)
  const bots = botNames.length > 1 ? await connectAll(botNames, joinOne, { log }) : [await joinOne(botNames[0])]
  const bot = bots[0]
  log(`Joined, Minecraft ${bot.version}, gamemode ${bot.game.gameMode}${bots.length > 1 ? ` (${bots.length} bots)` : ''}`)
  if (crewMode) runOpts.throttle = new Throttle(maxRate)

  let exitCode = 0
  let progress = null
  let finished = false
  let survivalRun = null
  let survivalCrew = null
  let stopping = false
  const stop = () => {
    if (survivalCrew && !stopping) {
      stopping = true
      log('\nStopping: taking down the scaffolding and putting things back first (Ctrl+C again quits right away).')
      survivalCrew.stop()
      return
    }
    if (survivalRun && !survivalRun.stopRequested) {
      log('\nStopping: taking down the scaffolding and putting things back first (Ctrl+C again quits right away).')
      survivalRun.stopRequested = true
      survivalRun.wake('stop')
      return
    }
    log('\nStopping, progress saved. Run the same command again to resume.')
    if (progress) progress.save()
    try { if (bot._mcbuildCleanup) bot._mcbuildCleanup() } catch {}
    setTimeout(() => { for (const b of bots) { try { b.quit() } catch {} } process.exit(130) }, 300)
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  // one bot: losing it ends the run. Several: the others carry on (its area goes back in the queue).
  for (const b of bots) {
    b.on('end', () => {
      if (finished) return
      if (bots.every(x => x._mcbEnded)) { log('Disconnected from server. Run the same command again to resume.'); process.exit(1) }
      log(`${b.username} got disconnected; the other bots carry on.`)
    })
  }

  try {
    if (needsPlayer) {
      origin = await resolvePlayerOrigin(bot, origin.player)
      log(`Origin set to ${origin.join(' ')} (where ${o.origin.slice(1)} is standing)`)
    }
    const abs = applyOrigin(build.blocks, origin)
    if (cmd !== 'undo') checkBlockNames(bot.registry, abs, cfg.mode, skipUnknown)
    const minY = bot.game.minY ?? 0
    fitWorld(abs, minY, minY + (bot.game.height ?? 256) - 1)
    summary(abs)

    if (cmd === 'undo') {
      const ops = planUndo(abs, { withAir: Boolean(o['with-air']) })
      const n = ops.reduce((t, op) => t + op.count, 0)
      log(`\nUndo will clear ${n} positions with ${ops.length} commands.`)
      log(UNDO_WARNING)
      if (!o.yes) {
        for (let i = 5; i > 0; i--) { process.stdout.write(`\rStarting in ${i}... (Ctrl+C to cancel)  `); await new Promise(resolve => setTimeout(resolve, 1000)) }
        log('')
      }
      progress = new Progress(file, planHash('undo' + origin.join(','), ops), ops.length, 'undo')
      if (o.fresh) progress.clear(); else progress.load()
      const { runCommandMode } = require('./modes/command')
      await runCommandMode({ bot, ops, progress, opts: runOpts, log })
      log('Undo done!')
      progress.clear()
    } else if (cfg.mode === 'command') {
      const ops = planCommands(abs, { clearArea: Boolean(o['clear-area']) })
      if (o['clear-area']) {
        log(CLEAR_WARNING)
        if (!o.yes) {
          for (let i = 5; i > 0; i--) { process.stdout.write(`\rStarting in ${i}... (Ctrl+C to cancel)  `); await new Promise(resolve => setTimeout(resolve, 1000)) }
          log('')
        }
      }
      progress = new Progress(file, planHash('command' + origin.join(','), ops), ops.length)
      if (o.fresh) progress.clear(); else progress.load()
      log(`Building with ${ops.length} commands in ${new Set(ops.map(op => op.region)).size} region(s)...`)
      const { runCommandMode } = require('./modes/command')
      await runCommandMode({ bot, ops, progress, opts: runOpts, log })
      log('Done!')
      progress.clear()
    } else if (cfg.mode === 'survival') {
      const gm = bot.game.gameMode
      if (gm === 'adventure' || gm === 'spectator') throw new Error(`The bot is in ${gm} mode and can't place blocks. In the server, type: /gamemode survival ${bot.username}`)
      if (gm === 'creative') log('Note: the bot is in creative, so it won\'t use up blocks. Survival mode still works the same way.')
      const owner = survivalOpts.owner || (needsPlayer ? o.origin.slice(1) : null)
      if (!bot.registry.itemsByName[survivalOpts.scaffold] || !bot.registry.blocksByName[survivalOpts.scaffold]) throw new Error(`--scaffold-block ${survivalOpts.scaffold} isn't a block in this Minecraft version`)
      for (const b of bots.slice(1)) {
        const g = b.game.gameMode
        if (g === 'adventure' || g === 'spectator') throw new Error(`${b.username} is in ${g} mode and can't place blocks. In the server, type: /gamemode survival ${b.username}`)
      }
      const { createIO } = require('./survival/io')
      const sOpts = { owner, scaffold: survivalOpts.scaffold, waitTimeout: survivalOpts.waitTimeout, nightPause: !survivalOpts.keepAtNight, ledgerFile: path.resolve(file) + '.survival.json', throttle: runOpts.throttle }
      log(`Survival mode: ${abs.size} blocks. Owner: ${owner || '(none, chat commands off)'}.`)
      let r
      if (bots.length > 1) {
        const { SurvivalCrew } = require('./survival/crew')
        const crewProgress = new CrewProgress(path.resolve(file), planHash('survival-crew' + origin.join(','), [...abs]))
        if (o.fresh) crewProgress.clear()
        const queue = new AreaQueue(abs, { doneKeys: o.fresh ? [] : crewProgress.load() })
        survivalCrew = new SurvivalCrew({
          ios: bots.map(b => ({ name: b.username, io: createIO(b, { owner, chests: survivalOpts.chests, chestArea: survivalOpts.chestArea, log }) })),
          targets: abs, queue, progress: crewProgress, registry: bot.registry, log, opts: sOpts
        })
        r = await survivalCrew.run()
      } else {
        const { SurvivalRun } = require('./survival/run')
        const io = createIO(bot, { owner, chests: survivalOpts.chests, chestArea: survivalOpts.chestArea, log })
        survivalRun = new SurvivalRun({ io, targets: abs, registry: bot.registry, log, opts: sOpts })
        r = await survivalRun.run()
      }
      if (r.failed.length) exitCode = 2
      log('Done!')
    } else {
      const items = planPlacements(abs)
      log(`Placing ${items.length} blocks (already-correct blocks are skipped, so re-running resumes)...`)
      let r
      if (bots.length > 1) {
        const { runPlaceCrew } = require('./modes/place-crew')
        const crewProgress = new CrewProgress(path.resolve(file), planHash('place-crew' + origin.join(','), items))
        if (o.fresh) crewProgress.clear()
        const queue = new AreaQueue(abs, { doneKeys: o.fresh ? [] : crewProgress.load() })
        log(`${bots.length} bots share ${queue.total} area(s) of 8x8${queue.count('done') ? `, ${queue.count('done')} already done last time` : ''}.`)
        r = await runPlaceCrew({ bots, queue, progress: crewProgress, opts: runOpts, log, total: items.length, reconnect: joinOne })
        if (!r.failed.length) crewProgress.clear()
      } else {
        const { runPlaceMode } = require('./modes/place')
        r = await runPlaceMode({ bot, items, opts: runOpts, log })
      }
      if (r.failed.length) exitCode = 2
      log('Done!')
    }
  } catch (err) {
    log(`Error: ${err.message}`)
    exitCode = 1
  } finally {
    finished = true
    for (const b of bots) { try { b.quit() } catch {} }
  }
  setTimeout(() => process.exit(exitCode), 300)
}

main().catch(err => { console.error(`Error: ${err.message}`); process.exit(1) })
