'use strict'
// A simulated survival world for testing survival mode without a server.
// It enforces the rules a real server does (reach, something to click,
// standing on something, inventory, chests) and copies the game's rotation
// rules for the common blocks, so wrong clicks show up as wrong rotations.

const { cellOf, key } = require('../src/survival/world')
const { baseOf, propsOf, stackSize } = require('../src/survival/materials')

const FACE_NAME = { '0,-1,0': 'down', '0,1,0': 'up', '0,0,-1': 'north', '0,0,1': 'south', '-1,0,0': 'west', '1,0,0': 'east' }
const OPP = { down: 'up', up: 'down', north: 'south', south: 'north', west: 'east', east: 'west' }
const AXIS_OF = { down: 'y', up: 'y', north: 'z', south: 'z', west: 'x', east: 'x' }

function yawToFacing (yaw) {
  // Mineflayer yaw: 0 = north, pi/2 = west, pi = south, -pi/2 = east
  const a = ((yaw % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI)
  const i = Math.round(a / (Math.PI / 2)) % 4
  return ['north', 'west', 'south', 'east'][i]
}

class FakeIO {
  constructor ({ ground = 63, blocks = new Map(), bot = [0, 64, 0], chests = [], reach = 4.5, inventory = new Map(), opts = {} } = {}) {
    this.ground = ground
    this.world = new Map(blocks)
    this.bot = bot.slice()
    this.reach = reach
    this.inv = new Map(inventory)
    this.chests = new Map() // key -> { pos, items: Map }
    for (const c of chests) { this.world.set(key(...c.pos), 'chest[facing=north,type=single]'); this.chests.set(key(...c.pos), { pos: c.pos.slice(), items: new Map(c.items) }) }
    this.lines = []
    this.log = []
    this.handlers = []
    this.deathHandlers = []
    this.look = { yaw: 0, pitch: 0 }
    this.scaffoldMax = 0
    this.opts = opts
    this.refusals = 0
    this.peers = [] // other bots in the same world (see joinWorld)
  }

  /** Puts this bot into another FakeIO's world: same blocks, same chests. */
  joinWorld (other) {
    this.world = other.world; this.chests = other.chests; this.ground = other.ground
    for (const p of [other, ...other.peers]) { p.peers.push(this); this.peers.push(p) }
    return this
  }

  tick () { return this.opts.tick ? new Promise(resolve => setImmediate(resolve)) : null }

  // ---- helpers for tests ----
  get (x, y, z) { const k = key(x, y, z); if (this.world.has(k)) return this.world.get(k); return y < this.ground ? 'dirt' : y === this.ground ? 'grass_block' : 'air' }
  set (x, y, z, s) { this.world.set(key(x, y, z), s) }
  command (cmd, arg = '') { for (const h of this.handlers) h({ cmd, arg, from: 'Owner' }) }
  count (item) { return this.inv.get(item) || 0 }
  give (item, n) { this.inv.set(item, this.count(item) + n); if (!this.inv.get(item)) this.inv.delete(item) }
  eye () { return [this.bot[0] + 0.5, this.bot[1] + 1.62, this.bot[2] + 0.5] }
  dist (p) { const e = this.eye(); return Math.hypot(e[0] - p[0], e[1] - p[1], e[2] - p[2]) }
  pass (x, y, z) { return cellOf(this.get(x, y, z)).pass }
  standAt (x, y, z) { return cellOf(this.get(x, y - 1, z)).stand && this.pass(x, y, z) && this.pass(x, y + 1, z) }

  // ---- io interface ----
  feet () { return this.bot.slice() }
  blockState (x, y, z) { return this.get(x, y, z) }
  now () { return Date.now() }
  sleep (ms) { return new Promise(resolve => setTimeout(resolve, Math.min(ms, 5))) }
  chat (text) { this.lines.push(text) }
  status () { return { health: 20, food: 20, timeOfDay: 1000, difficulty: 'normal', ...(this.opts.status || {}) } }
  async eat () { return false }
  onCommand (fn) { this.handlers.push(fn) }
  onDeath (fn) { this.deathHandlers.push(fn) }

  async walkPath (path) {
    await this.tick()
    const [sx, sy, sz] = path[0]
    if (sx !== this.bot[0] || sy !== this.bot[1] || sz !== this.bot[2]) throw new Error(`path starts at ${path[0]} but the bot is at ${this.bot}`)
    for (let i = 1; i < path.length; i++) {
      const [x, y, z] = path[i]; const [px, py, pz] = path[i - 1]
      if (Math.abs(x - px) + Math.abs(z - pz) !== 1 || y - py > 1 || py - y > 3) throw new Error(`bad step ${path[i - 1]} -> ${path[i]}`)
      if (!this.standAt(x, y, z)) throw new Error(`can't stand at ${path[i]} (${this.get(x, y - 1, z)} below)`)
      this.bot = [x, y, z]
    }
  }

  async place ({ pos, refPos, face, hit, look, item }) {
    await this.tick()
    if (!this.count(item)) throw new Error(`no ${item} in inventory`)
    const [x, y, z] = pos
    const self = refPos[0] === x && refPos[1] === y && refPos[2] === z
    const ref = this.get(...refPos)
    if (!self && !cellOf(ref).click) throw new Error(`can't click ${ref} at ${refPos}`)
    const facePoint = [refPos[0] + hit[0], refPos[1] + hit[1], refPos[2] + hit[2]]
    if (this.dist(facePoint) > this.reach) throw new Error(`too far: ${this.dist(facePoint).toFixed(2)} to ${facePoint}`)
    if ([this, ...this.peers].some(b => x === b.bot[0] && z === b.bot[2] && (y === b.bot[1] || y === b.bot[1] + 1))) { this.refusals++; return this.get(x, y, z) }
    if (look) this.look = look
    const faceName = FACE_NAME[face.join(',')] // direction from the clicked block to the new spot
    const cur = this.get(x, y, z)
    let state
    if (self) {
      if (!/_slab/.test(cur) || /double/.test(cur)) throw new Error('second slab into a non-slab')
      state = baseOf(cur) + '[type=double]'
    } else {
      if (!cellOf(cur).replace) { this.refusals++; return cur }
      state = this.resultOf(item, faceName, hit, refPos, pos)
      if (!state) return cur
    }
    this.set(x, y, z, state)
    if (/_door\[/.test(state)) this.set(x, y + 1, z, state.replace('half=lower', 'half=upper'))
    this.give(item, -1)
    return state
  }

  // A few of the game's rotation rules.
  resultOf (item, faceName, hit, refPos, pos) {
    const lookFacing = yawToFacing(this.look.yaw)
    const lookDir = this.look.pitch < -0.8 ? 'down' : this.look.pitch > 0.8 ? 'up' : lookFacing
    const relY = refPos[1] + hit[1] - pos[1]
    const sideTop = relY > 0.5
    if (/_stairs$/.test(item)) {
      const half = faceName === 'down' || (faceName !== 'up' && sideTop) ? 'top' : 'bottom'
      return `${item}[facing=${lookFacing},half=${half},shape=straight]`
    }
    if (/_slab$/.test(item)) {
      const type = faceName !== 'down' && (faceName === 'up' || !sideTop) ? 'bottom' : 'top'
      return `${item}[type=${type}]`
    }
    if (/_log$|_wood$|^basalt$|_pillar$|hay_block/.test(item)) return `${item}[axis=${AXIS_OF[faceName]}]`
    if (item === 'torch') return faceName === 'up' ? 'torch' : faceName === 'down' ? null : `wall_torch[facing=${faceName}]`
    if (/_door$/.test(item)) return `${item}[facing=${lookFacing},half=lower]`
    if (/^(furnace|chest)$|_glazed_terracotta$/.test(item)) return `${item}[facing=${OPP[lookFacing]}]`
    if (/^(dispenser|dropper|piston|barrel)$/.test(item)) return `${item}[facing=${OPP[lookDir]}]`
    return item
  }

  async dig (pos) {
    const [x, y, z] = pos
    if (this.dist([x + 0.5, y + 0.5, z + 0.5]) > this.reach) throw new Error('too far to dig')
    const cur = this.get(x, y, z)
    if (cellOf(cur).pass && !/torch/.test(cur)) return
    this.set(x, y, z, 'air')
    this.give(baseOf(cur).replace('grass_block', 'dirt'), 1)
  }

  async pillarStep (item) {
    const [x, y, z] = this.bot
    if (!this.count(item)) throw new Error('no scaffold blocks')
    if (!this.pass(x, y + 2, z)) throw new Error('no room to jump')
    if (!cellOf(this.get(x, y - 1, z)).click) throw new Error('nothing under me to place against')
    this.set(x, y, z, item)
    this.give(item, -1)
    this.bot = [x, y + 1, z]
    this.scaffoldCount = (this.scaffoldCount || 0) + 1
    this.scaffoldMax = Math.max(this.scaffoldMax, this.scaffoldCount)
  }

  async digBelow () {
    const [x, y, z] = this.bot
    const below = this.get(x, y - 1, z)
    if (cellOf(below).pass) throw new Error('nothing below me')
    this.set(x, y - 1, z, 'air')
    this.give(baseOf(below), 1)
    this.scaffoldCount = (this.scaffoldCount || 0) - 1
    let ny = y - 1
    while (this.pass(x, ny - 1, z) && ny > -64) ny--
    this.bot = [x, ny, z]
  }

  async collectDrops () {}

  items () { return new Map(this.inv) }
  gone () { return Boolean(this.disconnected) }
  isFood (name) { return /^(bread|cooked_\w+|apple|carrot|baked_potato)$/.test(name) }
  emptySlots () {
    let used = 0
    for (const [i, n] of this.inv) used += Math.ceil(n / stackSize(i))
    return Math.max(0, 36 - used)
  }

  async findChests () { return [...this.chests.values()].map(c => c.pos) }

  async openChest (pos) {
    const c = this.chests.get(key(...pos))
    if (!c) throw new Error('no chest there')
    if (this.dist([pos[0] + 0.5, pos[1] + 0.5, pos[2] + 0.5]) > this.reach) throw new Error('too far from the chest')
    const io = this
    return {
      items: () => new Map(c.items),
      async withdraw (item, n) {
        const have = c.items.get(item) || 0
        const t = Math.min(have, n)
        if (t <= 0) return 0
        if (io.emptySlots() === 0 && !io.count(item)) throw new Error('inventory full')
        c.items.set(item, have - t); if (!c.items.get(item)) c.items.delete(item)
        io.give(item, t)
        return t
      },
      async deposit (item, n) {
        const t = Math.min(n, io.count(item))
        io.give(item, -t)
        c.items.set(item, (c.items.get(item) || 0) + t)
        return t
      },
      async close () {}
    }
  }
}

module.exports = { FakeIO }
