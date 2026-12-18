'use strict'
// Turns the web form's values into mcbuild command-line arguments.
// Used by the server (to run the CLI) and by the page (for the live command
// preview), so both always agree. Works in Node and in the browser.
;(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory()
  else root.McArgs = factory()
})(typeof self !== 'undefined' ? self : this, function () {
  const ACTIONS = ['build', 'undo', 'preview']
  const int = (min, max) => v => /^\d+$/.test(v) && Number(v) >= min && Number(v) <= max
  const intSigned = v => /^-?\d+$/.test(v)

  // "100 64 200; 104 64 200" or "100,64,200 104,64,200" -> [[100,64,200],[104,64,200]] (null if not that)
  function parseChestList (v) {
    const nums = String(v).trim().split(/[\s,;]+/).filter(Boolean)
    if (!nums.length || nums.length % 3 || nums.length > 3 * 64 || !nums.every(n => /^-?\d+$/.test(n))) return null
    const out = []
    for (let i = 0; i < nums.length; i += 3) out.push([Number(nums[i]), Number(nums[i + 1]), Number(nums[i + 2])])
    return out
  }

  // Multi-bot flags live here so they are easy to change if the CLI renames them.
  // One bot: --username Name. Several: --bots N --bot-names A,B,C (the page always lists every name).
  const BOT_FLAGS = { single: '--username', count: '--bots', names: '--bot-names' }
  const MAX_BOTS = 8
  const NAME_OK = v => /^\w{1,16}$/.test(v)
  // "A, B,C" or ['A','B'] -> ['A','B','C']
  const botNameList = v => (Array.isArray(v) ? v : String(v || '').split(/[\s,;]+/)).map(s => String(s).trim()).filter(Boolean)
  const botCount = v => (/^\d+$/.test(String(v || '').trim()) ? Math.min(MAX_BOTS, Math.max(1, Number(v))) : 1)

  // key -> { flag, check(value) -> bool, hint }
  const VALUE_FLAGS = {
    origin: { flag: '--origin', check: v => /^-?\d+,-?\d+,-?\d+$/.test(v) || /^@\w{1,16}$/.test(v), hint: 'x,y,z (e.g. 100,64,200) or @PlayerName' },
    host: { flag: '--host', check: v => /^[A-Za-z0-9._:\-[\]]{1,253}$/.test(v), hint: 'a host name or IP address' },
    port: { flag: '--port', check: int(1, 65535), hint: 'a number from 1 to 65535' },
    username: { flag: '--username', check: v => /^\w{1,16}$/.test(v), hint: '1-16 letters, digits or _' },
    auth: { flag: '--auth', check: v => ['offline', 'microsoft'].includes(v), hint: 'offline or microsoft' },
    version: { flag: '--version', check: v => /^[\w.\-]{1,32}$/.test(v), hint: 'e.g. 1.21.11' },
    mode: { flag: '--mode', check: v => ['command', 'place', 'survival'].includes(v), hint: 'command, place or survival' },
    move: { flag: '--move', check: v => ['auto', 'fly', 'tp'].includes(v), hint: 'auto, fly or tp' },
    cutBelow: { flag: '--cut-below', check: intSigned, hint: 'a whole layer number' },
    cutAbove: { flag: '--cut-above', check: intSigned, hint: 'a whole layer number' },
    layers: { flag: '--layers', check: v => /^\s*(\d+|\d*\s*-\s*\d*)\s*$/.test(v) && /\d/.test(v), hint: 'like 26-80, 26-, -80 or 40' },
    delay: { flag: '--delay', check: int(0, 600000), hint: 'milliseconds, 0 or more' },
    syncEvery: { flag: '--sync-every', check: v => int(1, 1e6)(v), hint: 'a number, 1 or more' },
    maxBps: { flag: '--max-bps', check: v => int(1, 1e9)(v), hint: 'blocks per second, 1 or more' },
    owner: { flag: '--owner', check: v => /^\w{1,16}$/.test(v), hint: 'your Minecraft name (1-16 letters, digits or _)' },
    chests: { flag: '--chests', check: v => parseChestList(v) !== null, hint: 'chest positions like 100 64 200; 104 64 200', format: v => parseChestList(v).map(p => p.join(',')).join(' ') },
    chestArea: { flag: '--chest-area', check: v => { const p = parseChestList(v); return p !== null && p.length === 2 }, hint: 'two opposite corners like 90 60 190; 110 70 210', format: v => parseChestList(v).map(p => p.join(',')).join(':') },
    scaffoldBlock: { flag: '--scaffold-block', check: v => /^(minecraft:)?[a-z0-9_]{1,64}$/.test(v), hint: 'a block name like dirt' },
    maxRate: { flag: '--max-rate', check: int(1, 10000), hint: 'blocks per second, 1 or more' },
    waitTimeout: { flag: '--wait-timeout', check: int(0, 1e6), hint: 'minutes, 0 means wait forever' }
  }
  const BOOL_FLAGS = {
    dryRun: '--dry-run',
    clearArea: '--clear-area',
    withAir: '--with-air',
    skipUnknown: '--skip-unknown',
    fresh: '--fresh',
    noForceload: '--no-forceload',
    verbose: '--verbose',
    yes: '--yes',
    keepAtNight: '--keep-building-at-night'
  }
  // Flags that only mean something for certain actions are still passed through
  // (the CLI ignores them), but connection flags are pointless for preview.
  const CONNECTION = new Set(['host', 'port', 'username', 'auth', 'move', 'owner', 'chests', 'chestArea', 'waitTimeout', 'maxRate', 'bots', 'botNames'])
  // Only place and survival mode use several bots (command mode is limited by the server, not the bot).
  const CREW_MODES = ['place', 'survival']

  /** Returns { key: message } for every invalid field. Empty values are fine (= not set). */
  function validate (opts) {
    const errors = {}
    if (!ACTIONS.includes(opts.action)) errors.action = 'action must be build, undo or preview'
    for (const [key, spec] of Object.entries(VALUE_FLAGS)) {
      const v = opts[key]
      if (v === undefined || v === null || String(v).trim() === '') continue
      if (!spec.check(String(v).trim())) errors[key] = `${spec.flag} needs ${spec.hint}`
    }
    const n = botCount(opts.bots)
    if (opts.bots !== undefined && String(opts.bots).trim() !== '' && !(/^\d+$/.test(String(opts.bots).trim()) && Number(opts.bots) >= 1 && Number(opts.bots) <= MAX_BOTS)) errors.bots = `use a number of bots from 1 to ${MAX_BOTS}`
    const names = botNameList(opts.botNames)
    if (names.length) {
      if (!names.every(NAME_OK)) errors.botNames = 'each bot name needs 1-16 letters, digits or _'
      else if (new Set(names.map(x => x.toLowerCase())).size !== names.length) errors.botNames = 'every bot needs its own name'
      else if (n > 1 && names.length !== n) errors.botNames = `give ${n} names, one per bot`
    }
    if (opts.clearArea && (opts.mode === 'place' || opts.mode === 'survival')) errors.clearArea = '--clear-area only works with --mode command'
    return errors
  }

  /** Argument list (no program name) for `node src/cli.js`. file = path of the build file. */
  function buildArgs (opts, file, caps) {
    const args = [opts.action, file]
    const multi = botCount(opts.bots) > 1 && CREW_MODES.includes(opts.mode) && opts.action !== 'undo' && (!caps || caps.multiBot)
    const dry = opts.action === 'preview' ? false : Boolean(opts.dryRun)
    for (const [key, spec] of Object.entries(VALUE_FLAGS)) {
      const v = opts[key]
      if (v === undefined || v === null || String(v).trim() === '') continue
      if (opts.action === 'preview' && CONNECTION.has(key)) continue
      if (key === 'port' && dry) continue
      if (key === 'username' && multi) continue
      if (key === 'maxRate' && caps && !caps.maxRate) continue
      if (key === 'maxRate' && !CREW_MODES.includes(opts.mode)) continue
      const val = spec.format ? spec.format(String(v).trim()) : String(v).trim()
      // "--layers -80" confuses the argument parser, "--layers=-80" does not
      if (val.startsWith('-')) args.push(`${spec.flag}=${val}`)
      else args.push(spec.flag, val)
    }
    if (multi && opts.action !== 'preview') {
      args.push(BOT_FLAGS.count, String(botCount(opts.bots)))
      const names = botNameList(opts.botNames)
      if (names.length) args.push(BOT_FLAGS.names, names.join(','))
    }
    for (const [key, flag] of Object.entries(BOOL_FLAGS)) {
      if (!opts[key]) continue
      if (key === 'dryRun') { if (dry) args.push(flag); continue }
      if (opts.action === 'preview' && ['clearArea', 'fresh', 'yes', 'noForceload', 'verbose', 'keepAtNight'].includes(key)) continue
      args.push(flag)
    }
    return args
  }

  const quote = s => (/^[\w@%+=:,./\-]+$/.test(s) ? s : "'" + s.replace(/'/g, "'\\''") + "'")
  function toCommandLine (args) { return ['node', 'src/cli.js', ...args].map(quote).join(' ') }

  return { ACTIONS, CREW_MODES, BOT_FLAGS, MAX_BOTS, botNameList, botCount, VALUE_FLAGS, BOOL_FLAGS, validate, buildArgs, toCommandLine, quote, parseChestList }
})
