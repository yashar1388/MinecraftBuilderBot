'use strict'
const { opToCommand } = require('../planner')
const { sleep } = require('../bot')

// Server replies that mean something is really wrong (not just "already that block").
const FATAL = [/unknown or incomplete command/i, /command not found/i, /unknown command/i, /you do not have permission/i, /permission level/i]
const WARN = [/not loaded/i, /too many blocks/i, /invalid block/i, /unknown block/i, /expected/i, /out of the world/i, /incorrect argument/i]

// Waits until the server has handled everything we sent so far (it answers a
// statistics request in order). This keeps us from flooding a busy server.
function syncServer (bot, timeoutMs = 10000) {
  return new Promise(resolve => {
    const t = setTimeout(() => finish(false), timeoutMs)
    function done () { finish(true) }
    function finish (ok) { clearTimeout(t); bot._client.removeListener('statistics', done); resolve(ok) }
    bot._client.once('statistics', done)
    try {
      bot._client.write('client_command', bot.supportFeature('respawnIsPayload') ? { payload: 1 } : { actionId: 'request_stats' })
    } catch { finish(false) }
  })
}

function fmtTime (s) {
  s = Math.round(s)
  const h = Math.floor(s / 3600); const m = Math.floor(s / 60) % 60
  return h ? `${h}h ${m}m` : m ? `${m}m ${s % 60}s` : `${s}s`
}

async function runCommandMode ({ bot, ops, progress, opts, log }) {
  let fatal = null
  const warnings = []
  let notLoaded = false
  const onMsg = (msg, position) => {
    if (position === 'chat') return
    if (FATAL.some(r => r.test(msg))) fatal = msg
    else if (WARN.some(r => r.test(msg))) {
      warnings.push(msg)
      if (/not loaded/i.test(msg)) notLoaded = true
    }
    if (opts.verbose) log(`  server: ${msg}`)
  }
  bot.on('messagestr', onMsg)
  const checkFatal = () => { if (fatal) throw new Error(`Server refused the command: "${fatal}". Is the bot opped? Run: /op ${bot.username}`) }

  // Hover instead of falling into the build while we teleport around.
  if (bot.game.gameMode !== 'creative' && bot.game.gameMode !== 'spectator') {
    bot.chat(`/gamemode creative ${bot.username}`)
    await sleep(500)
  }
  bot.creative.startFlying()

  const useForceload = opts.forceload !== false && bot.registry.version['>=']('1.14.4')
  let forceloaded = null
  const releaseForceload = async () => {
    if (!forceloaded) return
    bot.chat(`/forceload remove ${forceloaded}`)
    forceloaded = null
    await sync(3000)
  }
  bot._mcbuildCleanup = () => { if (forceloaded) bot.chat(`/forceload remove ${forceloaded}`) }

  // Groups of ops per region (ops are already sorted region by region).
  const regionStart = []
  for (let i = 0; i < ops.length; i++) if (i === 0 || ops[i].region !== ops[i - 1].region) regionStart.push(i)
  const regionEnd = i => { const r = regionStart.indexOf(i); return r + 1 < regionStart.length ? regionStart[r + 1] : ops.length }

  // Ops are safe to repeat, so on resume we restart the region we were in.
  let start = 0
  for (const rs of regionStart) if (rs <= progress.next) start = rs
  if (progress.next > 0) log(`Resuming from step ${start + 1}/${ops.length} (start of the region it stopped in)`)

  let sinceSync = 0
  let syncEvery = opts.syncEvery
  let lastLog = 0
  const t0 = Date.now()
  const nRegions = regionStart.length

  const sync = (ms = 5000) => syncEvery === Infinity ? sleep(200) : syncServer(bot, ms)

  async function send (op) {
    bot.chat('/' + opToCommand(op))
    sinceSync++
    // Big /fill commands are heavy for the server: pace by blocks changed. Clearing
    // waits for the server after every box instead (mostly air, so usually quick).
    const wait = op.clear ? opts.delay : Math.max(opts.delay, Math.round(op.count / opts.maxBps * 1000))
    if (wait) await sleep(wait)
    if (sinceSync >= syncEvery || op.clear) {
      sinceSync = 0
      if (syncEvery !== Infinity && !(await syncServer(bot, 5000))) {
        syncEvery = Infinity
        log('  (server doesn\'t answer sync requests, pacing by --delay only)')
      }
    }
  }

  try {
    for (const rs of regionStart) {
      if (rs < start) continue
      const re = regionEnd(rs)
      const [x0, z0, x1, z1] = ops[rs].rbox
      const top = Math.max(...ops.slice(rs, re).map(o => o.to[1]))
      // One teleport per region: hover above its middle.
      const cx = Math.floor((x0 + x1) / 2); const cz = Math.floor((z0 + z1) / 2)
      bot.chat(`/tp ${bot.username} ${cx} ${Math.min(top + 4, 318)} ${cz}`)
      if (useForceload) {
        await releaseForceload()
        forceloaded = `${x0} ${z0} ${x1} ${z1}`
        bot.chat(`/forceload add ${forceloaded}`)
      }
      await sync()
      await sleep(opts.tpWait)
      checkFatal()
      const regionNo = regionStart.indexOf(rs) + 1
      log(`Region ${regionNo}/${nRegions}: x ${x0}..${x1}, z ${z0}..${z1}, ${re - rs} commands`)

      for (let attempt = 1; attempt <= 2; attempt++) {
        notLoaded = false
        for (let i = rs; i < re; i++) {
          checkFatal()
          const op = ops[i]
          await send(op)
          progress.next = Math.max(progress.next, i + 1)
          if (i % 50 === 0) progress.save()
          const now = Date.now()
          if (now - lastLog > 5000 || i === ops.length - 1) {
            lastLog = now
            const rate = (i + 1 - start) / Math.max(1, (now - t0) / 1000)
            log(`  [${i + 1}/${ops.length}] ${(100 * (i + 1) / ops.length).toFixed(1)}%  ${Math.round(rate)} cmd/s  ~${fmtTime((ops.length - i - 1) / rate)} left`)
          }
        }
        await sync()
        await sleep(300) // last replies
        if (!notLoaded) break
        if (attempt === 1) { log('  Some chunks weren\'t loaded yet, redoing this region...'); await sleep(2000) }
      }
    }
    await sleep(500)
    checkFatal()
  } finally {
    bot.removeListener('messagestr', onMsg)
    await releaseForceload().catch(() => {})
    progress.save()
  }
  const real = warnings.filter(w => !/not loaded/i.test(w) || notLoaded)
  if (real.length) {
    log(`Finished with ${real.length} server warning(s), first few:`)
    real.slice(0, 5).forEach(w => log(`  - ${w}`))
  }
  return { warnings: real }
}

module.exports = { runCommandMode }
