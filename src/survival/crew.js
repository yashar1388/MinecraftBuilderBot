'use strict'
// Survival mode with several bots. Each bot takes the next free 8x8 area and
// builds it with its own SurvivalRun; they share the chests, the scaffold
// record, the "missing" list, the chat queue and the owner's commands.
// See docs/multi-bot.md.

const { SurvivalRun, Ledger } = require('./run')
const { ChestIndex } = require('./supplies')
const { ChatOut, HELP } = require('./commands')
const { key, unkey, PlanWorld } = require('./world')
const { Planner } = require('./planner')
const { baseOf, itemFor, describeItems, prettyName } = require('./materials')

class SurvivalCrew {
  /**
   * ios: [{ name, io }] (first = the one that listens for commands)
   * queue: AreaQueue over the targets. progress: CrewProgress or null.
   */
  constructor ({ ios, targets, queue, progress = null, opts = {}, log = console.log, registry = null }) {
    this.log = log
    this.registry = registry
    this.queue = queue
    this.progress = progress
    this.targets = new Map(targets)
    this.opts = { scaffold: 'dirt', ...opts }
    const leader = ios[0].io
    this.shared = {
      chests: new ChestIndex(),
      ledger: new Ledger(this.opts.ledgerFile, this.opts.scaffold),
      unavailable: new Set(),
      skipped: new Set(),
      chat: new ChatOut((line, via) => (via || leader).chat(line), { gap: this.opts.chatGap ?? 3000, now: () => leader.now(), timer: (fn, ms) => setTimeout(fn, ms) })
    }
    // the whole build's box: "can I still get out?" looks at all of it
    const lo = [Infinity, Infinity, Infinity]; const hi = [-Infinity, -Infinity, -Infinity]
    for (const k of this.targets.keys()) { const v = unkey(k); for (let i = 0; i < 3; i++) { lo[i] = Math.min(lo[i], v[i]); hi[i] = Math.max(hi[i], v[i]) } }
    this.box = { lo, hi }
    this.placed = 0
    this.total = 0
    this.lastLog = 0
    this.stopRequested = false
    this.restock = null // the one shared wait for materials
    this.waitingRun = null
    this.endPassBy = null
    this.runs = ios.map(({ name, io }) => {
      const run = new SurvivalRun({
        io,
        targets: new Map(),
        registry,
        name,
        shared: this.shared,
        log: m => log(`[${name}] ${m}`),
        opts: {
          ...this.opts,
          chatLog: log,
          planExtra: () => this.planExtra(run),
          othersNear: pos => this.othersNear(run, pos),
          wouldTrap: (pos, block) => this.wouldTrap(run, pos, block),
          othersCarry: item => this.others(run).some(o => (o.io.items().get(item) || 0) > 0),
          onPlaced: () => this.onPlaced()
        }
      })
      run.state = 'starting'
      return run
    })
  }

  get leader () { return this.runs[0] }
  others (run) { return this.runs.filter(r => r !== run && !r.left) }

  say (text) { this.log(`[chat] ${text}`); this.shared.chat.say(text) }

  // ---------- rules that keep bots out of each other's way ----------

  planExtra (run) {
    const avoid = new Set()
    const othersFeet = []
    for (const o of this.others(run)) {
      const [x, y, z] = o.io.feet()
      avoid.add(key(x, y, z)); avoid.add(key(x, y + 1, z))
      // on a pillar: it will come down to the pillar's foot
      let fy = y
      while (this.shared.ledger.has(x, fy - 1, z)) fy--
      othersFeet.push([x, fy, z])
    }
    return {
      box: this.box,
      avoid,
      othersFeet,
      deferClosers: !run.endPass,
      wideRegion: Boolean(run.endPass),
      // no pillar inside another bot's area, or where any part of the build still has to go
      noScaffold: (x, y, z) => {
        if (this.queue.othersArea(run.name, x, z)) return true
        const want = this.targets.get(key(x, y, z))
        if (!want) return false
        const it = itemFor(want)
        if (it.air || it.auto) return false
        const cur = run.io.blockState(x, y, z)
        return !cur || baseOf(cur) !== baseOf(want)
      }
    }
  }

  /** Right before placing: would this block shut another bot (or this one) inside the build? Plans can be a few seconds old. */
  wouldTrap (run, pos, block) {
    const extra = this.planExtra(run)
    if (!extra.othersFeet.length) return false
    const k = key(...pos)
    const P = new Planner(new PlanWorld((x, y, z) => run.io.blockState(x, y, z)), new Map([[k, block]]), run.io.feet(), { box: this.box, othersFeet: extra.othersFeet, scaffoldCells: [...this.shared.ledger.cells] })
    if (!P.info.has(k)) return false
    return !P.canEscape(run.io.feet(), k)
  }

  inBox (io) { const [x, , z] = io.feet(); return x >= this.box.lo[0] && x <= this.box.hi[0] && z >= this.box.lo[2] && z <= this.box.hi[2] }

  othersNear (run, pos) {
    return this.others(run).some(o => {
      const [x, y, z] = o.io.feet()
      return Math.abs(x - pos[0]) <= 1 && Math.abs(z - pos[2]) <= 1 && pos[1] >= y - 1 && pos[1] <= y + 2
    })
  }

  onPlaced () {
    this.placed++
    const now = Date.now()
    if (now - this.lastLog > 5000 || this.placed % 25 === 0) {
      this.lastLog = now
      this.log(`Placed ${this.placed}/${this.total} blocks (${this.queue.count('done') + this.queue.count('partial')}/${this.queue.total} areas done)`)
    }
  }

  // ---------- commands (from the owner, through the first bot) ----------

  onCommand ({ cmd, arg }) {
    this.log(`Command from ${this.opts.owner}: !${cmd}${arg ? ' ' + arg : ''}`)
    const all = this.runs.filter(r => !r.left)
    if (cmd === 'help') return this.say(HELP)
    if (cmd === 'status') return this.say(this.statusLine())
    if (cmd === 'pause') { all.forEach(r => { r.paused = true }); return this.say('Pausing all bots after their current block. Type !resume to carry on.') }
    if (cmd === 'resume') { all.forEach(r => { r.paused = false; r.wake('resume') }); return this.say('Carrying on.') }
    if (cmd === 'stop') {
      this.stop()
      return this.say('Stopping: taking down the scaffolding and putting things back.')
    }
    if (cmd === 'recheck') {
      if (!this.waitingRun) return this.say('Nobody is waiting for anything right now, but we\'ll look in the chests again on the next trip.')
      return this.waitingRun.wake('recheck')
    }
    if (cmd === 'skip') {
      const item = arg && (this.registry ? (this.registry.itemsByName[arg] ? arg : null) : arg)
      if (!item) return this.say(arg ? `I don't know "${arg}". Use the block's id, like !skip oak_planks` : 'Say which block, like !skip oak_planks')
      this.shared.skipped.add(item)
      this.shared.unavailable.delete(item)
      this.queue.unblock()
      this.say(`OK, building without ${prettyName(item, this.registry)}.`)
      if (this.waitingRun) this.waitingRun.wake('skip')
    }
  }

  /** Ctrl+C: every bot gets down from its pillar, puts things back and stops. */
  stop () {
    this.stopRequested = true
    for (const r of this.runs) { r.stopRequested = true; r.wake('stop') }
  }

  statusLine () {
    const q = this.queue
    let s = `Placed ${this.placed}${this.total ? ' of about ' + this.total : ''} blocks, ${q.count('done') + q.count('partial')}/${q.total} areas done.`
    const parts = this.runs.map(r => `${r.name}: ${r.left ? 'left' : r.paused ? 'paused' : r.state}`)
    s += ' ' + parts.join(', ') + '.'
    if (this.waitingRun && this.waitingRun.waitingFor && this.waitingRun.waitingFor.size) s += ` Waiting for ${describeItems(this.waitingRun.waitingFor, { registry: this.registry, maxItems: 4 })}. Type !recheck when they're in a chest.`
    return s
  }

  // ---------- the shared wait for materials ----------

  missingNow () {
    const m = new Map()
    for (const a of this.queue.areas.values()) {
      if (a.state !== 'blocked' || !a.missing) continue
      for (const [i, n] of a.missing) if (!this.shared.skipped.has(i)) m.set(i, (m.get(i) || 0) + n)
    }
    return m
  }

  /** One bot waits (one message, one !recheck) while the others wait on it. Returns 'arrived' | 'stop' | 'timeout'. */
  waitForRestock (run) {
    if (this.restock) return this.restock
    this.restock = (async () => {
      const missing = this.missingNow()
      if (!missing.size) { this.queue.unblock(); return 'arrived' }
      // Another bot may have just put some back: look before asking the owner.
      if (await this.quietRecheck(run, missing)) { this.queue.unblock(); return 'arrived' }
      this.waitingRun = run
      run.state = 'waiting for materials'
      try {
        await run.waitForRestock(missing)
        this.queue.unblock()
        return 'arrived'
      } catch (e) {
        return e.why === 'timeout' ? 'timeout' : 'stop'
      } finally {
        this.waitingRun = null
        this.restock = null
      }
    })()
    return this.restock
  }

  /** Reads the chests; true if any missing item is there now (it's then usable again). */
  async quietRecheck (run, missing) {
    await run.refreshChests()
    const totals = this.shared.chests.totals()
    let any = false
    for (const item of missing.keys()) {
      if ((totals.get(item) || 0) + (run.io.items().get(item) || 0) > 0) { this.shared.unavailable.delete(item); any = true }
    }
    return any
  }

  // ---------- main ----------

  async run () {
    const leader = this.leader
    if (this.opts.owner) leader.io.onCommand(c => this.onCommand(c))
    else this.log('No owner name given, so chat commands (!recheck...) are off. Use --owner YourName to turn them on.')
    for (const r of this.runs) r.hookDeath()

    // the first bot looks in the chests and clears old scaffolding before the rest start
    await leader.indexChests()
    await leader.cleanupLeftovers()
    leader.targets = new Map(this.targets)
    leader.summary(this.runs.length)
    this.total = leader.totalPlacements
    leader.targets = new Map()
    this.log(`${this.runs.length} bots share ${this.queue.total} area(s) of ${this.queue.size}x${this.queue.size}${this.queue.count('done') ? `, ${this.queue.count('done')} already done last time` : ''}.`)

    const results = await Promise.allSettled(this.runs.map(r => this.worker(r)))
    for (const r of results) if (r.status === 'rejected') this.log(`A bot stopped with an error: ${r.reason && r.reason.message}`)

    // a bot that left with its pillar up: someone still here takes it down
    const alive = this.runs.find(r => !r.left && !(r.io.gone && r.io.gone()))
    if (alive && this.shared.ledger.cells.size) { try { await alive.cleanupLeftovers() } catch (e) { this.log(`Couldn't take down the leftover scaffolding: ${e.message}`) } }
    if (alive) { try { await alive.putBack() } catch {} }
    return this.report()
  }

  async worker (run) {
    const sleep = ms => run.io.sleep(ms)
    try {
      for (;;) {
        if (this.stopRequested) break
        if (run.io.gone && run.io.gone()) { run.left = true; this.log(`[${run.name}] Disconnected. The others carry on.`); break }
        const area = this.queue.claim(run.name, run.io.feet())
        if (area) {
          run.state = `area ${area.index + 1}`
          run.log(`Area ${area.index + 1}/${this.queue.total} (x ${area.x0}..${area.x1}, z ${area.z0}..${area.z1}), ${area.blocks.size} blocks`)
          run.targets = new Map(area.blocks)
          const res = await run.buildLoop({ waitWhenBlocked: false })
          if (res.status === 'blocked') {
            this.queue.block(area, res.missing)
            run.log(`Missing ${describeItems(res.missing, { registry: this.registry })} for this area, setting it aside`)
          } else if (res.status === 'stopped') {
            this.queue.release(area)
            if (res.why === 'disconnected') continue
            if (this.stopRequested || res.why === 'stop' || res.why === 'timeout') break
          } else {
            const leftover = new Map()
            for (const [k, r] of run.remaining || []) leftover.set(k, r.block)
            for (const [k] of run.gaveUp) leftover.delete(k)
            this.queue.finish(area, leftover)
            if (this.progress) this.progress.save(this.queue)
          }
          continue
        }
        // nothing free to take
        if (!this.queue.allSettled()) {
          // wait outside the build, by the chests, so nobody gets walled in
          if (run.state !== 'waiting for the others' && this.inBox(run.io)) { const home = this.shared.chests.positions()[0]; if (home) { try { await run.goNear(home) } catch {} } }
          run.state = 'waiting for the others'
          await sleep(1000); continue
        }
        if (this.queue.count('blocked')) {
          const r = await this.waitForRestock(run)
          if (r !== 'arrived') { this.stopRequested = true; this.runs.forEach(x => { x.stopRequested = true; x.wake('stop') }); break }
          continue
        }
        if (this.queue.endPool.size && !this.endPassBy) {
          this.endPassBy = run.name
          run.endPass = true
          run.state = 'end pass'
          run.log(`End pass: ${this.queue.endPool.size} block(s) that had to wait for other areas (doors last)`)
          // let the others walk out of the build first, so a door doesn't shut them in
          const inside = r => { const [x, , z] = r.io.feet(); return x >= this.box.lo[0] && x <= this.box.hi[0] && z >= this.box.lo[2] && z <= this.box.hi[2] }
          for (let i = 0; i < 240 && this.others(run).some(o => !(o.io.gone && o.io.gone()) && o.state !== 'done' && inside(o)); i++) await sleep(500)
          for (;;) {
            run.targets = new Map(this.queue.endPool)
            const res = await run.buildLoop({ waitWhenBlocked: false })
            if (res.status === 'blocked') {
              const missing = res.missing
              this.queue.areas.set('end', { key: 'end', state: 'blocked', missing, blocks: new Map() })
              const r = await this.waitForRestock(run)
              this.queue.areas.delete('end')
              if (r !== 'arrived') break
              continue
            }
            if (res.status === 'done') {
              this.endLeft = run.remaining || new Map()
              this.queue.endPool.clear()
            }
            break
          }
          continue
        }
        break
      }
    } finally {
      if (!(run.io.gone && run.io.gone())) {
        run.state = 'finished'
        try { await run.putBack() } catch (e) { run.log(`Couldn't put everything back: ${e.message}`) }
        run.state = 'done'
      }
    }
  }

  async report () {
    const left = new Map(this.endLeft || [])
    for (const [k, b] of this.queue.endPool) if (!left.has(k)) left.set(k, { block: b, reason: 'not reached before stopping' })
    for (const a of this.queue.areas.values()) {
      if (a.state === 'blocked' || a.state === 'todo' || a.state === 'active') {
        for (const [k, b] of a.blocks) { if (!left.has(k) && this.leader.io.blockState && baseOf(this.leader.io.blockState(...unkey(k)) || '') !== baseOf(b) && !itemFor(b).auto && !itemFor(b).air) left.set(k, { block: b, reason: a.state === 'blocked' ? 'missing from the chests' : 'not reached before stopping' }) }
      }
    }
    const wrongRotation = []
    for (const r of this.runs) {
      for (const [k, why] of r.gaveUp) left.set(k, { block: this.targets.get(k) || '', reason: why })
      wrongRotation.push(...r.wrongRotation)
    }
    this.log(`Placed ${this.placed} block(s) with ${this.runs.length} bots.`)
    if (left.size) {
      this.log(`${left.size} block(s) not built:`)
      ;[...left].slice(0, 15).forEach(([k, r]) => this.log(`  - ${r.block} at ${k.replace(/,/g, ' ')}: ${r.reason}`))
      if (left.size > 15) this.log(`  ...and ${left.size - 15} more`)
    }
    if (wrongRotation.length) {
      this.log(`${wrongRotation.length} block(s) ended up turned differently than the blueprint:`)
      wrongRotation.slice(0, 10).forEach(w => this.log(`  - ${w.pos.join(' ')}: wanted ${w.want}, got ${w.got}`))
    }
    if (this.shared.ledger.cells.size) this.log(`Scaffolding still up (${this.shared.ledger.cells.size} blocks); run again to take it down.`)
    const finished = !left.size && this.queue.allSettled() && !this.stopRequested
    if (finished && this.progress) this.progress.clear()
    this.say(this.stopRequested ? 'Stopped. Bye!' : left.size ? `Done, except ${left.size} block(s) we couldn't do (see the console).` : 'All done!')
    await this.shared.chat.flush(this.leader.io)
    return { placed: this.placed, failed: [...left].map(([k, r]) => ({ pos: unkey(k), block: r.block, reason: r.reason })), wrongRotation }
  }
}

module.exports = { SurvivalCrew }
