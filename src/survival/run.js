'use strict'
// Survival mode: runs the plan with a real (or simulated) bot. Fetches blocks
// from chests, builds and takes down pillars, waits for "!recheck" when
// something is missing. See docs/survival-mode.md.
//
// The bot is used through a small "io" object (src/survival/io.js for
// Mineflayer, test/fake-io.js for tests):
//   feet() -> [x,y,z]            blockState(x,y,z) -> 'name[k=v]' | null
//   walkPath(path)               place(spec) -> new state | null
//   dig(pos)                     pillarStep(item)          digBelow()
//   collectDrops()               items() -> Map            emptySlots()
//   findChests() -> [pos]        openChest(pos) -> { items(), withdraw(item, n), deposit(item, n), close() }
//   chat(text)                   status() -> { health, food, timeOfDay, difficulty, gameMode }
//   eat() -> bool                onCommand(fn)             onDeath(fn)
//   sleep(ms)                    now()

const fs = require('fs')
const { PlanWorld, cellOf, key, unkey } = require('./world')
const { planSurvival, findPath } = require('./planner')
const { placementRule, rotationMatches, DIRS } = require('./orient')
const { billOfMaterials, describeItems, slotsFor, baseOf, propsOf, prettyName, itemFor } = require('./materials')
const { ChestIndex, needsAhead } = require('./supplies')
const { ChatOut, nextReminder, HELP } = require('./commands')

class Replan extends Error {}
class Refetched extends Replan {} // went to the chests: plan again from here (not a failure)
class Halt extends Error { constructor (why) { super(why); this.why = why } }

const EYE = 1.62
const isContainer = state => state && ['chest', 'trapped_chest', 'barrel'].includes(baseOf(state))
const near = (s, p, r) => Math.hypot(s[0] + 0.5 - (p[0] + 0.5), s[1] + EYE - (p[1] + 0.5), s[2] + 0.5 - (p[2] + 0.5)) <= r

/** Scaffold record: cells the bot placed and hasn't removed yet. */
class Ledger {
  constructor (file, scaffold) {
    this.file = file; this.scaffold = scaffold; this.cells = new Set(); this.owners = new Map()
    if (file && fs.existsSync(file)) {
      try {
        const d = JSON.parse(fs.readFileSync(file, 'utf8'))
        ;(d.scaffold || []).forEach(c => this.cells.add(c))
        for (const [c, o] of Object.entries(d.owners || {})) this.owners.set(c, o)
        if (d.scaffoldBlock) this.scaffold = d.scaffoldBlock
      } catch {}
    }
  }

  add (x, y, z, owner = null) { const k = key(x, y, z); this.cells.add(k); if (owner) this.owners.set(k, owner); this.save() }
  remove (x, y, z) { const k = key(x, y, z); this.cells.delete(k); this.owners.delete(k); this.save() }
  has (x, y, z) { return this.cells.has(key(x, y, z)) }
  save () {
    if (!this.file) return
    if (!this.cells.size) { try { fs.rmSync(this.file, { force: true }) } catch {} return }
    const tmp = this.file + '.tmp'
    const owners = {}
    for (const [c, o] of this.owners) if (this.cells.has(c)) owners[c] = o
    fs.writeFileSync(tmp, JSON.stringify({ scaffoldBlock: this.scaffold, scaffold: [...this.cells], owners }))
    fs.renameSync(tmp, this.file)
  }
}

class SurvivalRun {
  /**
   * shared (several bots): { chests, ledger, unavailable, skipped, chat } used by
   * every bot of the crew, and name = this bot's name. Without it the run is on its own.
   */
  constructor ({ io, targets, opts = {}, log = console.log, registry = null, shared = null, name = null }) {
    this.io = io
    this.log = log
    this.registry = registry
    this.opts = {
      reach: 4,
      scaffold: 'dirt',
      sectionSize: 6,
      waitTimeout: 0, // minutes, 0 = forever
      autoRecheck: 10, // minutes between quiet re-checks while waiting
      nightPause: true,
      owner: null,
      ...opts
    }
    this.scaffold = this.opts.scaffold
    this.targets = new Map(targets)
    this.name = name
    this.shared = shared
    this.ledger = shared ? shared.ledger : new Ledger(this.opts.ledgerFile, this.scaffold)
    this.chests = shared ? shared.chests : new ChestIndex()
    this.unavailable = shared ? shared.unavailable : new Set()
    this.skipped = shared ? shared.skipped : new Set()
    this.failed = new Map() // key -> tries
    this.gaveUp = new Map() // key -> reason
    this.wrongRotation = []
    this.placed = 0
    this.paused = false
    this.stopRequested = false
    this.dead = false
    this.waiter = null
    this.chat = shared ? shared.chat : new ChatOut(t => io.chat(t), { gap: this.opts.chatGap ?? 3000, now: () => io.now(), timer: (fn, ms) => setTimeout(fn, ms) })
  }

  say (text) { (this.opts.chatLog || this.log)(`[chat] ${text}`); this.chat.say(text, this.io) }
  pretty (item) { return prettyName(item, this.registry) }
  items (m, max = 6) { return describeItems(m, { registry: this.registry, maxItems: max }) }

  // ---------- commands ----------

  onCommand ({ cmd, arg }) {
    this.log(`Command from ${this.opts.owner}: !${cmd}${arg ? ' ' + arg : ''}`)
    if (cmd === 'help') return this.say(HELP)
    if (cmd === 'status') return this.say(this.statusLine())
    if (cmd === 'pause') { this.paused = true; return this.say('Pausing after this block. Type !resume to carry on.') }
    if (cmd === 'resume') { this.paused = false; this.wake('resume'); return this.say('Carrying on.') }
    if (cmd === 'stop') { this.stopRequested = true; this.wake('stop'); return this.say('Stopping: taking down my scaffolding and putting things back.') }
    if (cmd === 'recheck') { if (!this.waiter) return this.say('I\'m not waiting for anything right now, but I\'ll look in the chests again on my next trip.'); return this.wake('recheck') }
    if (cmd === 'skip') {
      const item = arg && (this.registry ? (this.registry.itemsByName[arg] ? arg : null) : arg)
      if (!item) return this.say(arg ? `I don't know "${arg}". Use the block's id, like !skip oak_planks` : 'Say which block, like !skip oak_planks')
      this.skipped.add(item)
      this.unavailable.delete(item)
      this.say(`OK, building without ${this.pretty(item)}.`)
      this.wake('skip')
    }
  }

  statusLine () {
    const total = this.totalPlacements || 0
    let s = `Placed ${this.placed}${total ? ' of about ' + total : ''} blocks.`
    if (this.waiter && this.waitingFor && this.waitingFor.size) s += ` Waiting for ${this.items(this.waitingFor, 4)}. Type !recheck when they're in a chest.`
    else if (this.paused) s += ' Paused, type !resume.'
    else s += ' Building.'
    return s
  }

  wake (why) { if (this.waiter) { const w = this.waiter; this.waiter = null; w(why) } }
  waitFor (ms) {
    return new Promise(resolve => {
      const t = ms ? setTimeout(() => { if (this.waiter === done) this.waiter = null; resolve('timeout') }, ms) : null
      const done = why => { clearTimeout(t); resolve(why) }
      this.waiter = done
    })
  }

  // ---------- world ----------

  world () { return new PlanWorld((x, y, z) => this.io.blockState(x, y, z)) }

  region (...points) {
    const xs = points.map(p => p[0]); const ys = points.map(p => p[1]); const zs = points.map(p => p[2])
    return { x0: Math.min(...xs) - 8, x1: Math.max(...xs) + 8, y0: Math.min(...ys) - 6, y1: Math.max(...ys) + 6, z0: Math.min(...zs) - 8, z1: Math.max(...zs) + 8 }
  }

  async goNear (pos, r = 4) {
    const from = this.io.feet()
    if (near(from, pos, r)) return
    const path = findPath(this.world(), from, (x, y, z) => near([x, y, z], pos, r) && !(x === pos[0] && z === pos[2]), this.region(from, pos))
    if (!path) throw new Error(`can't find a way from ${from.join(' ')} to ${pos.join(' ')}`)
    await this.io.walkPath(path)
  }

  // ---------- chests ----------

  async indexChests () {
    const list = await this.io.findChests()
    if (!list.length) throw new Error('No supply chests found. Give their positions (--chests "x,y,z x,y,z") or put chests within 16 blocks of the bot.')
    this.chests.candidates = list
    await this.refreshChests()
  }

  async refreshChests () {
    const list = this.chests.candidates
    for (const pos of list) {
      try { await this.readChest(pos) } catch (e) {
        this.chests.remove(pos)
        this.log(`  Couldn't open the chest at ${pos.join(' ')}: ${e.message}`)
      }
    }
    const count = this.chests.chests.size
    const contents = count ? this.items(this.chests.totals(), 8) || 'opened chests empty' : 'contents unknown'
    this.log(`Supply chests: opened ${count}/${list.length} (${contents})`)
    return count
  }

  async readChest (pos) {
    const state = this.io.blockState(...pos)
    if (state == null) throw new Error(`terrain not loaded there from ${this.io.feet().join(' ')}. Move the bot closer.`)
    if (!isContainer(state)) {
      // Suggest corrections without granting access to unselected inventories.
      const nearby = []
      for (let dx = -2; dx <= 2; dx++) {
        for (let dy = -2; dy <= 2; dy++) {
          for (let dz = -2; dz <= 2; dz++) {
            const distance = Math.hypot(dx, dy, dz)
            if (!distance || distance > 2) continue
            const point = [pos[0] + dx, pos[1] + dy, pos[2] + dz]
            const block = this.io.blockState(...point)
            if (isContainer(block)) nearby.push({ distance, label: `${baseOf(block)} at ${point.join(' ')}` })
          }
        }
      }
      nearby.sort((a, b) => a.distance - b.distance)
      const hint = nearby.length
        ? `Nearby: ${nearby.slice(0, 3).map(c => c.label).join(', ')}. Update the chest positions and restart.`
        : 'Aim at the chest and check Targeted Block in F3.'
      throw new Error(`found ${baseOf(state)}. ${hint}`)
    }
    await this.goNear(pos)
    const c = await this.io.openChest(pos)
    try { this.chests.update(pos, c.items()) } finally { await c.close() }
  }

  /** Takes `need` from the chests. Returns Map of what is still short. */
  async fetch (need) {
    if (!need.size) return new Map()
    const { take } = this.chests.planWithdraw(need, this.io.feet(), this.name)
    this.chests.reserve(this.name, take)
    try { return await this.fetchPlanned(need, take) } finally { this.chests.release(this.name) }
  }

  async fetchPlanned (need, take) {
    const byChest = new Map()
    for (const t of take) { const k = key(...t.pos); if (!byChest.has(k)) byChest.set(k, []); byChest.get(k).push(t) }
    for (const list of byChest.values()) {
      const pos = list[0].pos
      try {
        await this.goNear(pos)
        const c = await this.io.openChest(pos)
        try {
          this.chests.update(pos, c.items())
          for (const t of list) {
            const want = need.get(t.item) - (this.io.items().get(t.item) || 0) + (this.carriedAtStart.get(t.item) || 0)
            if (want <= 0) continue
            const got = await c.withdraw(t.item, Math.min(want, c.items().get(t.item) || 0))
            this.chests.taken(pos, t.item, got)
          }
          await this.grabFood(c, pos)
          this.chests.update(pos, c.items())
        } finally { await c.close() }
      } catch (e) { this.log(`  Trouble with the chest at ${pos.join(' ')}: ${e.message}`) }
    }
    const short = new Map()
    for (const [item, n] of need) {
      const got = (this.io.items().get(item) || 0) - (this.carriedAtStart.get(item) || 0)
      if (got < n) short.set(item, n - got)
    }
    return short
  }

  /** Takes a little food along when it has none, so it can eat on the job. */
  async grabFood (c, pos) {
    if (!this.io.isFood) return
    if ([...this.io.items()].some(([i, n]) => n > 0 && this.io.isFood(i))) return
    const food = [...c.items()].find(([i, n]) => n > 0 && this.io.isFood(i) && !(this.wanted && this.wanted.has(i)))
    if (!food) return
    try { const got = await c.withdraw(food[0], Math.min(8, food[1])); this.chests.taken(pos, food[0], got) } catch {}
  }

  /** Puts everything except `keep` back into the chests. */
  async putBack (keep = new Set()) {
    const carried = [...this.io.items()].filter(([i, n]) => n > 0 && !keep.has(i))
    if (!carried.length) return
    for (const pos of this.chests.positions()) {
      const left = [...this.io.items()].filter(([i, n]) => n > 0 && !keep.has(i))
      if (!left.length) break
      try {
        await this.goNear(pos)
        const c = await this.io.openChest(pos)
        try {
          for (const [item, n] of left) { try { await c.deposit(item, n) } catch {} }
          this.chests.update(pos, c.items())
        } finally { await c.close() }
      } catch (e) { this.log(`  Couldn't put things back in ${pos.join(' ')}: ${e.message}`) }
    }
  }

  // ---------- waiting for the owner ----------

  async waitForRestock (missing) {
    this.waitingFor = missing
    const home = this.chests.positions()[0]
    if (home) { try { await this.goNear(home) } catch {} }
    const cmd = this.opts.owner ? 'type !recheck in chat' : 'restart me'
    const access = () => this.say(`I couldn't open any supply chests. Check the coordinates and clear a path, then ${cmd}.`)
    if (!home) access()
    else this.say(`I'm missing ${this.items(missing)}. Put them in one of my chests and ${cmd}.`)
    const started = this.io.now()
    let reminders = 0
    let lastAuto = started
    for (;;) {
      const until = started + nextReminder(reminders)
      const timeoutAt = this.opts.waitTimeout ? started + this.opts.waitTimeout * 60000 : Infinity
      const autoAt = this.opts.autoRecheck ? lastAuto + this.opts.autoRecheck * 60000 : Infinity
      const wakeAt = Math.min(until, timeoutAt, autoAt)
      const why = await this.waitFor(Math.max(1000, wakeAt - this.io.now()))
      if (why === 'stop') throw new Halt('stop')
      if (why === 'skip') {
        for (const s of this.skipped) missing.delete(s)
        if (!missing.size) break
        continue
      }
      const now = this.io.now()
      if (why === 'timeout' && now >= timeoutAt) { this.say(`I waited ${this.opts.waitTimeout} minutes, so I'm stopping. Type nothing, just restart me when the chests are filled.`); throw new Halt('timeout') }
      const auto = why === 'timeout' && now >= autoAt
      if (why === 'recheck' || auto) {
        if (auto) lastAuto = now
        if (!await this.refreshChests()) { if (!auto) access(); continue }
        const totals = this.chests.totals()
        const still = new Map(); const arrived = []
        for (const [item, n] of missing) {
          const have = (totals.get(item) || 0) + (this.io.items().get(item) || 0)
          if (have > 0) arrived.push(item)
          if (have < n) still.set(item, n - have)
        }
        if (arrived.length) {
          // use whatever is there now; if it runs out again I'll come back and ask
          for (const item of arrived) this.unavailable.delete(item)
          this.say(!still.size ? 'Got it, thanks! Carrying on.' : `Thanks! Still short of ${this.items(still)}, building what I can.`)
          break
        }
        if (!auto) this.say(`I still can't find ${this.items(still)}. Type !recheck again once they're in a chest.`)
        continue
      }
      // reminder
      if (!this.chests.chests.size) access()
      else this.say(`Still waiting for ${this.items(missing, 4)}. Put them in a chest and ${cmd}.`)
      reminders++
    }
    this.waitingFor = null
  }

  // ---------- safety between steps ----------

  async checkpoint (onTower) {
    if (this.stopRequested) throw new Halt('stop')
    if (this.dead) throw new Halt('died')
    const st = this.io.status()
    if (st.food !== undefined && st.food < 14) {
      if (!(await this.io.eat())) { if (!this.saidHungry) { this.saidHungry = true; this.say('I\'m getting hungry and have no food. Some bread in a chest would help.') } } else this.saidHungry = false
    }
    if (st.health !== undefined && st.health < 8) throw new Halt('hurt')
    if (this.paused) throw new Halt('paused')
    const night = st.timeOfDay !== undefined && st.timeOfDay >= 13000 && st.timeOfDay < 23000
    if (!onTower && night && this.opts.nightPause && st.difficulty !== 'peaceful') throw new Halt('night')
  }

  // ---------- steps ----------

  async doStep (st) {
    const io = this.io
    if (st.type === 'walk') return io.walkPath(st.path)
    if (st.type === 'dig') {
      await io.dig(st.pos)
      if (!cellOf(io.blockState(...st.pos)).pass) throw new Replan('dig failed')
      return
    }
    if (st.type === 'pillar') {
      const [x, z] = st.column
      for (let y = st.from; y < st.to; y++) {
        if (!(io.items().get(this.scaffold) > 0)) throw new Replan('out of scaffold blocks')
        await io.pillarStep(this.scaffold)
        if (baseOf(io.blockState(x, y, z) || '') !== this.scaffold) throw new Replan('pillar step failed')
        this.ledger.add(x, y, z, this.name)
      }
      return
    }
    if (st.type === 'unpillar') {
      const [x, z] = st.column
      for (let y = st.from - 1; y >= st.to; y--) {
        if (!this.ledger.has(x, y, z)) throw new Replan('not my scaffold')
        if (baseOf(io.blockState(x, y, z) || '') === this.scaffold) await io.digBelow()
        this.ledger.remove(x, y, z)
      }
      await io.collectDrops()
      return
    }
    if (st.type === 'place') return this.place(st)
  }

  async place (st) {
    const io = this.io
    const k = key(...st.pos)
    if (this.chests.chests.has(k)) { // one of my own supply chests is in the way: never build over it
      this.gaveUp.set(k, 'one of my supply chests is there')
      this.targets.delete(k)
      throw new Replan('supply chest in the way')
    }
    if (!(io.items().get(st.item) > 0)) throw new Replan('need ' + st.item)
    const rule = placementRule(st.block)
    let spec
    if (st.refDir === 'self') {
      const top = propsOf(io.blockState(...st.pos) || '').type === 'top'
      spec = { pos: st.pos, refPos: st.pos, face: top ? [0, -1, 0] : [0, 1, 0], hit: [0.5, 0.5, 0.5], look: null, item: st.item }
    } else {
      const v = DIRS[st.refDir]
      const refPos = [st.pos[0] + v[0], st.pos[1] + v[1], st.pos[2] + v[2]]
      if (!cellOf(io.blockState(...refPos)).click) throw new Replan('nothing to click')
      spec = { pos: st.pos, refPos, face: [-v[0], -v[1], -v[2]], hit: rule.hit(st.refDir), look: rule.look(st.refDir), item: st.item }
    }
    if (this.opts.wouldTrap && st.refDir !== 'self' && this.opts.wouldTrap(st.pos, st.block)) throw new Replan('would shut someone in')
    if (this.opts.throttle) await this.opts.throttle.take()
    let got = await io.place(spec)
    const ok = s => s && baseOf(s) === baseOf(st.block) && (!st.secondHalf || /type=double/.test(s))
    if (!ok(got)) { await io.sleep(300); got = io.blockState(...st.pos) }
    if (!ok(got)) {
      // another bot standing there: not this block's fault, just try again later
      if (this.opts.othersNear && this.opts.othersNear(st.pos)) throw new Replan('another bot is in the way')
      const n = (this.failed.get(k) || 0) + 1
      this.failed.set(k, n)
      if (n >= 2) {
        this.gaveUp.set(k, 'the server refused it (spawn protection, or something standing there?)')
        this.targets.delete(k)
      }
      throw new Replan('placement refused')
    }
    this.placed++
    if (rule.check.length && !st.double && !rotationMatches(st.block, propsOf(got), rule.check)) this.wrongRotation.push({ pos: st.pos, want: st.block, got })
    if (this.opts.onPlaced) this.opts.onPlaced()
    else if (this.placed % 25 === 0) this.log(`Placed ${this.placed}/${this.totalPlacements} blocks`)
  }

  // ---------- leftovers from an earlier run ----------

  async cleanupLeftovers () {
    if (!this.ledger.cells.size) return
    this.log(`Taking down ${this.ledger.cells.size} scaffold block(s) left from last time...`)
    const cols = new Map()
    for (const c of [...this.ledger.cells]) {
      const [x, y, z] = unkey(c)
      if (baseOf(this.io.blockState(x, y, z) || '') !== this.scaffold) { this.ledger.remove(x, y, z); continue }
      const ck = x + ',' + z
      if (!cols.has(ck) || cols.get(ck)[1] < y) cols.set(ck, [x, y, z])
    }
    for (const [x, top, z] of cols.values()) {
      const from = this.io.feet()
      const onIt = from[0] === x && from[2] === z && from[1] === top + 1
      const path = onIt ? [from] : findPath(this.world(), from, (a, b, c) => a === x && c === z && b === top + 1, this.region(from, [x, top, z]))
      if (path) {
        await this.io.walkPath(path)
        let y = top
        while (this.ledger.has(x, y, z)) {
          if (baseOf(this.io.blockState(x, y, z) || '') === this.scaffold) await this.io.digBelow()
          this.ledger.remove(x, y, z); y--
        }
        await this.io.collectDrops()
        continue
      }
      // can't get on top: dig whatever can be reached from the ground, top down
      for (let y = top; y >= top - 64 && this.ledger.has(x, y, z); y--) {
        try { await this.goNear([x, y, z], this.opts.reach); await this.io.dig([x, y, z]); this.ledger.remove(x, y, z) } catch { break }
      }
    }
    if (this.ledger.cells.size) this.say(`I couldn't reach ${this.ledger.cells.size} of my old scaffold blocks (around ${[...this.ledger.cells][0].replace(/,/g, ' ')}). Please break them by hand.`)
  }

  // ---------- main ----------

  plan (scaffoldAvailable) {
    const targets = new Map()
    for (const [k, b] of this.targets) {
      if (this.skipped.size && this.skipped.has(itemFor(b).item)) continue
      targets.set(k, b)
    }
    const unavailable = new Set(this.unavailable)
    return planSurvival({
      world: this.world(),
      targets,
      start: this.io.feet(),
      opts: { reach: this.opts.reach, sectionSize: this.opts.sectionSize, scaffold: this.scaffold, unavailable, scaffoldCells: [...this.ledger.cells], maxScaffold: scaffoldAvailable, ...(this.opts.planExtra ? this.opts.planExtra() : {}) }
    })
  }

  async run () {
    const io = this.io
    if (this.opts.owner) io.onCommand(c => this.onCommand(c))
    else this.log('No owner name given, so chat commands (!recheck...) are off. Use --owner YourName to turn them on.')
    this.hookDeath()
    await this.indexChests()
    await this.cleanupLeftovers()
    this.summary()
    await this.buildLoop()
    return this.finish()
  }

  hookDeath () { this.io.onDeath(() => { this.dead = true; this.wake('died') }) }

  /** Material list for the whole build vs what's in the chests, in the console and in chat. bots = how many pillars can be up at once. */
  summary (bots = 1) {
    const io = this.io

    // what the whole build needs vs what the chests have
    const first = this.plan(Infinity)
    const bom = billOfMaterials(this.targets, { registry: this.registry })
    this.totalPlacements = first.stats.placements
    const scaffoldNeed = first.stats.scaffoldPeak ? (Math.ceil(first.stats.scaffoldPeak * 1.1) + 2) * bots : 0
    const needAll = new Map(bom.items)
    this.wanted = new Set([...bom.items.keys(), this.scaffold])
    if (scaffoldNeed) needAll.set(this.scaffold, (needAll.get(this.scaffold) || 0) + scaffoldNeed)
    this.log(`Material list: ${this.items(needAll, 50)}`)
    if (scaffoldNeed) this.log(`  (includes ${scaffoldNeed} ${this.pretty(this.scaffold)} for scaffolding: the most it needs at once, reused, plus a few spare${bots > 1 ? `, for each of the ${bots} bots` : ''})`)
    if (bom.unsupported.size) this.log(`Can't do these yet, skipping: ${[...bom.unsupported].map(([b, u]) => `${u.count} ${b} (${u.reason})`).join(', ')}`)
    const totals = this.chests.totals()
    const short = new Map()
    for (const [item, n] of needAll) { const have = (totals.get(item) || 0) + (io.items().get(item) || 0); if (have < n) short.set(item, n - have) }
    if (short.size && !this.chests.chests.size) this.say("I couldn't read any supply chests. Check the path and chest coordinates.")
    else if (short.size) this.say(`Heads-up: for the whole build I'm short of ${this.items(short)}. I'll build what I can and tell you when I need them.`)
    else this.say(`I've got everything for this build (${this.totalPlacements} blocks). Starting!`)
  }

  /**
   * Builds this.targets. waitWhenBlocked = false (several bots): instead of
   * waiting for the owner, returns { status: 'blocked', missing } so the crew
   * can move this bot to other work. Otherwise returns { status: 'done' | 'stopped' }.
   */
  async buildLoop ({ waitWhenBlocked = true } = {}) {
    const io = this.io
    this.carriedAtStart = new Map()
    this.remaining = null
    let stuck = 0
    for (;;) {
      try {
        await this.checkpoint(false)
        const scaffoldHave = (this.chests.totals().get(this.scaffold) || 0) + (io.items().get(this.scaffold) || 0)
        const p = this.plan(scaffoldHave)
        const steps = p.steps.filter(s => s.type !== 'section')
        const work = steps.filter(s => s.type === 'place' || s.type === 'dig' || s.type === 'unpillar')
        if (!work.length) {
          const missing = this.missingCounts(p)
          if (missing.size) {
            if (!waitWhenBlocked) return { status: 'blocked', missing }
            await this.waitForRestock(missing); continue
          }
          this.remaining = p.remaining
          return { status: 'done' }
        }
        const before = this.placed
        await this.runSteps(steps)
        if (this.placed === before) { if (++stuck > 8) { this.stuckHere('I keep getting stuck, so I\'m stopping here. See the console for what\'s left.'); return { status: 'done' } } } else stuck = 0
      } catch (e) {
        if (e instanceof Halt) {
          if (await this.handleHalt(e.why)) continue
          return { status: 'stopped', why: e.why }
        }
        if (e instanceof Refetched) continue
        if (io.gone && io.gone()) return { status: 'stopped', why: 'disconnected' }
        if (!(e instanceof Replan)) this.log(`  Problem: ${e.message} (re-planning)`)
        if (++stuck > 12) { this.stuckHere('I keep running into problems, so I\'m stopping here. See the console for details.'); return { status: 'done' } }
        await io.sleep(250)
      }
    }
  }

  // Gave up on what's left of this.targets: note it as not built (on its own the bot also says so).
  stuckHere (msg) {
    if (!this.shared) this.say(msg)
    else this.log(msg.replace('stopping here', 'leaving the rest of this area for the end'))
    this.remaining = this.notBuilt('got stuck')
  }

  /** Targets that aren't right in the world yet. Map key -> { block, reason }. */
  notBuilt (reason) {
    const left = new Map()
    for (const [k, b] of this.targets) {
      const [x, y, z] = unkey(k)
      const it = itemFor(b)
      if (it.auto) continue
      const cur = this.io.blockState(x, y, z)
      if (it.air ? cellOf(cur || 'air').pass : (cur && baseOf(cur) === baseOf(b) && (!/type=double/.test(b) || /type=double/.test(cur)))) continue
      left.set(k, { block: b, reason })
    }
    return left
  }

  missingCounts (p) {
    const m = new Map()
    if ([...p.remaining.values()].some(r => r.reason === 'needs more scaffold blocks')) {
      const full = this.plan(Infinity)
      const want = Math.ceil(full.stats.scaffoldPeak * 1.1) + 2
      const have = (this.chests.totals().get(this.scaffold) || 0) + (this.io.items().get(this.scaffold) || 0)
      if (want > have) m.set(this.scaffold, want - have)
    }
    for (const [, r] of p.remaining) {
      if (r.reason !== 'missing from the chests') continue
      const it = billOfMaterials(new Map([['0,0,0', r.block]])).items
      for (const [i, n] of it) m.set(i, (m.get(i) || 0) + n)
    }
    for (const [i, n] of [...m]) { if (i === this.scaffold) continue; const left = n - (this.io.items().get(i) || 0); if (left > 0) m.set(i, left); else m.delete(i) }
    return m
  }

  async runSteps (steps) {
    const io = this.io
    const f = io.feet()
    let onTower = this.ledger.has(f[0], f[1] - 1, f[2])
    for (let i = 0; i < steps.length; i++) {
      const st = steps[i]
      await this.checkpoint(onTower)
      if (!onTower && (st.type === 'place' || st.type === 'pillar' || st.type === 'walk')) {
        const have = io.items()
        const budget = io.emptySlots() + slotsFor(new Map([...have].filter(([i]) => i !== this.scaffold)), this.registry) - 1
        const ahead = needsAhead(steps, i, { freeSlots: budget, scaffold: this.scaffold, registry: this.registry, have })
        const scaffoldWant = ahead.scaffold ? Math.max(0, ahead.scaffold + Math.max(2, Math.ceil(ahead.scaffold * 0.1)) - (have.get(this.scaffold) || 0)) : 0
        const need = new Map(ahead.need)
        if (scaffoldWant) need.set(this.scaffold, (need.get(this.scaffold) || 0) + scaffoldWant)
        if (need.size) {
          this.carriedAtStart = io.items()
          const short = await this.fetch(need)
          this.carriedAtStart = new Map()
          // short of something this stretch needs: re-plan without it
          const blocking = [...short].filter(([item]) => item === this.scaffold ? (io.items().get(item) || 0) < ahead.scaffold : (io.items().get(item) || 0) === 0)
          // Only call it missing if the chests really have none left. If some are
          // there but the trip failed (no way to the chest, another bot got there
          // first...), just plan again.
          if (blocking.some(([item]) => (this.chests.totals().get(item) || 0) > 0)) throw new Replan('trip to the chests went wrong')
          // another bot is carrying them: it will use them or put them back soon
          if (this.opts.othersCarry && blocking.some(([item]) => this.opts.othersCarry(item))) { await io.sleep(2000); throw new Replan('another bot has them') }
          if (blocking.length) {
            for (const [item] of blocking) this.unavailable.add(item)
            throw new Replan('missing ' + blocking.map(b => b[0]).join(', '))
          }
          throw new Refetched('back from the chests')
        }
      }
      if (st.type === 'pillar') onTower = true
      await this.doStep(st)
      if (st.type === 'unpillar') { const g = io.feet(); onTower = this.ledger.has(g[0], g[1] - 1, g[2]) }
    }
  }

  // Returns true to carry on, false to finish.
  async handleHalt (why) {
    // get down first (plan with nothing to build just takes the tower down)
    const down = async () => {
      if (!this.ledger.cells.size) return
      const p = planSurvival({ world: this.world(), targets: new Map(), start: this.io.feet(), opts: { scaffold: this.scaffold, scaffoldCells: [...this.ledger.cells] } })
      for (const st of p.steps) await this.doStep(st)
    }
    try { await down() } catch (e) { this.log(`  Couldn't get down: ${e.message}`) }
    if (why === 'stop' || why === 'timeout') return false
    const home = this.chests.positions()[0]
    if (why === 'died') {
      const pos = this.io.feet()
      this.dead = false
      this.paused = true
      this.say(`I died${this.ledger.cells.size ? ` and some scaffolding is still up (around ${[...this.ledger.cells][0].replace(/,/g, ' ')})` : ''}. I'm at ${pos.join(' ')}. Type !resume when it's safe.`)
    }
    if (why === 'hurt') { this.paused = true; this.say('I\'m getting hurt, so I\'ve stopped. Type !resume when it\'s safe.') }
    if (why === 'night') {
      if (home) { try { await this.goNear(home) } catch {} }
      this.say('It\'s getting dark, so I\'m waiting by the chests until morning (type !resume to keep going anyway).')
      for (;;) {
        const r = await this.waitFor(20000)
        if (r === 'stop') return false
        if (r === 'resume') { this.opts.nightPause = false; return true }
        const t = this.io.status().timeOfDay
        if (t === undefined || t < 13000 || t >= 23000) { this.say('Morning! Back to work.'); return true }
      }
    }
    if (this.paused) {
      for (;;) {
        const r = await this.waitFor(0)
        if (r === 'stop') return false
        if (!this.paused) return true
      }
    }
    return true
  }

  async finish () {
    try { await this.putBack() } catch (e) { this.log(`Couldn't put everything back: ${e.message}`) }
    const left = new Map(this.remaining || [])
    for (const [k, why] of this.gaveUp) left.set(k, { block: this.targets.get(k) || '', reason: why })
    const skippedCount = [...this.targets.values()].filter(b => [...billOfMaterials(new Map([['0,0,0', b]])).items.keys()].some(i => this.skipped.has(i))).length
    this.log(`Placed ${this.placed} block(s).${skippedCount ? ` Skipped ${skippedCount} (you said !skip).` : ''}`)
    if (left.size) {
      this.log(`${left.size} block(s) not built:`)
      ;[...left].slice(0, 15).forEach(([k, r]) => this.log(`  - ${r.block} at ${k.replace(/,/g, ' ')}: ${r.reason}`))
      if (left.size > 15) this.log(`  ...and ${left.size - 15} more`)
    }
    if (this.wrongRotation.length) {
      this.log(`${this.wrongRotation.length} block(s) ended up turned differently than the blueprint:`)
      this.wrongRotation.slice(0, 10).forEach(w => this.log(`  - ${w.pos.join(' ')}: wanted ${w.want}, got ${w.got}`))
    }
    if (this.ledger.cells.size) this.log(`Scaffolding still up (${this.ledger.cells.size} blocks); run again to take it down.`)
    const failed = left.size
    this.say(this.stopRequested ? 'Stopped. Bye!' : failed ? `Done, except ${failed} block(s) I couldn't do (see the console).` : 'All done!')
    await this.chat.flush(this.io)
    return { placed: this.placed, failed: [...left].map(([k, r]) => ({ pos: unkey(k), block: r.block, reason: r.reason })), wrongRotation: this.wrongRotation }
  }
}

module.exports = { SurvivalRun, Ledger }
