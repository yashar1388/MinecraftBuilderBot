'use strict'
const mineflayer = require('mineflayer')
const mc = require('minecraft-protocol')

function friendly (err, cfg) {
  const m = /No data available for version (\S+)/.exec(err.message || '')
  if (!m) return err
  return new Error(`This server runs Minecraft ${m[1]}, but the installed Mineflayer only supports up to ${mineflayer.latestSupportedVersion}.\n` +
    '  Fixes: run "npm update" in case support has been released, or put ViaProxy between the bot and the server\n' +
    `  (see "Newer Minecraft versions" in the README), then connect to the proxy with --version ${mineflayer.latestSupportedVersion}.`)
}

// Asks the server its version before joining, so we can fail with a clear message.
async function checkVersion (cfg, log) {
  if (cfg.version) return
  let res
  try { res = await mc.ping({ host: cfg.host, port: cfg.port, closeTimeout: 8000 }) } catch (err) {
    throw new Error(`Can't reach ${cfg.host}:${cfg.port} (${err.message}). Is the server running and the address right?`)
  }
  const name = res && res.version && res.version.name
  const supported = mineflayer.testedVersions || []
  const data = name && require('minecraft-data')(name.replace(/^\D+/, ''))
  if (name && (!data || !data.protocol)) {
    throw friendly(new Error(`No data available for version ${name}`), cfg)
  }
  if (name) log(`Server reports Minecraft ${name}${supported.includes(name) ? '' : ' (not on Mineflayer\'s tested list, trying anyway)'}`)
}

async function connect (cfg, log) {
  await checkVersion(cfg, log)
  return new Promise((resolve, reject) => {
    const bot = mineflayer.createBot({
      host: cfg.host,
      port: cfg.port,
      username: cfg.username,
      auth: cfg.auth,
      version: cfg.version || false, // false = auto-detect from the server
      hideErrors: false
    })
    let spawned = false
    bot.once('spawn', () => { spawned = true; resolve(bot) })
    bot.on('kicked', (reason) => {
      const text = typeof reason === 'string' ? reason : JSON.stringify(reason)
      log(`Kicked by server: ${text}`)
      if (!spawned) reject(new Error(`Kicked while joining: ${text}`))
    })
    bot.on('error', (err) => {
      if (!spawned) reject(friendly(err, cfg))
      else log(`Bot error: ${err.message}`)
    })
    bot.on('end', (why) => { if (!spawned) reject(new Error(`Connection closed before spawning (${why})`)) })
  })
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

// Resolves "@PlayerName" to that player's block position (they must be near the bot).
async function resolvePlayerOrigin (bot, name) {
  for (let i = 0; i < 20; i++) {
    const p = bot.players[name]
    if (p && p.entity) {
      const pos = p.entity.position
      return [Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z)]
    }
    await sleep(250)
  }
  throw new Error(`Can't see player "${name}". They need to be online and within view distance of the bot ` +
    `(tip: /tp ${bot.username} ${name}), or pass --origin x,y,z instead.`)
}

module.exports = { connect, sleep, resolvePlayerOrigin }
