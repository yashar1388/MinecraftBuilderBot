'use strict'
// Survival mode: the owner's chat commands (!recheck, !status, ...) and the
// bot's own chat lines (rate limited, cut to fit, reminders that back off).

const COMMANDS = ['recheck', 'status', 'skip', 'pause', 'resume', 'stop', 'help']
const HELP = 'Commands: !recheck (check the chests again), !status, !skip <block>, !pause, !resume, !stop (take down scaffolding and leave)'

/**
 * Finds a command in a chat line. `text` is the message as shown in chat,
 * e.g. "<Steve> !recheck oak_planks" or "Steve whispers to you: recheck".
 * Returns { cmd, arg } or null.
 */
function parseCommand (text, { whisper = false } = {}) {
  const t = String(text).trim()
  const re = whisper ? /(?:^|[\s:>\]])!?([a-z]+)(?:\s+(.+?))?\s*$/i : /(?:^|[\s:>\]])!([a-z]+)(?:\s+(.+?))?\s*$/i
  const m = re.exec(t)
  if (!m) return null
  const cmd = m[1].toLowerCase()
  if (!COMMANDS.includes(cmd)) return null
  let arg = (m[2] || '').trim().toLowerCase().replace(/^minecraft:/, '').replace(/\s+/g, '_')
  if (arg.length > 64) arg = arg.slice(0, 64)
  return { cmd, arg }
}

// Legacy formats: "<Name> message", "Name: message", "[Rank] Name » message"
const CHAT_LINE = /^(?:\[[^\]]{1,20}\]\s*)?<?([A-Za-z0-9_]{1,16})>?\s*(?:[:»>]\s*)?(.*)$/
const WHISPER_LINE = /^([A-Za-z0-9_]{1,16}) whispers(?: to you)?:?\s*(.*)$|^\[([A-Za-z0-9_]{1,16}) -> [^\]]+\]\s*(.*)$/

/**
 * Listens to the bot's chat and calls onCommand({ cmd, arg, from }) for the
 * owner's commands only. On 1.19+ the server tells us the sender's UUID, which
 * is compared with the owner's; otherwise the name in the line is used.
 */
function listenForCommands (bot, owner, onCommand, log = () => {}) {
  if (!owner) return () => {}
  const ownerLc = owner.toLowerCase()
  const seen = new Map() // dedupe the same line arriving through two events
  const deliver = (from, text, whisper) => {
    const c = parseCommand(text, { whisper })
    if (!c) return
    const sig = c.cmd + ' ' + c.arg
    const now = Date.now()
    if (seen.has(sig) && now - seen.get(sig) < 1500) return
    seen.set(sig, now)
    onCommand({ ...c, from })
  }
  const uuidOf = name => {
    const p = Object.values(bot.players || {}).find(pl => pl.username && pl.username.toLowerCase() === name)
    return p && p.uuid
  }
  const onMessage = (msg, position, sender) => {
    const text = typeof msg === 'string' ? msg : msg.toString()
    if (sender && /^[0-9a-f-]{32,36}$/i.test(sender) && !/^0{8}-?0{4}-?0{4}-?0{4}-?0{12}$/.test(sender)) {
      const ownerUuid = uuidOf(ownerLc)
      if (!ownerUuid || ownerUuid.replace(/-/g, '') !== sender.replace(/-/g, '')) return
      const whisper = /whispers|->/.test(text) && !/^<[^>]+>/.test(text)
      // keep only what the owner typed: drop "<Name> " or "Name whispers to you: "
      const body = text.replace(WHISPER_LINE, (all, a, b, c, d) => b || d || '').replace(/^(?:\[[^\]]{1,20}\]\s*)?<[^>]{1,40}>\s*/, '')
      deliver(owner, body, whisper)
      return
    }
    // no sender from the server: fall back to the name in the text
    const w = WHISPER_LINE.exec(text)
    if (w) {
      const name = (w[1] || w[3] || '').toLowerCase()
      if (name === ownerLc) deliver(owner, w[2] || w[4] || '', true)
      return
    }
    const m = CHAT_LINE.exec(text)
    if (m && m[1].toLowerCase() === ownerLc && m[1].toLowerCase() !== String(bot.username).toLowerCase()) deliver(owner, m[2], false)
  }
  bot.on('message', onMessage)
  log(`Chat commands are on for ${owner} (type !help in chat).`)
  return () => bot.removeListener('message', onMessage)
}

/**
 * Chat lines from the bot: at most one every `gap` ms, each cut to fit the
 * server's limit, duplicates within a minute dropped.
 */
class ChatOut {
  constructor (send, { gap = 3000, limit = 240, now = () => Date.now(), timer = setTimeout } = {}) {
    this.send = send; this.gap = gap; this.limit = limit; this.now = now; this.timer = timer
    this.queue = []; this.last = 0; this.recent = new Map(); this.busy = false
  }

  /** via: which bot says it (several bots share one queue and one speed limit). */
  say (text, via) {
    for (const line of splitLine(String(text), this.limit)) {
      const t = this.now()
      if (this.recent.has(line) && t - this.recent.get(line) < 60000) continue
      this.recent.set(line, t)
      this.queue.push({ line, via })
    }
    this.pump()
  }

  /** Resolves once every queued line has been sent (at most ~15 s). */
  async flush (io) {
    for (let i = 0; i < 300 && (this.busy || this.queue.length); i++) await (io ? io.sleep(50) : new Promise(resolve => setTimeout(resolve, 50)))
  }

  pump () {
    if (this.busy || !this.queue.length) return
    const wait = Math.max(0, this.last + this.gap - this.now())
    this.busy = true
    this.timer(() => {
      this.busy = false
      const item = this.queue.shift()
      if (item !== undefined) { this.last = this.now(); try { this.send(item.line, item.via) } catch {} }
      this.pump()
    }, wait)
  }
}

function splitLine (text, limit) {
  if (text.length <= limit) return [text]
  const out = []
  let rest = text
  while (rest.length > limit) {
    let cut = rest.lastIndexOf(', ', limit - 1)
    if (cut < limit / 2) cut = rest.lastIndexOf(' ', limit)
    if (cut < limit / 2) cut = limit
    out.push(rest.slice(0, cut + (rest[cut] === ',' ? 1 : 0)).trim())
    rest = rest.slice(cut + 1).trim()
  }
  if (rest) out.push(rest)
  return out.slice(0, 3)
}

// When to repeat "I'm waiting for ..." (minutes after the first message).
const REMINDERS = [2, 5, 10, 20, 30]
function nextReminder (n) { return (n < REMINDERS.length ? REMINDERS[n] : REMINDERS[REMINDERS.length - 1] + 30 * (n - REMINDERS.length + 1)) * 60000 }

module.exports = { parseCommand, listenForCommands, ChatOut, splitLine, nextReminder, HELP, COMMANDS }
