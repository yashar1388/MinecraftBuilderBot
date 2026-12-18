#!/usr/bin/env node
'use strict'
// A small local web page for the mcbuild CLI. Start it with `npm run ui`.
// It only listens on 127.0.0.1 and runs the normal CLI as a child process.
const http = require('http')
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { spawn } = require('child_process')
const McArgs = require('./ui/args')
const { parseBuild, loadBuildFile } = require('./buildfile')
const { loadSchematic, isSchematic } = require('./schematic')

const ROOT = path.resolve(__dirname, '..')
const CLI = path.join(__dirname, 'cli.js')
const UPLOAD_DIR = path.join(ROOT, '.ui-uploads')
const MAX_UPLOAD = 1024 * 1024 * 1024 // 1 GiB
const EXTS = ['.schem', '.litematic', '.schematic', '.json']
const MAX_LOG = 2 * 1024 * 1024

function createServer ({ port = 8080, cliPath = CLI, uploadDir = UPLOAD_DIR, cwd = ROOT } = {}) {
  let hostPort = port
  const run = { child: null, buffer: '', clients: new Set(), started: 0, command: '', status: 'idle', stopTimer: null }

  const send = (res, code, body, type = 'application/json') => {
    res.writeHead(code, { 'Content-Type': type + (type.startsWith('text') || type.includes('json') ? '; charset=utf-8' : ''), 'Cache-Control': type.startsWith('font/') ? 'max-age=86400' : 'no-store' })
    res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body))
  }
  const fail = (res, code, msg) => send(res, code, { error: msg })

  function readJson (req, limit = 1e6) {
    return new Promise((resolve, reject) => {
      let data = ''
      req.on('data', c => { data += c; if (data.length > limit) { reject(new Error('Request too big')); req.destroy() } })
      req.on('end', () => { try { resolve(JSON.parse(data || '{}')) } catch { reject(new Error('Bad JSON')) } })
      req.on('error', reject)
    })
  }

  // Where an uploaded file lives. Same content + same name = same path, so the
  // CLI's saved progress still matches if you upload the file again.
  function fileFor (id) {
    if (!/^[a-f0-9]{16}$/.test(String(id))) return null
    const dir = path.join(uploadDir, id)
    try {
      const name = fs.readdirSync(dir).find(n => EXTS.includes(path.extname(n).toLowerCase()) && !n.endsWith('.progress.json'))
      return name ? path.join(dir, name) : null
    } catch { return null }
  }

  function upload (req, res, url) {
    const raw = url.searchParams.get('name') || ''
    const name = path.basename(raw).replace(/[^\w.\- ()]/g, '_')
    const ext = path.extname(name).toLowerCase()
    if (!name || !EXTS.includes(ext)) return fail(res, 400, `Unsupported file type. Use ${EXTS.join(', ')}`)
    fs.mkdirSync(uploadDir, { recursive: true })
    const tmp = path.join(uploadDir, `.tmp-${crypto.randomBytes(6).toString('hex')}`)
    const out = fs.createWriteStream(tmp)
    const hash = crypto.createHash('sha256').update(name + '\0')
    let size = 0; let aborted = false
    const abort = (code, msg) => { if (aborted) return; aborted = true; out.destroy(); fs.rm(tmp, { force: true }, () => {}); fail(res, code, msg); req.destroy() }
    req.on('data', c => { size += c.length; if (size > MAX_UPLOAD) return abort(413, 'File too big (limit 1 GB)'); hash.update(c) })
    req.pipe(out)
    req.on('error', () => abort(400, 'Upload failed'))
    out.on('error', () => abort(500, 'Could not save the file'))
    out.on('finish', () => {
      if (aborted) return
      if (!size) { fs.rm(tmp, { force: true }, () => {}); return fail(res, 400, 'The file is empty') }
      const id = hash.digest('hex').slice(0, 16)
      const dir = path.join(uploadDir, id)
      fs.mkdirSync(dir, { recursive: true })
      fs.renameSync(tmp, path.join(dir, name))
      send(res, 200, { id, name, size, path: path.relative(cwd, path.join(dir, name)) })
    })
  }

  // ---- the editor (src/ui/editor.html) ----
  // A design from the editor is stored like an upload, so the build page, the
  // dry run and the CLI's saved progress all treat it like any other file.
  async function saveDesign (body) {
    const doc = body && body.build
    if (!doc || !Array.isArray(doc.blocks)) throw new Error('No build in the request')
    if (!doc.blocks.length) throw new Error('The build is empty')
    parseBuild(doc) // throws a readable message if anything is off
    const base = String(body.name || doc.name || 'build').replace(/[^\w\- ()]+/g, '').trim().slice(0, 60) || 'build'
    const name = `${base}.json`
    const text = JSON.stringify({ ...doc, name: doc.name || base })
    const id = crypto.createHash('sha256').update(name + '\0').update(text).digest('hex').slice(0, 16)
    const dir = path.join(uploadDir, id)
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, name)
    if (!fs.existsSync(file)) fs.writeFileSync(file, text)
    return { id, name, size: Buffer.byteLength(text), path: path.relative(cwd, file) }
  }

  function fileInfo (id) {
    const file = fileFor(id)
    if (!file) throw new Error('That file is gone. Upload it again.')
    return { id, name: path.basename(file), size: fs.statSync(file).size }
  }

  // Blocks of an uploaded file for the editor: { name, palette:[...], cells:[x,y,z,paletteIndex, ...] }.
  const MAX_EDITOR_BLOCKS = 4000000
  async function blueprintFor (id) {
    const file = fileFor(id)
    if (!file) throw new Error('Upload a file first')
    let blocks; let name
    if (isSchematic(file)) { const s = await loadSchematic(file); blocks = s.blocks; name = s.name } else { const b = loadBuildFile(file); blocks = b.blocks; name = b.name }
    if (blocks.size > MAX_EDITOR_BLOCKS) throw new Error(`It has ${blocks.size.toLocaleString('en')} blocks; the editor opens up to ${MAX_EDITOR_BLOCKS.toLocaleString('en')}. Build it straight from the build page instead.`)
    const palette = []; const index = new Map(); const cells = new Array(blocks.size * 4); let i = 0
    for (const [k, b] of blocks) {
      if (b === 'air') continue
      let p = index.get(b); if (p === undefined) { p = palette.length; palette.push(b); index.set(b, p) }
      const a = k.indexOf(','); const c = k.lastIndexOf(',')
      cells[i++] = Number(k.slice(0, a)); cells[i++] = Number(k.slice(a + 1, c)); cells[i++] = Number(k.slice(c + 1)); cells[i++] = p
    }
    cells.length = i
    return { name, palette, cells }
  }

  // ---- analyse (dry run through the real CLI) ----
  const NOTE = /^(Heads-up|Warning|Skipping|WARNING|  To build|  The build itself|  \d+ old block|\(origin|Keeping layers|\(--clear-area)/
  function parseDryRun (text) {
    const r = { format: null, fileSize: null, blocks: null, size: null, bounds: null, commands: null, regions: null, clearCommands: 0, clearSpaces: 0, placements: null, undoPositions: null, notes: [], survival: null }
    for (const line of text.split(/\r?\n/)) {
      let m
      if ((m = /^Read ([^:]+): ([\d x]+) \(x\*y\*z\), (\d+) blocks/.exec(line))) { r.format = m[1]; r.fileSize = m[2].split(' x ').map(Number) }
      else if ((m = /^Blocks: (\d+) +from (-?\d+) (-?\d+) (-?\d+) to (-?\d+) (-?\d+) (-?\d+) +\(size (\d+) x (\d+) x (\d+)/.exec(line))) {
        r.blocks = Number(m[1]); r.bounds = { from: m.slice(2, 5).map(Number), to: m.slice(5, 8).map(Number) }; r.size = m.slice(8, 11).map(Number)
      } else if ((m = /^Command mode: (\d+) commands for (\d+) blocks, in (\d+) region/.exec(line))) { r.commands = Number(m[1]); r.regions = Number(m[3]) }
      else if ((m = /^Includes (\d+) clearing commands \((\d+) spaces/.exec(line))) { r.clearCommands = Number(m[1]); r.clearSpaces = Number(m[2]) }
      else if ((m = /^Undo: (\d+) commands clearing (\d+) positions/.exec(line))) { r.commands = Number(m[1]); r.undoPositions = Number(m[2]) }
      else if ((m = /^Place mode: (\d+) placements/.exec(line))) r.placements = Number(m[1])
      else if ((m = /^Survival mode: (\d+) placements/.exec(line))) { r.placements = Number(m[1]); r.survival = { materials: [], scaffoldPeak: 0, scaffoldTotal: 0, scaffoldBring: 0, pillars: 0, trips: 1, cantDo: null, impossible: null } }
      else if (r.survival && (m = /^Materials: (.*)$/.exec(line))) r.survival.materials = m[1] === 'nothing' ? [] : m[1].split(', ').map(t => { const q = /^(\d+) (.+)$/.exec(t); return q ? { count: Number(q[1]), name: q[2] } : { count: null, name: t } })
      else if (r.survival && (m = /^Scaffolding: needs up to (\d+) (.+?) at once \((\d+) placed .*?(\d+) pillar.*Bring (\d+)/.exec(line))) Object.assign(r.survival, { scaffoldPeak: Number(m[1]), scaffoldName: m[2], scaffoldTotal: Number(m[3]), pillars: Number(m[4]), scaffoldBring: Number(m[5]) })
      else if (r.survival && (m = /^Chest trips: about (\d+)/.exec(line))) r.survival.trips = Number(m[1])
      else if (r.survival && (m = /^Can't do these yet, they'll be skipped: (.*)$/.exec(line))) r.survival.cantDo = m[1]
      else if (r.survival && (m = /^Heads-up: (\d+) block\(s\) look impossible to place: (.*)\.$/.exec(line))) r.survival.impossible = m[0]
      else if (NOTE.test(line)) r.notes.push(line.trim())
    }
    return r
  }

  // Very rough: the real speed depends on the server.
  function estimate (r, o) {
    const delay = Number(o.delay) || 0; const bps = Number(o.maxBps) || 20000
    let seconds = null
    if (r.survival) seconds = r.placements * ((delay + 700) / 1000) + r.survival.scaffoldTotal * 1.5 + r.survival.trips * 25
    else if (r.placements != null) seconds = r.placements * ((delay + 120) / 1000)
    else if (r.commands != null) {
      const blocks = (r.undoPositions ?? r.blocks ?? 0) + r.clearSpaces
      seconds = Math.max(r.commands * (delay + 4) / 1000, blocks / bps) + (r.regions || 1) * 2
    }
    return seconds
  }

  function runCli (args, { timeout = 180000 } = {}) {
    return new Promise(resolve => {
      const child = spawn(process.execPath, [cliPath, ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
      let out = ''
      const add = d => { if (out.length < 5e6) out += d }
      child.stdout.on('data', add); child.stderr.on('data', add)
      const t = setTimeout(() => child.kill('SIGKILL'), timeout)
      child.on('close', code => { clearTimeout(t); resolve({ code, out }) })
      child.on('error', e => { clearTimeout(t); resolve({ code: 1, out: String(e.message) }) })
    })
  }

  // What this copy of the CLI can do, read from its own --help (so the page never passes a flag it would reject).
  let capsPromise = null
  function capabilities () {
    if (!capsPromise) capsPromise = runCli(['--help'], { timeout: 20000 }).then(({ out }) => ({ multiBot: /--bots\b/.test(out) && /--bot-names\b/.test(out), maxRate: /--max-rate\b/.test(out), maxBots: McArgs.MAX_BOTS }))
    return capsPromise
  }

  async function analyze (opts) {
    const file = fileFor(opts.fileId)
    if (!file) throw new Error('Upload a file first')
    const errors = McArgs.validate({ ...opts, action: 'build' })
    if (Object.keys(errors).length) throw new Error(Object.values(errors)[0])
    // Always a dry run of "build" (or "undo"): nothing connects, and the numbers are the CLI's own.
    const action = opts.action === 'undo' ? 'undo' : 'build'
    const caps = await capabilities()
    const args = McArgs.buildArgs({ ...opts, action, dryRun: true, yes: false, fresh: false, port: '' }, file, caps)
    const { code, out } = await runCli(args)
    const r = parseDryRun(out)
    if (code !== 0 || r.blocks == null) {
      const msg = out.split(/\r?\n/).filter(l => /^Error:/.test(l)).pop() || out.trim().split(/\r?\n/).pop() || 'Could not read the file'
      throw new Error(msg.replace(/^Error: /, ''))
    }
    r.seconds = estimate(r, opts)
    // More bots share the work, but only in place and survival mode (command mode is limited by the server).
    const bots = caps.multiBot && McArgs.CREW_MODES.includes(opts.mode) ? McArgs.botCount(opts.bots) : 1
    if (r.seconds != null && bots > 1) r.seconds = r.seconds / (1 + (bots - 1) * 0.85)
    // all bots together place at most --max-rate blocks a second
    if (r.seconds != null && r.placements != null && !r.survival && caps.maxRate) r.seconds = Math.max(r.seconds, r.placements / (Number(opts.maxRate) || 20))
    return r
  }

  // ---- survival material list (its own child process, cached) ----
  // `mcbuild materials` counts a schematic without loading it, so this works for
  // huge files too. The page polls: the first call starts the count, later
  // calls with the same settings return its progress and then the result.
  const mats = new Map() // key -> { status, progress, label, result, error, child, at }
  const MATS_KEEP = 30
  function materialsArgs (opts, file) {
    const args = ['materials', file, '--json']
    const val = (flag, v) => { if (v === undefined || v === null || String(v).trim() === '') return; const t = String(v).trim(); if (t.startsWith('-')) args.push(`${flag}=${t}`); else args.push(flag, t) }
    val('--cut-below', opts.cutBelow); val('--cut-above', opts.cutAbove); val('--layers', opts.layers)
    val('--scaffold-block', opts.scaffoldBlock); val('--version', opts.version)
    const bots = McArgs.botCount(opts.bots)
    if (bots > 1) args.push('--bots', String(bots))
    if (opts.withAir) args.push('--with-air')
    return args
  }
  function materials (opts) {
    const file = fileFor(opts.fileId)
    if (!file) throw new Error('Upload a file first')
    const errors = McArgs.validate({ ...opts, action: 'build' })
    for (const k of ['cutBelow', 'cutAbove', 'layers', 'scaffoldBlock', 'version', 'bots']) if (errors[k]) throw new Error(errors[k])
    const args = materialsArgs(opts, file)
    const key = args.join('\0')
    let job = mats.get(key)
    if (job) { job.at = Date.now(); return view(job) }
    // a new count for the same file replaces one still running with other settings
    for (const j of mats.values()) if (j.child && j.fileId === opts.fileId) { try { j.child.kill('SIGKILL') } catch {} }
    job = { status: 'running', progress: 0, label: 'Starting', result: null, error: null, child: null, at: Date.now(), fileId: opts.fileId }
    mats.set(key, job)
    if (mats.size > MATS_KEEP) {
      const old = [...mats].filter(([, j]) => !j.child).sort((a, b) => a[1].at - b[1].at)[0]
      if (old) mats.delete(old[0])
    }
    const child = spawn(process.execPath, [cliPath, ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
    job.child = child
    let out = ''; let err = ''
    child.stdout.on('data', d => { if (out.length < 2e7) out += d })
    child.stderr.on('data', d => {
      err += d
      const lines = err.split('\n'); err = lines.pop()
      for (const line of lines) {
        const m = /^PROGRESS ([\d.]+) ?(.*)$/.exec(line)
        if (m) { job.progress = Number(m[1]); job.label = m[2] } else if (line.trim()) job.lastErr = line
      }
    })
    const timer = setTimeout(() => { job.timedOut = true; child.kill('SIGKILL') }, 15 * 60 * 1000)
    child.on('close', code => {
      clearTimeout(timer)
      job.child = null
      const last = out.trim().split('\n').pop()
      if (code === 0) {
        try { job.result = JSON.parse(last); job.status = 'done'; job.progress = 1; return } catch {}
      }
      job.status = 'error'
      const msg = (job.lastErr || err || '').trim().replace(/^Error: /, '')
      job.error = job.timedOut ? 'Counting took too long (over 15 minutes)' : (code === null ? 'Stopped (the settings changed)' : (msg || 'Could not count the blocks'))
      if (code === null && !job.timedOut) mats.delete(key) // killed for newer settings: don't cache
    })
    child.on('error', e => { job.status = 'error'; job.error = e.message; job.child = null })
    return view(job)
  }
  const view = j => ({ status: j.status, progress: j.progress, label: j.label, result: j.result, error: j.error })

  // ---- running ----
  function emit (event) {
    const line = `data: ${JSON.stringify(event)}\n\n`
    for (const c of run.clients) c.write(line)
  }
  function addOutput (text) {
    run.buffer += text
    if (run.buffer.length > MAX_LOG) run.buffer = run.buffer.slice(-MAX_LOG / 2)
    emit({ type: 'out', text })
  }

  async function startRun (opts) {
    if (run.child) throw new Error('A run is already in progress. Stop it first.')
    const file = fileFor(opts.fileId)
    if (!file) throw new Error('Upload a file first')
    const errors = McArgs.validate(opts)
    if (Object.keys(errors).length) throw new Error(Object.values(errors)[0])
    const dry = opts.action === 'preview' || opts.dryRun
    const destructive = !dry && (opts.action === 'undo' || opts.clearArea)
    // The page asks "are you sure?" itself, so the CLI's terminal countdown isn't needed.
    const args = McArgs.buildArgs({ ...opts, yes: destructive ? true : opts.yes }, file, await capabilities())
    if (run.child) throw new Error('A run is already in progress. Stop it first.')
    run.survival = opts.mode === 'survival'
    run.command = McArgs.toCommandLine(args.map(a => a === file ? path.relative(cwd, file) : a))
    run.buffer = `$ ${run.command}\n`
    run.started = Date.now(); run.status = 'running'
    emit({ type: 'reset', command: run.command })
    const child = spawn(process.execPath, [cliPath, ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
    run.child = child
    child.stdout.on('data', d => addOutput(d.toString('utf8')))
    child.stderr.on('data', d => addOutput(d.toString('utf8')))
    child.on('error', e => addOutput(`Could not start: ${e.message}\n`))
    child.on('close', (code, signal) => {
      clearTimeout(run.stopTimer)
      run.child = null
      run.status = code === 0 ? 'done' : (run.stopRequested ? 'stopped' : 'failed')
      run.stopRequested = false
      emit({ type: 'exit', code, signal, status: run.status, seconds: Math.round((Date.now() - run.started) / 1000) })
    })
    emit({ type: 'status', status: 'running' })
    return run.command
  }

  function stopRun () {
    const child = run.child
    if (!child) return false
    run.stopRequested = true
    // SIGINT lets the CLI save its progress, so the same command resumes later.
    child.kill('SIGINT')
    // survival mode takes its scaffolding down before it leaves, which takes a while
    run.stopTimer = setTimeout(() => { try { child.kill('SIGKILL') } catch {} }, run.survival ? 180000 : 8000)
    return true
  }

  function events (req, res) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' })
    res.write(`data: ${JSON.stringify({ type: 'snapshot', text: run.buffer, status: run.status, command: run.command })}\n\n`)
    run.clients.add(res)
    const ping = setInterval(() => res.write(': ping\n\n'), 15000)
    req.on('close', () => { clearInterval(ping); run.clients.delete(res) })
  }

  function defaults () {
    try { return JSON.parse(fs.readFileSync(path.join(cwd, 'mcbuild.config.json'), 'utf8')) } catch { return {} }
  }

  // ---- http ----
  const staticFiles = { '/': ['ui/index.html', 'text/html'], '/args.js': ['ui/args.js', 'text/javascript'] }
  staticFiles['/fonts/notosans.woff2'] = ['ui/fonts/notosans.woff2', 'font/woff2']
  for (const f of ['monocraft', 'monocraft-bold']) staticFiles[`/fonts/${f}.ttf`] = [`ui/fonts/${f}.ttf`, 'font/ttf']
  staticFiles['/editor'] = ['ui/editor.html', 'text/html']
  for (const f of ['editor.js', 'editor-core.js', 'catalog.js', 'blocks.js']) staticFiles[`/${f}`] = [`ui/${f}`, 'text/javascript']

  const localAtlas = path.join(__dirname, 'ui/local-blocks.png')
  const server = http.createServer(async (req, res) => {
    try {
      // Only answer requests that are really for this local page (blocks DNS-rebinding
      // and other websites poking at the API).
      const hostHeader = (req.headers.host || '').toLowerCase()
      const okHost = [`localhost:${hostPort}`, `127.0.0.1:${hostPort}`, `[::1]:${hostPort}`]
      if (!okHost.includes(hostHeader)) return fail(res, 403, 'Forbidden host')
      const url = new URL(req.url, `http://${hostHeader}`)
      if (req.method === 'POST') {
        const origin = req.headers.origin
        if (!origin || !okHost.some(h => origin === `http://${h}`)) return fail(res, 403, 'Forbidden origin')
      }
      if (req.method === 'GET' && url.pathname === '/local-blocks.png') {
        return send(res, 200, fs.existsSync(localAtlas) ? fs.readFileSync(localAtlas) : Buffer.alloc(0), 'image/png')
      }
      if (req.method === 'GET' && staticFiles[url.pathname]) {
        const [f, type] = staticFiles[url.pathname]
        return send(res, 200, fs.readFileSync(path.join(__dirname, f)), type)
      }
      if (req.method === 'GET' && url.pathname === '/api/capabilities') return send(res, 200, await capabilities())
      if (req.method === 'GET' && url.pathname === '/api/defaults') return send(res, 200, defaults())
      if (req.method === 'GET' && url.pathname === '/api/events') return events(req, res)
      if (req.method === 'GET' && url.pathname === '/api/state') return send(res, 200, { status: run.status, command: run.command })
      if (req.method === 'POST' && url.pathname === '/api/upload') return upload(req, res, url)
      if (req.method === 'POST' && url.pathname === '/api/design') {
        try { return send(res, 200, await saveDesign(await readJson(req, 200 * 1024 * 1024))) } catch (e) { return fail(res, 400, e.message) }
      }
      if (req.method === 'GET' && url.pathname === '/api/file') {
        try { return send(res, 200, fileInfo(url.searchParams.get('id'))) } catch (e) { return fail(res, 404, e.message) }
      }
      if (req.method === 'GET' && url.pathname === '/api/blueprint') {
        try { return send(res, 200, await blueprintFor(url.searchParams.get('id'))) } catch (e) { return fail(res, 400, e.message.replace(/^Could not read build file [^:]+: /, '')) }
      }
      if (req.method === 'POST' && url.pathname === '/api/analyze') {
        try { return send(res, 200, await analyze(await readJson(req))) } catch (e) { return fail(res, 400, e.message) }
      }
      if (req.method === 'POST' && url.pathname === '/api/materials') {
        try { return send(res, 200, materials(await readJson(req))) } catch (e) { return fail(res, 400, e.message) }
      }
      if (req.method === 'POST' && url.pathname === '/api/run') {
        try { return send(res, 200, { command: await startRun(await readJson(req)) }) } catch (e) { return fail(res, 400, e.message) }
      }
      if (req.method === 'POST' && url.pathname === '/api/stop') return send(res, 200, { stopped: stopRun() })
      fail(res, 404, 'Not found')
    } catch (e) {
      if (!res.headersSent) fail(res, 500, e.message)
    }
  })

  return {
    server,
    listen (p = port) {
      return new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(p, '127.0.0.1', () => { hostPort = server.address().port; resolve(hostPort) })
      })
    },
    stop () { stopRun(); for (const j of mats.values()) if (j.child) { try { j.child.kill('SIGKILL') } catch {} } for (const c of run.clients) c.end(); return new Promise(r => server.close(r)) },
    parseDryRun
  }
}

module.exports = { createServer }

if (require.main === module) {
  const { parseArgs } = require('util')
  const { values } = parseArgs({ options: { port: { type: 'string' }, help: { type: 'boolean', short: 'h' } } })
  if (values.help) { console.log('Usage: node src/ui.js [--port 8080]\nStarts the mcbuild web page on http://localhost:PORT (this computer only).'); process.exit(0) }
  const wanted = Number(values.port ?? process.env.PORT ?? 8080)
  const app = createServer({ port: wanted })
  const tryListen = (p, left) => app.listen(p).then(actual => {
    console.log(`mcbuild web page running at http://localhost:${actual}  (only reachable from this computer)\nPress Ctrl+C to quit.`)
  }).catch(err => {
    if (err.code === 'EADDRINUSE' && left > 0 && values.port === undefined) return tryListen(p + 1, left - 1)
    console.error(err.code === 'EADDRINUSE' ? `Port ${p} is already in use. Try: node src/ui.js --port ${p + 1}` : err.message)
    process.exit(1)
  })
  tryListen(wanted, 10)
  const quit = () => { app.stop().then(() => process.exit(0)); setTimeout(() => process.exit(0), 3000) }
  process.on('SIGINT', quit); process.on('SIGTERM', quit)
}
