'use strict'
// Optional browser smoke test. Requires Playwright with Chromium installed.
const assert = require('node:assert/strict')
const { chromium } = require('playwright')
const app = require('../src/ui').createServer()

async function check () {
  const browser = await chromium.launch({ args: ['--enable-unsafe-swiftshader'] })
  try {
    const url = 'http://127.0.0.1:' + await app.listen(0) + '/editor'
    const p = await browser.newPage({ viewport: { width: 1366, height: 800 } })
    p.setDefaultTimeout(5000)
    const errors = []
    p.on('pageerror', e => errors.push(e.message))
    await p.goto(url)
    await p.click('[data-view=layer]')
    const rect = await p.locator('#grid2d').boundingBox()
    const x = rect.x + rect.width / 2
    const y = rect.y + rect.height / 2
    const count = () => p.evaluate(() => window.__editor.world.count)
    await p.mouse.click(x, y)
    assert.equal(await count(), 1)
    await p.keyboard.press('e')
    await p.mouse.move(x + 1, y)
    await p.mouse.click(x + 1, y)
    assert.equal(await count(), 0)
    await p.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
    assert.deepEqual(errors, [])
    await p.keyboard.press(']')
    await p.waitForFunction(() => document.getElementById('tag2d').textContent.startsWith('Layer 1 '))
    await p.click('[data-tool=circle]')
    await p.mouse.move(x, y)
    await p.mouse.down()
    await p.mouse.move(x + 104, y)
    await p.mouse.up()
    assert.equal(await count(), 24)
    await p.click('#undoBtn')
    assert.equal(await count(), 0)
    await p.click('#redoBtn')
    assert.equal(await count(), 24)
    await p.fill('#blockSearch', 'yellow wool stairs')
    await p.click('[data-block=yellow_wool_stairs]')
    await p.click('[data-tool=place]')
    await p.mouse.move(x, y)
    await p.mouse.down()
    await p.evaluate(() => window.dispatchEvent(new Event('blur')))
    await p.mouse.move(x + 60, y)
    await p.mouse.up()
    assert.equal(await count(), 25)
    assert.equal(await p.evaluate(() => window.__editor.world.get(0, 1, 0)), 'yellow_wool_stairs')
    await p.click('#undoBtn')
    assert.equal(await count(), 24)
    await p.click('[data-view=both]')
    await p.click('#resetCam')
    await p.click('#zoomIn')
    assert.ok(await p.evaluate(() => window.__editor.cam.dist < 20))
    await p.waitForFunction(() => !window.__editor.world.dirty.size)
    await p.evaluate(() => new Promise(resolve => {
      const canvas = document.getElementById('gl')
      const ext = canvas.getContext('webgl2').getExtension('WEBGL_lose_context')
      canvas.addEventListener('webglcontextlost', () => setTimeout(() => ext.restoreContext(), 50), { once: true })
      canvas.addEventListener('webglcontextrestored', () => resolve(), { once: true })
      ext.loseContext()
    }))
    await p.waitForFunction(() => !window.__editor.world.dirty.size)
    if (process.env.EDITOR_SCREENSHOT) await p.screenshot({ path: process.env.EDITOR_SCREENSHOT })
    await p.setViewportSize({ width: 1024, height: 720 })
    await p.click('[data-tool=select]')
    await p.click('#selAll')
    await p.click('#opCopy')
    await p.click('#opPaste')
    await p.click('#clipDone')
    await p.click('[data-panel=proj]')
    await p.click('#saveBtn')
    await p.addInitScript(() => {
      const get = HTMLCanvasElement.prototype.getContext
      HTMLCanvasElement.prototype.getContext = function (type, ...options) {
        return type === 'webgl2' ? null : get.call(this, type, ...options)
      }
    })
    await p.reload()
    await p.waitForSelector('#grid2d')
    assert.equal(await p.isDisabled('[data-view="3d"]'), true)
    assert.deepEqual(errors, [])
    console.log('Editor browser checks passed')
  } finally {
    await browser.close()
    await app.stop()
  }
}

check().catch(e => { console.error(e); process.exitCode = 1 })
