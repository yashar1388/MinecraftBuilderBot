'use strict'
// Several bots on one build: bot names, the shared work queue (areas), the
// shared speed limit and joining one bot after another. See docs/multi-bot.md.

const fs = require('fs')

const AREA = 8 // areas are 8x8 columns, lined up with the world grid
const MAX_BOTS = 8
const NAME_RE = /^[A-Za-z0-9_]{1,16}$/

/**
 * Works out the bot names from the options:
 *   --bot-names A,B,C  exact names (their number = how many bots)
 *   --bots N [--bot-prefix P]   P1..PN (P defaults to Builder)
 *   --bot-name Name / --username Name   the name of a single bot
 * cfg uses the config file's keys: botNames, bots, botPrefix, botName.
 */
function resolveBotNames ({ botNames, bots, botPrefix, botName } = {}) {
  const list = botNames === undefined || botNames === null || botNames === ''
    ? []
    : (Array.isArray(botNames) ? botNames : String(botNames).split(/[\s,;]+/)).map(s => String(s).trim()).filter(Boolean)
  let n = null
  if (bots !== undefined && bots !== null && String(bots).trim() !== '') {
    n = Number(bots)
    if (!Number.isInteger(n) || n < 1 || n > MAX_BOTS) throw new Error(`--bots must be a whole number from 1 to ${MAX_BOTS}`)
  }
  let names
  if (list.length) {
    if (n !== null && n !== list.length) throw new Error(`--bots ${n} but --bot-names has ${list.length} name(s). Give one name per bot (or leave out --bots).`)
    if (list.length > MAX_BOTS) throw new Error(`At most ${MAX_BOTS} bots`)
    names = list
  } else if (n !== null && n > 1) {
    const prefix = botPrefix || 'Builder'
    if (!/^[A-Za-z0-9_]{1,15}$/.test(prefix)) throw new Error('--bot-prefix needs 1-15 letters, digits or _')
    names = Array.from({ length: n }, (_, i) => prefix + (i + 1))
  } else {
    names = [botName || (botPrefix && n === 1 ? botPrefix : null) || 'Builder']
  }
  for (const nm of names) if (!NAME_RE.test(nm)) throw new Error(`Bot name "${nm}" won't work: names need 1-16 letters, digits or _`)
  const lower = names.map(s => s.toLowerCase())
  if (new Set(lower).size !== lower.length) throw new Error('Every bot needs its own name')
  return names
}

const areaKey = (ax, az) => ax + ',' + az

/**
 * The shared work queue. Splits Map("x,y,z" -> block) into 8x8-column areas.
 *
 * Area states: todo | active | done | blocked | partial
 *   claim(bot, pos)       -> area or null (prefers areas not touching others' active ones)
 *   finish(area, leftover)  leftover = Map of blocks for the end pass (or empty)
 *   block(area, missing)  can't go on for lack of materials: set aside
 *   unblock()             materials arrived: blocked areas back to todo
 *   release(area)         its bot disconnected: back to todo
 */
class AreaQueue {
  constructor (absBlocks, { size = AREA, doneKeys = [] } = {}) {
    this.size = size
    this.areas = new Map()
    for (const [k, b] of absBlocks) {
      const a = k.indexOf(','); const c = k.lastIndexOf(',')
      const x = Number(k.slice(0, a)); const z = Number(k.slice(c + 1))
      const ax = Math.floor(x / size); const az = Math.floor(z / size)
      const ak = areaKey(ax, az)
      let area = this.areas.get(ak)
      if (!area) {
        area = { key: ak, ax, az, x0: ax * size, z0: az * size, x1: ax * size + size - 1, z1: az * size + size - 1, blocks: new Map(), state: 'todo', bot: null, missing: null }
        this.areas.set(ak, area)
      }
      area.blocks.set(k, b)
    }
    for (const k of doneKeys) { const a = this.areas.get(k); if (a) a.state = 'done' }
    this.endPool = new Map()
    this.order = [...this.areas.values()].sort((p, q) => p.az - q.az || (p.az & 1 ? q.ax - p.ax : p.ax - q.ax))
    this.order.forEach((a, i) => { a.index = i })
  }

  get total () { return this.areas.size }
  count (state) { let n = 0; for (const a of this.areas.values()) if (a.state === state) n++; return n }
  active (exceptBot = null) { return [...this.areas.values()].filter(a => a.state === 'active' && a.bot !== exceptBot) }
  ofBot (bot) { return [...this.areas.values()].find(a => a.state === 'active' && a.bot === bot) || null }
  areaAt (x, z) { return this.areas.get(areaKey(Math.floor(x / this.size), Math.floor(z / this.size))) || null }
  touches (a, b) { return Math.abs(a.ax - b.ax) <= 1 && Math.abs(a.az - b.az) <= 1 }

  claim (bot, pos = null) {
    const others = this.active(bot)
    const todo = this.order.filter(a => a.state === 'todo')
    if (!todo.length) return null
    const dist = a => pos ? Math.abs((a.x0 + a.x1) / 2 - pos[0]) + Math.abs((a.z0 + a.z1) / 2 - pos[2]) : a.index
    const byDist = (p, q) => dist(p) - dist(q) || p.index - q.index
    const apart = todo.filter(a => !others.some(o => this.touches(a, o))).sort(byDist)
    const pick = apart[0] || todo.sort(byDist)[0]
    pick.state = 'active'; pick.bot = bot
    return pick
  }

  finish (area, leftover = new Map()) {
    for (const [k, b] of leftover) this.endPool.set(k, b)
    area.state = leftover.size ? 'partial' : 'done'
    area.bot = null
  }

  block (area, missing) { area.state = 'blocked'; area.bot = null; area.missing = missing }
  unblock () { let n = 0; for (const a of this.areas.values()) if (a.state === 'blocked') { a.state = 'todo'; a.missing = null; n++ } return n }
  release (area) { if (area && area.state === 'active') { area.state = 'todo'; area.bot = null } }

  /** True once no area is waiting to be done or being worked on. */
  allSettled () { for (const a of this.areas.values()) if (a.state === 'todo' || a.state === 'active') return false; return true }
  doneKeys () { return [...this.areas.values()].filter(a => a.state === 'done').map(a => a.key) }

  /** Is (x, z) inside an area another bot is working on? */
  othersArea (bot, x, z) { const a = this.areaAt(x, z); return Boolean(a && a.state === 'active' && a.bot !== bot) }
}

/** Saved list of finished areas, so a re-run skips them. */
class CrewProgress {
  constructor (buildFile, hash) {
    this.file = buildFile + '.' + hash.slice(0, 8) + '.bots.json'
    this.hash = hash
  }

  load () {
    try { const d = JSON.parse(fs.readFileSync(this.file, 'utf8')); if (d.hash === this.hash && Array.isArray(d.done)) return d.done } catch {}
    return []
  }

  save (queue) {
    if (!this.file) return
    const tmp = this.file + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify({ hash: this.hash, areaSize: queue.size, done: queue.doneKeys(), savedAt: new Date().toISOString() }))
    fs.renameSync(tmp, this.file)
  }

  clear () { try { fs.unlinkSync(this.file) } catch {} }
}

/**
 * Shared speed limit: at most `rate` actions per second over all bots together.
 * take() resolves when it's this caller's turn.
 */
class Throttle {
  constructor (rate = 20, { now = () => Date.now(), sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
    this.gap = rate > 0 ? 1000 / rate : 0
    this.next = 0
    this.now = now
    this.sleep = sleep
  }

  async take () {
    if (!this.gap) return
    const t = this.now()
    const at = Math.max(t, this.next)
    this.next = at + this.gap
    if (at > t) await this.sleep(at - t)
  }
}

/**
 * Joins every bot, one after another. connectOne(name) -> bot.
 * Retries a refused join ("throttled", "logged in too fast") up to 3 times.
 */
async function connectAll (names, connectOne, { log = console.log, gap = 1500, retryWait = 5000, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  const bots = []
  for (let i = 0; i < names.length; i++) {
    if (i) await sleep(gap)
    for (let attempt = 1; ; attempt++) {
      try { bots.push(await connectOne(names[i])); break } catch (e) {
        const throttled = /throttl|too fast|too quickly|wait before reconnect/i.test(e.message)
        if (throttled && attempt <= 3) { log(`  ${names[i]}: the server says to slow down, trying again in ${retryWait / 1000}s...`); await sleep(retryWait); continue }
        for (const b of bots) { try { b.quit() } catch {} }
        throw new Error(`${names[i]} couldn't join: ${e.message}`)
      }
    }
  }
  return bots
}

module.exports = { resolveBotNames, AreaQueue, CrewProgress, Throttle, connectAll, AREA, MAX_BOTS }
