'use strict'
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')
const McArgs = require('../src/ui/args')
const { createServer } = require('../src/ui')

test('args: only set fields become flags', () => {
  const a = McArgs.buildArgs({ action: 'build', origin: '100,64,200', mode: 'place', delay: '5', withAir: true, dryRun: true }, 'house.json')
  assert.deepStrictEqual(a, ['build', 'house.json', '--origin', '100,64,200', '--mode', 'place', '--delay', '5', '--dry-run', '--with-air'])
  assert.deepStrictEqual(McArgs.buildArgs({ action: 'preview', host: 'x', dryRun: true }, 'a.json'), ['preview', 'a.json'])
})

test('args: values starting with - use the = form, and commands are quoted', () => {
  const a = McArgs.buildArgs({ action: 'build', layers: '-80', origin: '-10,64,5' }, 'my file.schem')
  assert.ok(a.includes('--layers=-80') && a.includes('--origin=-10,64,5'))
  assert.strictEqual(McArgs.toCommandLine(a), "node src/cli.js build 'my file.schem' --origin=-10,64,5 --layers=-80")
})

test('args: validation', () => {
  assert.deepStrictEqual(McArgs.validate({ action: 'build', origin: '1,2,3', port: '25565', layers: '26-80' }), {})
  const e = McArgs.validate({ action: 'build', origin: 'abc', port: '99999', host: 'a b;rm', layers: 'x', mode: 'place', clearArea: true })
  for (const k of ['origin', 'port', 'host', 'layers', 'clearArea']) assert.ok(e[k], k)
  assert.ok(McArgs.validate({ action: 'rm' }).action)
})

test('args: several bots become --bots and --bot-names, one bot stays --username', () => {
  const many = McArgs.buildArgs({ action: 'build', bots: '3', botNames: 'Ann,Bob,Cy', username: 'Ignored', mode: 'survival', chestArea: '90 60 190; 110 70 210' }, 'a.json')
  assert.deepStrictEqual(many, ['build', 'a.json', '--mode', 'survival', '--chest-area', '90,60,190:110,70,210', '--bots', '3', '--bot-names', 'Ann,Bob,Cy'])
  assert.deepStrictEqual(McArgs.buildArgs({ action: 'build', bots: '1', username: 'Ann' }, 'a.json'), ['build', 'a.json', '--username', 'Ann'])
  // a CLI without multi-bot support never gets the flags
  assert.deepStrictEqual(McArgs.buildArgs({ action: 'build', bots: '2', botNames: 'A,B' }, 'a.json', { multiBot: false }), ['build', 'a.json'])
  assert.deepStrictEqual(McArgs.buildArgs({ action: 'preview', bots: '2', botNames: 'A,B' }, 'a.json'), ['preview', 'a.json'])
  // command mode and undo only ever use one bot, so no crew flags
  assert.deepStrictEqual(McArgs.buildArgs({ action: 'build', bots: '2', botNames: 'A,B', username: 'A' }, 'a.json'), ['build', 'a.json', '--username', 'A'])
  assert.deepStrictEqual(McArgs.buildArgs({ action: 'undo', mode: 'place', bots: '2', botNames: 'A,B', username: 'A' }, 'a.json'), ['undo', 'a.json', '--username', 'A', '--mode', 'place'])
  // the shared speed limit: place and survival only, and only if the CLI knows it
  assert.deepStrictEqual(McArgs.buildArgs({ action: 'build', mode: 'place', maxRate: '30' }, 'a.json'), ['build', 'a.json', '--mode', 'place', '--max-rate', '30'])
  assert.deepStrictEqual(McArgs.buildArgs({ action: 'build', mode: 'place', maxRate: '30' }, 'a.json', { multiBot: true, maxRate: false }), ['build', 'a.json', '--mode', 'place'])
  assert.deepStrictEqual(McArgs.buildArgs({ action: 'build', maxRate: '30' }, 'a.json'), ['build', 'a.json'])
})

test('args: bot validation', () => {
  assert.deepStrictEqual(McArgs.validate({ action: 'build', bots: '3', botNames: 'A,B,C' }), {})
  assert.ok(McArgs.validate({ action: 'build', bots: '3', botNames: 'A,B' }).botNames, 'wrong number of names')
  assert.ok(McArgs.validate({ action: 'build', bots: '2', botNames: 'A,a' }).botNames, 'duplicate names')
  assert.ok(McArgs.validate({ action: 'build', bots: '2', botNames: 'A,B C!' }).botNames, 'bad characters')
  assert.ok(McArgs.validate({ action: 'build', bots: '99' }).bots)
  assert.ok(McArgs.validate({ action: 'build', chestArea: '1 2 3' }).chestArea, 'a box needs two corners')
})

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcb-ui-'))
const house = fs.readFileSync(path.join(__dirname, '../examples/tiny-house.json'))

function request (port, method, p, { body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers: { Host: `localhost:${port}`, ...headers } }, res => {
      const chunks = []
      res.on('data', c => chunks.push(c)); res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString() }))
    })
    req.on('error', reject); req.end(body)
  })
}
const postJson = (port, p, obj) => request(port, 'POST', p, { body: JSON.stringify(obj), headers: { Origin: `http://localhost:${port}`, 'Content-Type': 'application/json' } })

test('server: upload, analyze, run, security checks', async t => {
  const app = createServer({ uploadDir: path.join(tmp, 'up') })
  const port = await app.listen(0)
  t.after(() => app.stop())

  assert.strictEqual((await request(port, 'GET', '/')).status, 200)
  assert.strictEqual((await request(port, 'GET', '/', { headers: { Host: 'evil.example' } })).status, 403)
  assert.strictEqual((await request(port, 'POST', '/api/stop', { headers: { Origin: 'http://evil.example' } })).status, 403)
  assert.strictEqual((await request(port, 'POST', '/api/upload?name=x.exe', { body: 'hi', headers: { Origin: `http://localhost:${port}` } })).status, 400)

  const up = await request(port, 'POST', '/api/upload?name=tiny-house.json', { body: house, headers: { Origin: `http://localhost:${port}` } })
  assert.strictEqual(up.status, 200)
  const file = JSON.parse(up.text)

  const caps = JSON.parse((await request(port, 'GET', '/api/capabilities')).text)
  assert.strictEqual(typeof caps.multiBot, 'boolean')
  assert.ok(caps.maxBots >= 1)

  const an = await postJson(port, '/api/analyze', { fileId: file.id, action: 'build', origin: '100,64,200' })
  assert.strictEqual(an.status, 200, an.text)
  const r = JSON.parse(an.text)
  assert.ok(r.blocks > 0 && r.commands > 0 && r.size.length === 3 && r.seconds > 0)

  assert.strictEqual((await postJson(port, '/api/analyze', { fileId: file.id, action: 'build', port: '0' })).status, 400)
  assert.strictEqual((await postJson(port, '/api/analyze', { fileId: '../../etc', action: 'build' })).status, 400)

  // a preview run streams the CLI output and finishes
  const sse = await new Promise((resolve, reject) => {
    let text = ''
    const req = http.get({ host: '127.0.0.1', port, path: '/api/events', headers: { Host: `localhost:${port}` } }, res => {
      res.on('data', async c => {
        text += c
        if (!res.started) { res.started = true; await postJson(port, '/api/run', { fileId: file.id, action: 'preview' }) }
        if (text.includes('"type":"exit"')) { req.destroy(); resolve(text) }
      })
    })
    req.on('error', e => (e.code === 'ECONNRESET' ? null : reject(e)))
    setTimeout(() => reject(new Error('timeout: ' + text)), 15000)
  })
  assert.ok(sse.includes('Layer y=') && sse.includes('"status":"done"'), sse)
})

test('server: survival material list for a schematic, polled until done', async t => {
  const zlib = require('zlib'); const nbt = require('prismarine-nbt')
  const app = createServer({ uploadDir: path.join(tmp, 'up-mats') })
  const port = await app.listen(0)
  t.after(() => app.stop())
  const data = [1, 1, 1, 1, 2, 0, 0, 3] // 2x2x2: stone floor, then oak log, air, air, a double slab
  const schem = zlib.gzipSync(nbt.writeUncompressed(nbt.comp({
    Version: nbt.int(2), Width: nbt.short(2), Height: nbt.short(2), Length: nbt.short(2),
    Palette: nbt.comp({ 'minecraft:air': nbt.int(0), 'minecraft:stone': nbt.int(1), 'minecraft:oak_log[axis=y]': nbt.int(2), 'minecraft:oak_slab[type=double,waterlogged=false]': nbt.int(3) }),
    BlockData: nbt.byteArray(data)
  }, 'Schematic'), 'big'))
  const up = await request(port, 'POST', '/api/upload?name=box.schem', { body: schem, headers: { Origin: `http://localhost:${port}` } })
  const file = JSON.parse(up.text)
  assert.strictEqual((await postJson(port, '/api/materials', { fileId: 'nope' })).status, 400)
  assert.strictEqual((await postJson(port, '/api/materials', { fileId: file.id, cutBelow: 'x' })).status, 400)
  let r
  for (let i = 0; i < 100; i++) {
    r = JSON.parse((await postJson(port, '/api/materials', { fileId: file.id })).text)
    if (r.status !== 'running') break
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.strictEqual(r.status, 'done', JSON.stringify(r))
  assert.deepStrictEqual(r.result.items.map(i => [i.item, i.count]), [['stone', 4], ['oak_slab', 2], ['oak_log', 1]])
  // same settings again: answered from the cache straight away
  const again = JSON.parse((await postJson(port, '/api/materials', { fileId: file.id })).text)
  assert.strictEqual(again.status, 'done')
  // a layer cut is a new count
  let top
  for (let i = 0; i < 100; i++) {
    top = JSON.parse((await postJson(port, '/api/materials', { fileId: file.id, cutBelow: '1' })).text)
    if (top.status !== 'running') break
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.deepStrictEqual(top.result.items.map(i => i.item), ['oak_slab', 'oak_log'])
})

test('server: the editor page, sending a design, and opening files in the editor', async t => {
  const app = createServer({ uploadDir: path.join(tmp, 'up-editor') })
  const port = await app.listen(0)
  t.after(() => app.stop())
  for (const p of ['/editor', '/editor.js', '/editor-core.js', '/catalog.js', '/blocks.js']) assert.strictEqual((await request(port, 'GET', p)).status, 200, p)

  const build = { name: 'Hut', blocks: [{ from: [0, 0, 0], to: [2, 0, 2], block: 'cobblestone' }, { x: 1, y: 1, z: 1, block: 'oak_planks' }] }
  const d = await postJson(port, '/api/design', { name: 'My hut', build })
  assert.strictEqual(d.status, 200, d.text)
  const saved = JSON.parse(d.text)
  assert.match(saved.id, /^[a-f0-9]{16}$/); assert.strictEqual(saved.name, 'My hut.json')
  // the same design again is the same file (so saved progress still matches)
  assert.strictEqual(JSON.parse((await postJson(port, '/api/design', { name: 'My hut', build })).text).id, saved.id)
  assert.strictEqual((await postJson(port, '/api/design', { name: 'x', build: { blocks: [] } })).status, 400)
  assert.strictEqual((await postJson(port, '/api/design', { name: 'x', build: { blocks: [{ x: 'a', block: 'stone' }] } })).status, 400)
  assert.strictEqual((await request(port, 'POST', '/api/design', { body: '{}', headers: { Origin: 'http://evil.example' } })).status, 403)

  const info = JSON.parse((await request(port, 'GET', `/api/file?id=${saved.id}`)).text)
  assert.strictEqual(info.name, 'My hut.json')
  assert.strictEqual((await request(port, 'GET', '/api/file?id=../../x')).status, 404)

  // it's a normal file for the CLI: the dry run measures it
  const an = JSON.parse((await postJson(port, '/api/analyze', { fileId: saved.id, action: 'build', origin: '0,64,0' })).text)
  assert.strictEqual(an.blocks, 10)

  // the editor opens it (and schematics) through /api/blueprint
  const bp = JSON.parse((await request(port, 'GET', `/api/blueprint?id=${saved.id}`)).text)
  assert.strictEqual(bp.cells.length / 4, 10)
  assert.deepStrictEqual(bp.palette.sort(), ['cobblestone', 'oak_planks'])
  const E = require('../src/ui/editor-core')
  const w = new E.World(); E.loadPacked(w, bp); assert.strictEqual(w.get(1, 1, 1), 'oak_planks')
  // a .schem made by the editor goes through the same path
  const zlib = require('zlib')
  const schem = zlib.gzipSync(Buffer.from(E.toSchemNbt(w)))
  const up = JSON.parse((await request(port, 'POST', '/api/upload?name=hut.schem', { body: schem, headers: { Origin: `http://localhost:${port}` } })).text)
  const bp2 = JSON.parse((await request(port, 'GET', `/api/blueprint?id=${up.id}`)).text)
  const w2 = new E.World(); E.loadPacked(w2, bp2)
  assert.strictEqual(w2.count, 10); assert.strictEqual(w2.get(1, 1, 1), 'oak_planks')
})
