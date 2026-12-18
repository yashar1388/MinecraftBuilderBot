'use strict'
// Block Builder editor: draw a build in 3D or layer by layer, then export it or
// send it straight to the bots. The model and the tools live in editor-core.js,
// the block palette in blocks.js; this file is the page: drawing, mouse, keys, panels.
;(() => {
  const E = window.EditorCore; const B = window.Blocks
  const $ = id => document.getElementById(id)
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])
  const fmt = n => Number(n).toLocaleString('en')
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v))
  const STORE = 'blockbuilder.editor.v1'
  const SETTINGS = 'blockbuilder.settings' // shared with the build page

  // ------------------------------------------------------------------ state
  const world = new E.World()
  let toolId = 'place'; let prevTool = 'place'
  const hotbar = ['oak_planks', 'oak_log', 'cobblestone', 'stone', 'stone_bricks', 'dirt', 'grass_block', 'glass', 'bricks']
  let slot = 0
  let layer = 0; let hideAbove = false
  let sel = null // { a:[x,y,z], b:[x,y,z] }
  let clip = null // clipboard
  let preview = null // { cells, block } ghost blocks, or { box:{lo,hi} } wireframe only
  let drag = null
  let hover = null // pointer target
  let viewMode = '3d'
  const toolOpt = { circleFilled: false, boxStyle: 'solid', boxHeight: 1, selHeight: 1, selFull: false, sphereHollow: false, dome: false, cylHeight: 5, cylHollow: false, pasteAir: false }
  const hand = () => hotbar[slot]

  // ------------------------------------------------------------------ pixel art helpers
  const colorCache = new Map(); const cc = document.createElement('canvas').getContext('2d', { willReadFrequently: true })
  function rgba (c) {
    if (c == null) return [0, 0, 0, 0]
    let v = colorCache.get(c)
    if (!v) { cc.clearRect(0, 0, 1, 1); cc.fillStyle = '#000'; cc.fillStyle = c; cc.fillRect(0, 0, 1, 1); v = Array.from(cc.getImageData(0, 0, 1, 1).data); colorCache.set(c, v) }
    return v
  }
  const localSheet = new Image()
  const texCanvas = new Map()
  function texImage (key) {
    let cv = texCanvas.get(key)
    if (cv) return cv
    cv = document.createElement('canvas'); cv.width = 16; cv.height = 16
    const ctx = cv.getContext('2d')
    if (typeof key === 'number') {
      ctx.drawImage(localSheet, key % 64 * 16, Math.floor(key / 64) * 16, 16, 16, 0, 0, 16, 16)
      texCanvas.set(key, cv)
      return cv
    }
    const g = B.texture(key)
    const img = ctx.createImageData(16, 16)
    for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) { const p = rgba(g[y][x]); img.data.set(p, (y * 16 + x) * 4) }
    ctx.putImageData(img, 0, 0)
    texCanvas.set(key, cv)
    return cv
  }
  // isometric block icon (same projection as the build page's art), as a data URL
  const iconCache = new Map()
  function iconURL (id) {
    let u = iconCache.get(id)
    if (u) return u
    const L = B.look(id)
    const cv = document.createElement('canvas'); cv.width = 56; cv.height = 64
    const ctx = cv.getContext('2d'); ctx.imageSmoothingEnabled = false
    const s = 2
    // draw each face on its own layer so the shade only darkens that face
    const layer2 = (key, m, shade) => {
      const c2 = document.createElement('canvas'); c2.width = 56; c2.height = 64; const x2 = c2.getContext('2d'); x2.imageSmoothingEnabled = false
      x2.setTransform(s * m[0], s * m[1], s * m[2], s * m[3], s * m[4], s * m[5]); x2.drawImage(texImage(key), 0, 0)
      if (shade) { x2.globalCompositeOperation = 'source-atop'; x2.fillStyle = `rgba(0,0,0,${shade})`; x2.fillRect(-2, -2, 20, 20) }
      ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.drawImage(c2, 0, 0)
    }
    layer2(L.top, [0.866, 0.5, -0.866, 0.5, 13.86, 0], 0)
    layer2(L.side, [0.866, 0.5, 0, 1, 0, 8], 0.16)
    layer2(L.side, [0.866, -0.5, 0, 1, 13.86, 16], 0.34)
    u = cv.toDataURL(); iconCache.set(id, u)
    return u
  }

  // tool and dialog icons: tiny 16x16 drawings
  function pix (draw) {
    const g = Array.from({ length: 16 }, () => Array(16).fill(null))
    const P = {
      set: (x, y, c) => { if (x >= 0 && y >= 0 && x < 16 && y < 16) g[y][x] = c },
      rect: (x0, y0, x1, y1, c) => { for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) P.set(x, y, c) },
      frame: (x0, y0, x1, y1, c) => { for (let x = x0; x <= x1; x++) { P.set(x, y0, c); P.set(x, y1, c) } for (let y = y0; y <= y1; y++) { P.set(x0, y, c); P.set(x1, y, c) } },
      line: (x0, y0, x1, y1, c) => { const dx = Math.abs(x1 - x0); const dy = -Math.abs(y1 - y0); const sx = x0 < x1 ? 1 : -1; const sy = y0 < y1 ? 1 : -1; let e = dx + dy; for (;;) { P.set(x0, y0, c); if (x0 === x1 && y0 === y1) break; const e2 = 2 * e; if (e2 >= dy) { e += dy; x0 += sx } if (e2 <= dx) { e += dx; y0 += sy } } },
      disc: (cx, cy, r, c, ring) => { for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) { const d = Math.hypot(x - cx, y - cy); if (d <= r + 0.3 && (!ring || d > r - 1.2)) P.set(x, y, c) } }
    }
    draw(P)
    let out = ''
    g.forEach((row, y) => row.forEach((c, x) => { if (c) out += `<rect x="${x}" y="${y}" width="1.02" height="1.02" fill="${c}"/>` }))
    return `<svg viewBox="0 0 16 16" shape-rendering="crispEdges" aria-hidden="true" focusable="false">${out}</svg>`
  }
  const ICONS = {
    place: pix(P => { P.rect(1, 3, 11, 13, '#9b7840'); P.rect(2, 4, 10, 12, '#b8905a'); P.rect(2, 7, 10, 7, '#8c6a3c'); P.rect(2, 10, 10, 10, '#8c6a3c'); P.rect(9, 1, 15, 7, '#2a641c'); P.rect(10, 2, 14, 6, '#52a535'); P.rect(11, 3, 13, 5, '#ffffff'); P.rect(12, 2, 12, 6, '#ffffff'); P.rect(10, 4, 14, 4, '#ffffff') }),
    break: pix(P => { P.line(3, 13, 11, 5, '#9b7840'); P.line(4, 13, 12, 5, '#6d4f2b'); P.line(5, 2, 13, 2, '#4eead6'); P.line(4, 3, 6, 3, '#25b5a4'); P.line(12, 3, 14, 3, '#25b5a4'); P.set(3, 4, '#25b5a4'); P.set(14, 4, '#25b5a4'); P.rect(6, 3, 12, 3, '#4eead6'); P.set(13, 5, '#157a70'); P.set(3, 5, '#157a70') }),
    pick: pix(P => { P.line(2, 14, 9, 7, '#d6d0cd'); P.line(3, 14, 10, 7, '#a39d9a'); P.rect(9, 3, 12, 6, '#4aa0d9'); P.rect(10, 2, 13, 5, '#7bc7f0'); P.set(13, 2, '#ffffff'); P.set(2, 14, '#4aa0d9') }),
    select: pix(P => { for (let i = 1; i <= 14; i++) { if (i % 3 !== 0) { P.set(i, 1, '#ffc42b'); P.set(i, 14, '#ffc42b'); P.set(1, i, '#ffc42b'); P.set(14, i, '#ffc42b') } } P.rect(0, 0, 2, 2, '#ffffff'); P.rect(13, 13, 15, 15, '#ffffff') }),
    fill: pix(P => { P.rect(3, 6, 11, 14, '#9a9a9a'); P.rect(4, 7, 10, 13, '#c9c9c9'); P.rect(4, 7, 10, 8, '#4aa0d9'); P.line(5, 6, 7, 2, '#6b6b6b'); P.line(9, 6, 7, 2, '#6b6b6b'); P.rect(12, 8, 13, 11, '#4aa0d9'); P.set(13, 12, '#4aa0d9') }),
    line: pix(P => { P.line(2, 13, 13, 2, '#ffffff'); P.line(3, 13, 13, 3, '#c3bdba'); P.rect(1, 12, 3, 14, '#52a535'); P.rect(12, 1, 14, 3, '#52a535') }),
    box: pix(P => { P.frame(1, 5, 10, 14, '#ffffff'); P.line(1, 5, 5, 1, '#ffffff'); P.line(10, 5, 14, 1, '#ffffff'); P.line(10, 14, 14, 10, '#ffffff'); P.line(5, 1, 14, 1, '#ffffff'); P.line(14, 1, 14, 10, '#ffffff'); P.rect(2, 6, 9, 13, '#3c8527') }),
    sphere: pix(P => { P.disc(7.5, 7.5, 6.5, '#3c8527'); P.disc(7.5, 7.5, 6.5, '#ffffff', true); P.rect(4, 4, 5, 5, '#8fe063') }),
    cylinder: pix(P => { P.rect(2, 3, 13, 12, '#3c8527'); P.line(2, 3, 2, 12, '#ffffff'); P.line(13, 3, 13, 12, '#ffffff'); P.rect(3, 1, 12, 1, '#ffffff'); P.rect(3, 5, 12, 5, '#ffffff'); P.set(2, 2, '#ffffff'); P.set(13, 2, '#ffffff'); P.set(2, 4, '#ffffff'); P.set(13, 4, '#ffffff'); P.rect(3, 14, 12, 14, '#ffffff'); P.set(2, 13, '#ffffff'); P.set(13, 13, '#ffffff'); P.rect(3, 2, 12, 4, '#52a535') }),
    paste: pix(P => { P.rect(2, 2, 13, 15, '#9b7840'); P.rect(3, 4, 12, 14, '#eadfb4'); P.rect(5, 1, 10, 3, '#9a9a9a'); P.rect(5, 7, 10, 7, '#8a8481'); P.rect(5, 9, 10, 9, '#8a8481'); P.rect(5, 11, 8, 11, '#8a8481') }),
    lever: pix(P => { P.line(4, 2, 8, 9, '#9b7840'); P.line(5, 2, 9, 9, '#6d4f2b'); P.rect(2, 9, 13, 12, '#9a9a9a'); P.rect(2, 11, 13, 12, '#6b6b6b') }),
    chest: pix(P => { P.rect(1, 3, 14, 14, '#6d4f2b'); P.rect(2, 4, 13, 7, '#b8905a'); P.rect(2, 9, 13, 13, '#9b7840'); P.rect(7, 6, 8, 10, '#d6d0cd'); P.rect(1, 8, 14, 8, '#3b2417') }),
    tnt: pix(P => { P.rect(0, 0, 15, 15, '#d63a2c'); P.rect(0, 4, 15, 10, '#f2f2f2'); P.rect(2, 6, 4, 6, '#2b2b2b'); P.rect(3, 6, 3, 9, '#2b2b2b'); P.rect(6, 6, 6, 9, '#2b2b2b'); P.rect(9, 6, 9, 9, '#2b2b2b'); P.line(6, 6, 9, 9, '#2b2b2b'); P.rect(11, 6, 13, 6, '#2b2b2b'); P.rect(12, 6, 12, 9, '#2b2b2b') })
  }
  ICONS.circle = pix(P => { P.disc(7.5, 7.5, 6, '#77cbec', true); P.disc(7.5, 7.5, 5, '#d6f4ff', true) })
  ICONS.pickaxe = ICONS.break
  document.querySelectorAll('[data-sprite]').forEach(el => { el.innerHTML = ICONS[el.dataset.sprite] || '' })
  $('logo').innerHTML = `<img src="${iconURL('grass_block')}" alt="" style="width:100%;height:100%;image-rendering:pixelated">`
  $('buildIc').innerHTML = `<img src="${iconURL('oak_planks')}" alt="" style="width:100%;height:100%;image-rendering:pixelated">`

  // ------------------------------------------------------------------ tools
  const TOOLS = [
    { id: 'place', key: 'B', name: 'Place', help: 'Click to place the block in your hand. Drag to paint on the same level.' },
    { id: 'break', key: 'E', name: 'Break', help: 'Click a block to remove it. Drag to remove a row on the same level.' },
    { id: 'pick', key: 'I', name: 'Pick', help: 'Click a block to hold it. Right click does the same with any tool.' },
    { id: 'select', key: 'S', name: 'Select', help: 'Drag over an area to select it. Hold Shift to drag up and down too.', sep: true },
    { id: 'fill', key: 'G', name: 'Fill area', help: 'Click a spot to fill the connected area on that layer (inside the build or the selection).' },
    { id: 'line', key: 'L', name: 'Line', help: 'Drag from one end to the other. Hold Shift to go up or down.', sep: true },
    { id: 'box', key: 'X', name: 'Box', help: 'Drag out the floor of a box. The height is in the panel on the right.' },
    { id: 'circle', key: 'D', name: 'Circle', help: 'Drag from the center to set the radius. Draw a ring or fill the disk on one layer.' },
    { id: 'sphere', key: 'O', name: 'Sphere', help: 'Press on the middle, drag out to set the size.' },
    { id: 'cylinder', key: 'C', name: 'Cylinder', help: 'Press on the middle of the base, drag out to set the size.' },
    { id: 'paste', key: 'V', name: 'Paste', help: 'Click where the copy should go. R turns it, M mirrors it, Esc stops.', sep: true }
  ]
  const toolById = Object.fromEntries(TOOLS.map(t => [t.id, t]))
  const toolsEl = $('tools')
  for (const t of TOOLS) {
    if (t.sep) toolsEl.insertAdjacentHTML('beforeend', '<div class="sep" aria-hidden="true"></div>')
    toolsEl.insertAdjacentHTML('beforeend', `<button type="button" class="tool" data-tool="${t.id}" aria-pressed="false" title="${esc(t.name)} (${t.key})" aria-label="${esc(t.name)}"><span class="i">${ICONS[t.id]}</span>${esc(t.name)}<kbd>${t.key}</kbd></button>`)
  }
  toolsEl.addEventListener('click', e => { const b = e.target.closest('[data-tool]'); if (b) setTool(b.dataset.tool) })

  function showPanel (name) {
    document.querySelectorAll('[data-panel]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.panel === name)))
    document.querySelectorAll('.sidescroll .sect').forEach(section => {
      const id = section.getAttribute('aria-labelledby')
      section.hidden = id !== 'h-' + name && !(name === 'proj' && id === 'h-info')
    })
    document.querySelector('.sidescroll').scrollTop = 0
  }
  document.querySelectorAll('[data-panel]').forEach(b => { b.onclick = () => showPanel(b.dataset.panel) })

  function setTool (id) {
    if (id === 'paste' && !clip) { toast('Copy something first: select an area and press Ctrl+C'); return }
    if (id !== toolId && toolId !== 'paste') prevTool = toolId
    cancelGesture()
    toolId = id
    showPanel(id === 'select' ? 'sel' : 'blocks')
    toolsEl.querySelectorAll('[data-tool]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.tool === id)))
    document.querySelector('.activeTool').scrollTop = 0
    $('toolName').textContent = toolById[id].name; $('toolKey').textContent = `key ${toolById[id].key}`
    $('help').textContent = toolById[id].help
    renderToolOpts(); updatePreview(); redraw()
  }

  function renderToolOpts () {
    const o = $('toolOpts')
    const holding = `<div class="row"><img src="${iconURL(hand())}" alt="" width="24" height="27" style="image-rendering:pixelated"><span>Holding <b>${esc(B.label(hand()))}</b></span></div>`
    const chk = (k, label) => `<label class="chk"><input type="checkbox" data-opt="${k}" ${toolOpt[k] ? 'checked' : ''}>${label}</label>`
    const num = (k, label, min, max) => `<label class="num"><input type="number" data-opt="${k}" value="${toolOpt[k]}" min="${min}" max="${max}">${label}</label>`
    let h = ''
    if (toolId === 'place' || toolId === 'fill' || toolId === 'line') h = holding
    else if (toolId === 'break') h = '<p class="hint">Tip: to remove a lot at once, select it and press <b>Delete</b>.</p>'
    else if (toolId === 'pick') h = holding
    else if (toolId === 'select') h = num('selHeight', 'blocks tall', 1, 512) + chk('selFull', 'Always the full height of the build') + '<p class="hint">Then use the buttons under <b>Selection</b>: fill, replace, copy, turn, move…</p>'
    else if (toolId === 'box') h = holding + `<div class="seg" role="group" aria-label="Box style">${['solid', 'hollow', 'walls'].map(s => `<button type="button" data-box="${s}" aria-pressed="${toolOpt.boxStyle === s}">${s === 'solid' ? 'Solid' : s === 'hollow' ? 'Hollow' : 'Walls'}</button>`).join('')}</div>` + num('boxHeight', 'blocks tall', 1, 384)
    else if (toolId === 'circle') h = holding + chk('circleFilled', 'Fill center')
    else if (toolId === 'sphere') h = holding + chk('sphereHollow', 'Hollow (just the shell)') + chk('dome', 'Only the top half (a dome)')
    else if (toolId === 'cylinder') h = holding + num('cylHeight', 'blocks tall', 1, 384) + chk('cylHollow', 'Hollow (a round wall)')
    else if (toolId === 'paste') h = (clip ? `<p class="hint">Clipboard: <b>${fmt(clip.cells.length)}</b> blocks, ${clip.size.join(' × ')}.</p>` : '') + '<div class="btns"><button type="button" class="flat" id="clipTurn">Turn ⟳ (R)</button><button type="button" class="flat" id="clipFlip">Mirror (M)</button><button type="button" class="flat" id="clipDone">Done</button></div>' + chk('pasteAir', 'Also clear the empty spots in the copy')
    o.innerHTML = h
    o.querySelectorAll('[data-opt]').forEach(inp => inp.addEventListener('input', () => {
      const k = inp.dataset.opt
      toolOpt[k] = inp.type === 'checkbox' ? inp.checked : clamp(parseInt(inp.value, 10) || 1, Number(inp.min), Number(inp.max))
      updatePreview(); redraw()
    }))
    o.querySelectorAll('[data-box]').forEach(b => b.addEventListener('click', () => { toolOpt.boxStyle = b.dataset.box; renderToolOpts(); updatePreview(); redraw() }))
    if ($('clipTurn')) { $('clipTurn').onclick = () => turnClip(); $('clipFlip').onclick = () => flipClipX(); $('clipDone').onclick = () => setTool(prevTool) }
  }

  // ------------------------------------------------------------------ hotbar and palette
  function renderHotbar () {
    $('hotbar').innerHTML = hotbar.map((id, i) => `<button type="button" class="slot${i === slot ? ' on' : ''}" data-slot="${i}" title="${esc(B.label(id))}" aria-label="Slot ${i + 1}: ${esc(B.label(id))}" aria-pressed="${i === slot}"><kbd>${i + 1}</kbd><img src="${iconURL(id)}" alt="" style="width:38px;height:43px;image-rendering:pixelated"></button>`).join('')
  }
  $('hotbar').addEventListener('click', e => { const b = e.target.closest('[data-slot]'); if (b) setSlot(Number(b.dataset.slot)) })
  function setSlot (i) { slot = clamp(i, 0, 8); renderHotbar(); renderPaletteOn(); renderToolOpts(); updatePreview(); redraw() }
  // put a block in the hand: switch to its slot if it's already in the hotbar, else replace the current slot
  function holdBlock (id) {
    const i = hotbar.indexOf(id)
    if (i >= 0) slot = i; else hotbar[slot] = id
    renderHotbar(); renderPaletteOn(); renderToolOpts(); updatePreview(); redraw(); scheduleSave()
  }
  function paletteTile (id) { return `<button type="button" class="pblock" data-block="${esc(id)}" title="${esc(B.label(id))} (${esc(id)})"><img src="${iconURL(id)}" alt="" style="width:32px;height:36px;image-rendering:pixelated"><span>${esc(B.label(id).replace(/ \[.*/, ''))}</span></button>` }
  let page = 0
  const pageSize = 24
  function renderPalette () {
    const q = $('blockSearch').value.trim().toLowerCase().replace(/^minecraft:/, '')
    const list = B.BLOCKS.filter(b => !q || b.name.toLowerCase().includes(q) || b.id.includes(q.replace(/ /g, '_')))
    const first = page * pageSize
    const last = Math.min(first + pageSize, list.length)
    $('results').textContent = list.length ? `${first + 1}–${last} of ${fmt(list.length)}` : 'No matches'
    $('prevPage').disabled = page === 0
    $('nextPage').disabled = last >= list.length
    $('palette').innerHTML = list.slice(first, last).map(b => paletteTile(b.id)).join('') || '<p class="hint">No block by that name. Type its id below to use it anyway.</p>'
    renderPaletteOn()
  }
  function renderExtraPalette (mats) {
    const known = new Set(B.BLOCKS.map(b => b.id))
    const extra = mats.map(m => m[0]).filter(id => !known.has(id)).slice(0, 60)
    $('extraWrap').classList.toggle('hidden', !extra.length)
    $('extraPalette').innerHTML = extra.map(paletteTile).join('')
    renderPaletteOn()
  }
  function renderPaletteOn () { document.querySelectorAll('.pblock').forEach(b => b.classList.toggle('on', b.dataset.block === hand())) }
  document.querySelector('.side').addEventListener('click', e => { const b = e.target.closest('.pblock'); if (b) holdBlock(b.dataset.block) })
  $('blockSearch').addEventListener('input', () => { page = 0; renderPalette() })
  $('blockSearch').addEventListener('keydown', e => {
    if (e.key === 'Enter') { $('palette').querySelector('button')?.click(); e.target.blur() }
    if (e.key === 'Escape') e.target.blur()
  })
  $('prevPage').onclick = () => { page--; renderPalette() }
  $('nextPage').onclick = () => { page++; renderPalette() }
  $('customId').addEventListener('keydown', e => {
    if (e.key !== 'Enter') return
    const id = E.normalise(e.target.value)
    if (!id || !/^[a-z0-9_]+(\[[a-z0-9_=,]+\])?$/.test(id)) { toast('That doesn\'t look like a block id (letters, digits and _ like mossy_cobblestone)', true); return }
    holdBlock(id); e.target.value = ''
  })

  // ------------------------------------------------------------------ toast, hud
  let toastTimer = null
  function toast (msg, bad) {
    const t = $('toast'); t.textContent = msg; t.classList.toggle('bad', !!bad); t.classList.remove('hidden')
    clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.add('hidden'), bad ? 4200 : 2600)
  }
  function tryOp (fn) {
    try { return fn() } catch (e) { toast(e.message, true); return null }
  }
  function updateHud () {
    let h = ''
    if (drag && drag.start && drag.end) {
      const a = drag.start; const b = drag.end
      if (['circle', 'sphere', 'cylinder'].includes(toolId)) h = `Radius ${drag.radius}`
      else h = `${Math.abs(b[0] - a[0]) + 1} × ${Math.abs(b[2] - a[2]) + 1}` + (b[1] !== a[1] ? ` × ${Math.abs(b[1] - a[1]) + 1} tall` : '')
      if (preview && preview.cells) h += ` · ${fmt(preview.cells.length)} blocks`
    } else if (hover) {
      const c = hover.hit || hover.place
      const block = hover.hit && world.get(...hover.hit)
      if (c) h = `X ${c[0]}  Y ${c[1]}  Z ${c[2]}` + (block ? ` · ${esc(B.label(block))}` : '')
    }
    $('hud').innerHTML = h
    $('empty').classList.toggle('hidden', !!(world.count || drag || preview || sel))
  }

  // ------------------------------------------------------------------ 3D renderer (WebGL2)
  const glCanvas = $('gl')
  const gl = glCanvas.getContext('webgl2', { antialias: true, alpha: false, preserveDrawingBuffer: false })
  const R = { meshes: new Map(), atlasKeys: new Map(), looks: new Map(), lines: null, ghost: null, ghostSig: '', atlasDirty: true }
  const cam = { target: [0, 0, 0], yaw: Math.PI * 0.25, pitch: 0.6, dist: 26 }
  let needsDraw = false

  const VS = `#version 300 es
in vec3 aPos; in vec2 aUV; in float aLight;
uniform mat4 uMVP; out vec2 vUV; out float vLight;
void main(){ gl_Position = uMVP * vec4(aPos, 1.0); vUV = aUV; vLight = aLight; }`
  const FS = `#version 300 es
precision mediump float;
uniform sampler2D uTex; uniform float uAlpha; uniform vec4 uTint;
in vec2 vUV; in float vLight; out vec4 o;
void main(){ vec4 c = texture(uTex, vUV); if (c.a < 0.5) discard; o = vec4(mix(c.rgb, uTint.rgb, uTint.a) * vLight, uAlpha); }`
  const LVS = `#version 300 es
in vec3 aPos; in vec4 aCol; uniform mat4 uMVP; out vec4 vCol;
void main(){ gl_Position = uMVP * vec4(aPos, 1.0); vCol = aCol; }`
  const LFS = `#version 300 es
precision mediump float; in vec4 vCol; out vec4 o; void main(){ o = vCol; }`

  function program (vs, fs) {
    const mk = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s)); return s }
    const p = gl.createProgram(); gl.attachShader(p, mk(gl.VERTEX_SHADER, vs)); gl.attachShader(p, mk(gl.FRAGMENT_SHADER, fs)); gl.linkProgram(p)
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p))
    return p
  }
  let progB, progL, atlasTex, atlasCanvas
  const ATLAS = 1024; const TILE = 16; const PER_ROW = ATLAS / TILE
  function initGL () {
    progB = program(VS, FS); progL = program(LVS, LFS)
    progB.u = { mvp: gl.getUniformLocation(progB, 'uMVP'), tex: gl.getUniformLocation(progB, 'uTex'), alpha: gl.getUniformLocation(progB, 'uAlpha'), tint: gl.getUniformLocation(progB, 'uTint') }
    progL.u = { mvp: gl.getUniformLocation(progL, 'uMVP') }
    atlasTex = gl.createTexture()
    atlasCanvas = document.createElement('canvas'); atlasCanvas.width = ATLAS; atlasCanvas.height = ATLAS
    gl.enable(gl.DEPTH_TEST)
  }

  let contextLost = false
  if (gl) initGL()
  glCanvas.addEventListener('webglcontextlost', e => {
    e.preventDefault()
    contextLost = true
    cancelGesture()
    toast('Restoring 3D. Layer view is still available.', true)
  })
  glCanvas.addEventListener('webglcontextrestored', () => {
    initGL()
    R.meshes.clear(); R.lines = R.ghost = null; R.ghostSig = ''
    R.atlasKeys.clear(); R.looks.clear(); R.atlasDirty = true
    contextLost = false
    toast('3D restored')
    world.dirty.add('all'); redraw()
  })

  // texture key -> tile number in the atlas
  function tileOf (key) {
    let t = R.atlasKeys.get(key)
    if (t !== undefined) return t
    t = R.atlasKeys.size
    if (t >= PER_ROW * PER_ROW) return 0
    R.atlasKeys.set(key, t)
    atlasCanvas.getContext('2d').drawImage(texImage(key), (t % PER_ROW) * TILE, Math.floor(t / PER_ROW) * TILE)
    R.atlasDirty = true
    return t
  }
  function lookOf (id) {
    let l = R.looks.get(id)
    if (!l) { const L = B.look(id); l = { see: L.see, top: tileOf(L.top), side: tileOf(L.side), bottom: tileOf(L.bottom) }; R.looks.set(id, l) }
    return l
  }
  function uploadAtlas () {
    gl.bindTexture(gl.TEXTURE_2D, atlasTex)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, atlasCanvas)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    R.atlasDirty = false
  }

  // faces: normal axis/sign, the two in-plane axes (u, v) and the light level (top bright, bottom dark)
  const FACES = [
    { n: [0, 1, 0], a: 1, s: 1, u: 0, v: 2, light: 1.0, tex: 'top' },
    { n: [0, -1, 0], a: 1, s: -1, u: 0, v: 2, light: 0.5, tex: 'bottom' },
    { n: [1, 0, 0], a: 0, s: 1, u: 2, v: 1, light: 0.8, tex: 'side' },
    { n: [-1, 0, 0], a: 0, s: -1, u: 2, v: 1, light: 0.8, tex: 'side' },
    { n: [0, 0, 1], a: 2, s: 1, u: 0, v: 1, light: 0.65, tex: 'side' },
    { n: [0, 0, -1], a: 2, s: -1, u: 0, v: 1, light: 0.65, tex: 'side' }
  ]
  const AO = [0.5, 0.68, 0.84, 1]
  const visibleAt = (x, y, z) => !(hideAbove && y > layer)
  function getVis (x, y, z) { return visibleAt(x, y, z) ? world.get(x, y, z) : undefined }

  // Builds the faces of a list of cells into vertex/index arrays.
  // get(x,y,z) says what's next to a face, so a face between two blocks is skipped.
  function buildMesh (cells, get, ao) {
    const V = []; const I = []
    const occl = (x, y, z) => { const b = get(x, y, z); return b !== undefined && !lookOf(b).see }
    const p = [0, 0, 0]
    for (const [x, y, z, b] of cells) {
      const L = lookOf(b)
      for (const f of FACES) {
        const nx = x + f.n[0]; const ny = y + f.n[1]; const nz = z + f.n[2]
        const nb = get(nx, ny, nz)
        if (nb !== undefined && (nb === b || !lookOf(nb).see)) continue
        const tile = L[f.tex]; const tu = (tile % PER_ROW) * TILE / ATLAS; const tv = Math.floor(tile / PER_ROW) * TILE / ATLAS; const ts = TILE / ATLAS
        const base = V.length / 6; const aos = []
        for (let k = 0; k < 4; k++) {
          const cu = k === 1 || k === 2 ? 1 : 0; const cv = k >= 2 ? 1 : 0
          p[0] = x; p[1] = y; p[2] = z
          p[f.a] += f.s > 0 ? 1 : 0; p[f.u] += cu; p[f.v] += cv
          let light = f.light
          if (ao) {
            const o = [nx, ny, nz]; const su = cu ? 1 : -1; const sv = cv ? 1 : -1
            const s1 = o.slice(); s1[f.u] += su; const s2 = o.slice(); s2[f.v] += sv; const c3 = o.slice(); c3[f.u] += su; c3[f.v] += sv
            const a1 = occl(...s1) ? 1 : 0; const a2 = occl(...s2) ? 1 : 0; const a3 = occl(...c3) ? 1 : 0
            const lvl = a1 && a2 ? 0 : 3 - (a1 + a2 + a3)
            aos.push(lvl); light *= AO[lvl]
          }
          // texture: v runs top to bottom on the sides
          const uu = cu; const vv = f.v === 1 ? 1 - cv : cv
          V.push(p[0], p[1], p[2], tu + (uu ? ts - 0.0004 : 0.0004), tv + (vv ? ts - 0.0004 : 0.0004), light)
        }
        // split the quad along the diagonal that hides the AO seam
        if (ao && aos[0] + aos[2] < aos[1] + aos[3]) I.push(base + 1, base + 2, base + 3, base + 1, base + 3, base)
        else I.push(base, base + 1, base + 2, base, base + 2, base + 3)
      }
    }
    return { V: new Float32Array(V), I: new Uint32Array(I) }
  }

  function uploadMesh (old, data) {
    const m = old || { vao: gl.createVertexArray(), vbo: gl.createBuffer(), ibo: gl.createBuffer(), count: 0 }
    gl.bindVertexArray(m.vao)
    gl.bindBuffer(gl.ARRAY_BUFFER, m.vbo); gl.bufferData(gl.ARRAY_BUFFER, data.V, gl.STATIC_DRAW)
    const st = 24
    const aPos = gl.getAttribLocation(progB, 'aPos'); const aUV = gl.getAttribLocation(progB, 'aUV'); const aL = gl.getAttribLocation(progB, 'aLight')
    gl.enableVertexAttribArray(aPos); gl.vertexAttribPointer(aPos, 3, gl.FLOAT, false, st, 0)
    gl.enableVertexAttribArray(aUV); gl.vertexAttribPointer(aUV, 2, gl.FLOAT, false, st, 12)
    gl.enableVertexAttribArray(aL); gl.vertexAttribPointer(aL, 1, gl.FLOAT, false, st, 20)
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, m.ibo); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, data.I, gl.STATIC_DRAW)
    gl.bindVertexArray(null)
    m.count = data.I.length
    return m
  }
  function freeMesh (m) { if (!m) return; gl.deleteVertexArray(m.vao); gl.deleteBuffer(m.vbo); gl.deleteBuffer(m.ibo) }

  function meshChunk (ck) {
    const c = world.chunks.get(ck)
    if (!c) { freeMesh(R.meshes.get(ck)); R.meshes.delete(ck); return }
    const [cx, cy, cz] = E.chunkOf(ck)
    const cells = []
    for (const [li, b] of c) {
      const x = cx * 16 + (li & 15); const y = cy * 16 + (li >> 8); const z = cz * 16 + ((li >> 4) & 15)
      if (visibleAt(x, y, z)) cells.push([x, y, z, b])
    }
    const data = buildMesh(cells, getVis, true)
    if (!data.I.length) { freeMesh(R.meshes.get(ck)); R.meshes.delete(ck); return }
    R.meshes.set(ck, uploadMesh(R.meshes.get(ck), data))
  }

  // rebuilds changed chunks, a few milliseconds' worth per frame
  function processDirty () {
    if (!world.dirty.size) return false
    if (world.dirty.has('all')) {
      world.dirty.delete('all')
      for (const ck of R.meshes.keys()) world.dirty.add(ck)
      for (const ck of world.chunks.keys()) world.dirty.add(ck)
    }
    const t0 = performance.now()
    for (const ck of world.dirty) {
      world.dirty.delete(ck)
      meshChunk(ck)
      if (performance.now() - t0 > 12) break
    }
    return true
  }

  // ---- matrices
  function perspective (fovy, aspect, near, far) { const f = 1 / Math.tan(fovy / 2); const nf = 1 / (near - far); return [f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) * nf, -1, 0, 0, 2 * far * near * nf, 0] }
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
  const norm = a => { const l = Math.hypot(...a) || 1; return [a[0] / l, a[1] / l, a[2] / l] }
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
  function lookAt (eye, t, up) { const z = norm(sub(eye, t)); const x = norm(cross(up, z)); const y = cross(z, x); return [x[0], y[0], z[0], 0, x[1], y[1], z[1], 0, x[2], y[2], z[2], 0, -dot(x, eye), -dot(y, eye), -dot(z, eye), 1] }
  function mul (a, b) { const o = new Array(16); for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) { let s = 0; for (let k = 0; k < 4; k++) s += a[k * 4 + j] * b[i * 4 + k]; o[i * 4 + j] = s } return o }
  const FOV = 60 * Math.PI / 180
  function eye () { const cp = Math.cos(cam.pitch); return [cam.target[0] + cam.dist * cp * Math.sin(cam.yaw), cam.target[1] + cam.dist * Math.sin(cam.pitch), cam.target[2] + cam.dist * cp * Math.cos(cam.yaw)] }
  function camBasis () { const e = eye(); const f = norm(sub(cam.target, e)); const r = norm(cross(f, [0, 1, 0])); const u = cross(r, f); return { e, f, r, u } }
  function rayAt (px, py) {
    const w = glCanvas.clientWidth; const h = glCanvas.clientHeight
    const nx = (px / w) * 2 - 1; const ny = 1 - (py / h) * 2; const t = Math.tan(FOV / 2)
    const { e, f, r, u } = camBasis()
    return { o: e, d: norm([f[0] + r[0] * nx * t * (w / h) + u[0] * ny * t, f[1] + r[1] * nx * t * (w / h) + u[1] * ny * t, f[2] + r[2] * nx * t * (w / h) + u[2] * ny * t]) }
  }
  // where a ray meets the flat level y = py (null when it doesn't, or behind the camera)
  function hitPlane (ray, py) {
    if (Math.abs(ray.d[1]) < 1e-6) return null
    const t = (py - ray.o[1]) / ray.d[1]
    if (t <= 0 || t > 3000) return null
    return [ray.o[0] + ray.d[0] * t, py, ray.o[2] + ray.d[2] * t, t]
  }

  // What the mouse points at in 3D: hit = the block under it, place = the empty cell in front of that face.
  function target3d (px, py) {
    const ray = rayAt(px, py)
    const pl = hitPlane(ray, layer)
    const hit = world.count && E.raycast(ray.o, ray.d, (x, y, z) => world.has(x, y, z) && visibleAt(x, y, z), pl ? pl[3] + 1e-6 : 3000)
    if (hit && (!pl || hit.dist <= pl[3] + 1e-6)) return { ray, hit: hit.cell, normal: hit.normal, place: [hit.cell[0] + hit.normal[0], hit.cell[1] + hit.normal[1], hit.cell[2] + hit.normal[2]] }
    if (pl) { const c = [Math.floor(pl[0]), layer, Math.floor(pl[2])]; return { ray, hit: null, normal: [0, 1, 0], place: c, plane: true } }
    return { ray, hit: null, place: null }
  }

  // ---- lines (grid, selection, hover)
  function linesBuffer (list) {
    if (!R.lines) R.lines = { vao: gl.createVertexArray(), vbo: gl.createBuffer() }
    const m = R.lines
    gl.bindVertexArray(m.vao); gl.bindBuffer(gl.ARRAY_BUFFER, m.vbo); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(list), gl.DYNAMIC_DRAW)
    const aP = gl.getAttribLocation(progL, 'aPos'); const aC = gl.getAttribLocation(progL, 'aCol')
    gl.enableVertexAttribArray(aP); gl.vertexAttribPointer(aP, 3, gl.FLOAT, false, 28, 0)
    gl.enableVertexAttribArray(aC); gl.vertexAttribPointer(aC, 4, gl.FLOAT, false, 28, 12)
    gl.bindVertexArray(null)
    m.count = list.length / 7
  }
  function pushBox (L, lo, hi, col, pad = 0.004) {
    const a = [lo[0] - pad, lo[1] - pad, lo[2] - pad]; const b = [hi[0] + 1 + pad, hi[1] + 1 + pad, hi[2] + 1 + pad]
    const P = [[a[0], a[1], a[2]], [b[0], a[1], a[2]], [b[0], a[1], b[2]], [a[0], a[1], b[2]], [a[0], b[1], a[2]], [b[0], b[1], a[2]], [b[0], b[1], b[2]], [a[0], b[1], b[2]]]
    for (const [i, j] of [[0, 1], [1, 2], [2, 3], [3, 0], [4, 5], [5, 6], [6, 7], [7, 4], [0, 4], [1, 5], [2, 6], [3, 7]]) L.push(...P[i], ...col, ...P[j], ...col)
  }
  const COL = { grid: [1, 1, 1, 0.12], grid5: [1, 1, 1, 0.22], axisX: [0.85, 0.27, 0.24, 0.9], axisZ: [0.2, 0.61, 0.84, 0.9], sel: [1, 0.77, 0.17, 1], hover: [1, 1, 1, 0.95], ghost: [0.42, 0.76, 0.29, 1], erase: [1, 0.4, 0.35, 1] }

  function drawLines (mvp) {
    const L = []
    // work plane grid around the view target, at the current layer
    const span = Math.round(clamp(cam.dist * 1.3, 16, 160)); const cx = Math.round(cam.target[0]); const cz = Math.round(cam.target[2]); const y = layer + 0.002
    for (let i = -span; i <= span; i++) {
      const c = (cx + i) % 5 === 0 ? COL.grid5 : COL.grid; const c2 = (cz + i) % 5 === 0 ? COL.grid5 : COL.grid
      L.push(cx + i, y, cz - span, ...c, cx + i, y, cz + span, ...c)
      L.push(cx - span, y, cz + i, ...c2, cx + span, y, cz + i, ...c2)
    }
    // red line = east (+X), blue line = south (+Z), through 0,0
    L.push(-0.5 + 0.5, y + 0.001, 0, ...COL.axisX, 8, y + 0.001, 0, ...COL.axisX)
    L.push(0, y + 0.001, 0, ...COL.axisZ, 0, y + 0.001, 8, ...COL.axisZ)
    if (sel) { const r = E.boxOf(sel.a, sel.b); pushBox(L, r.lo, r.hi, COL.sel, 0.02) }
    if (preview && preview.box) pushBox(L, preview.box.lo, preview.box.hi, preview.erase ? COL.erase : COL.ghost, 0.03)
    if (!drag && hover && hover.view === '3d') {
      if (toolId === 'break' || toolId === 'pick' || toolId === 'select' || toolId === 'fill') { if (hover.hit) pushBox(L, hover.hit, hover.hit, toolId === 'break' ? COL.erase : COL.hover, 0.006) } else if (hover.place && toolId !== 'paste') pushBox(L, hover.place, hover.place, COL.hover, 0.006)
    }
    linesBuffer(L)
    gl.useProgram(progL); gl.uniformMatrix4fv(progL.u.mvp, false, mvp)
    gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA)
    gl.bindVertexArray(R.lines.vao); gl.drawArrays(gl.LINES, 0, R.lines.count); gl.bindVertexArray(null)
  }

  function ghostMesh () {
    const sig = preview && preview.cells ? preview.sig : ''
    if (sig && sig === R.ghostSig) return R.ghost
    R.ghostSig = sig
    if (!sig) { freeMesh(R.ghost); R.ghost = null; return null }
    const map = new Map(); for (const c of preview.cells) map.set(E.cellKey(c[0], c[1], c[2]), c[3])
    const get = (x, y, z) => (E.cellKey(x, y, z) >= 0 ? map.get(E.cellKey(x, y, z)) : undefined)
    R.ghost = uploadMesh(R.ghost, buildMesh(preview.cells, get, false))
    return R.ghost
  }

  function resize (cv) {
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    const w = Math.max(1, Math.round(cv.clientWidth * dpr)); const h = Math.max(1, Math.round(cv.clientHeight * dpr))
    if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; return true }
    return false
  }

  function draw3d () {
    if (!gl || contextLost || viewMode === 'layer') return
    resize(glCanvas)
    const gm = ghostMesh()
    if (R.atlasDirty) uploadAtlas()
    gl.viewport(0, 0, glCanvas.width, glCanvas.height)
    gl.clearColor(0.43, 0.67, 0.92, 1); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)
    const mvp = mul(perspective(FOV, glCanvas.width / glCanvas.height, 0.1, 3000), lookAt(eye(), cam.target, [0, 1, 0]))
    gl.useProgram(progB); gl.uniformMatrix4fv(progB.u.mvp, false, mvp)
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, atlasTex); gl.uniform1i(progB.u.tex, 0)
    gl.uniform1f(progB.u.alpha, 1); gl.uniform4f(progB.u.tint, 0, 0, 0, 0)
    gl.disable(gl.BLEND); gl.depthMask(true)
    for (const m of R.meshes.values()) { gl.bindVertexArray(m.vao); gl.drawElements(gl.TRIANGLES, m.count, gl.UNSIGNED_INT, 0) }
    drawLines(mvp)
    if (gm) {
      gl.useProgram(progB); gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA); gl.depthMask(false)
      gl.uniform1f(progB.u.alpha, 0.6); gl.uniform4f(progB.u.tint, 0.55, 1, 0.45, 0.18)
      gl.bindVertexArray(gm.vao); gl.drawElements(gl.TRIANGLES, gm.count, gl.UNSIGNED_INT, 0)
      gl.depthMask(true)
    }
    gl.bindVertexArray(null)
    // compass letters follow the camera
    const ang = { n: Math.PI, e: Math.PI / 2, s: 0, w: -Math.PI / 2 }
    const els = $('compass').querySelectorAll('i'); const keys = ['n', 'e', 's', 'w']
    els.forEach((el, i) => { const a = ang[keys[i]] - cam.yaw; el.style.left = `${50 + Math.sin(a) * 34}%`; el.style.top = `${50 + Math.cos(a) * 34}%` })
  }

  // ------------------------------------------------------------------ layer view (2D)
  const cv2 = $('grid2d'); const ctx2 = cv2.getContext('2d')
  const top = { cx: 0.5, cz: 0.5, zoom: 26 }
  function cellAt2d (px, py) { const w = cv2.clientWidth; const h = cv2.clientHeight; return [Math.floor((px - w / 2) / top.zoom + top.cx), layer, Math.floor((py - h / 2) / top.zoom + top.cz)] }
  function target2d (px, py) { const c = cellAt2d(px, py); return { hit: world.has(...c) ? c : null, place: c, normal: [0, 1, 0], view: '2d' } }
  function draw2d () {
    if (viewMode === '3d') return
    resize(cv2)
    const dpr = cv2.width / Math.max(1, cv2.clientWidth)
    const w = cv2.clientWidth; const h = cv2.clientHeight; const z = top.zoom
    ctx2.setTransform(dpr, 0, 0, dpr, 0, 0); ctx2.imageSmoothingEnabled = false
    ctx2.fillStyle = '#1a1918'; ctx2.fillRect(0, 0, w, h)
    const x0 = Math.floor(top.cx - w / 2 / z) - 1; const x1 = Math.ceil(top.cx + w / 2 / z) + 1
    const z0 = Math.floor(top.cz - h / 2 / z) - 1; const z1 = Math.ceil(top.cz + h / 2 / z) + 1
    const sx = x => (x - top.cx) * z + w / 2; const sz = v => (v - top.cz) * z + h / 2
    // Skip empty chunks, including at the furthest zoom. Paint the previous
    // layer first and suppress it wherever this layer already has a block.
    for (const y of [layer - 1, layer]) {
      if (y < E.LIMIT.min[1]) continue
      ctx2.globalAlpha = y === layer ? 1 : 0.28
      for (let cx = Math.max(-64, x0 >> 4); cx <= Math.min(63, x1 >> 4); cx++) {
        for (let cz = Math.max(-64, z0 >> 4); cz <= Math.min(63, z1 >> 4); cz++) {
          const chunk = world.chunks.get(E.chunkKey(cx, y >> 4, cz))
          if (!chunk) continue
          for (let x = Math.max(x0, cx * 16); x <= Math.min(x1, cx * 16 + 15); x++) {
            for (let zz = Math.max(z0, cz * 16); zz <= Math.min(z1, cz * 16 + 15); zz++) {
              const block = world.get(x, y, zz)
              if (!block || (y !== layer && world.has(x, layer, zz))) continue
              ctx2.drawImage(texImage(B.look(block).top), sx(x), sz(zz), z + 0.5, z + 0.5)
            }
          }
        }
      }
    }
    ctx2.globalAlpha = 1
    if (z >= 7) {
      ctx2.lineWidth = 1
      for (let x = x0; x <= x1; x++) { ctx2.strokeStyle = x % 5 === 0 ? 'rgba(255,255,255,.16)' : 'rgba(255,255,255,.06)'; ctx2.beginPath(); ctx2.moveTo(Math.round(sx(x)) + 0.5, 0); ctx2.lineTo(Math.round(sx(x)) + 0.5, h); ctx2.stroke() }
      for (let v = z0; v <= z1; v++) { ctx2.strokeStyle = v % 5 === 0 ? 'rgba(255,255,255,.16)' : 'rgba(255,255,255,.06)'; ctx2.beginPath(); ctx2.moveTo(0, Math.round(sz(v)) + 0.5); ctx2.lineTo(w, Math.round(sz(v)) + 0.5); ctx2.stroke() }
    }
    // axes through 0,0
    ctx2.strokeStyle = 'rgba(217,71,62,.8)'; ctx2.lineWidth = 2; ctx2.beginPath(); ctx2.moveTo(sx(0), sz(0)); ctx2.lineTo(sx(8), sz(0)); ctx2.stroke()
    ctx2.strokeStyle = 'rgba(51,156,215,.8)'; ctx2.beginPath(); ctx2.moveTo(sx(0), sz(0)); ctx2.lineTo(sx(0), sz(8)); ctx2.stroke()
    // ghost preview on this layer
    if (preview && preview.cells) {
      ctx2.globalAlpha = 0.55
      for (const c of preview.cells) if (c[1] === layer) ctx2.drawImage(texImage(B.look(c[3]).top), sx(c[0]), sz(c[2]), z + 0.5, z + 0.5)
      ctx2.globalAlpha = 1
    }
    const rect = (lo, hi, col, wd, dash) => { ctx2.strokeStyle = col; ctx2.lineWidth = wd; ctx2.setLineDash(dash || []); ctx2.strokeRect(sx(lo[0]) + wd / 2, sz(lo[2]) + wd / 2, (hi[0] - lo[0] + 1) * z - wd, (hi[2] - lo[2] + 1) * z - wd); ctx2.setLineDash([]) }
    if (preview && preview.box && preview.box.lo[1] <= layer && preview.box.hi[1] >= layer) rect(preview.box.lo, preview.box.hi, preview.erase ? '#ff6a5a' : '#6cc349', 2, [6, 4])
    if (sel) { const r = E.boxOf(sel.a, sel.b); if (r.lo[1] <= layer && r.hi[1] >= layer) rect(r.lo, r.hi, '#ffc42b', 3); else rect(r.lo, r.hi, 'rgba(255,196,43,.4)', 2, [4, 4]) }
    if (hover && hover.view === '2d' && !drag && hover.place) rect(hover.place, hover.place, toolId === 'break' ? '#ff6a5a' : '#ffffff', 2)
    $('tag2d').textContent = `Layer ${layer} · north is up`
  }

  // ------------------------------------------------------------------ drawing loop
  function redraw () {
    if (!needsDraw) requestAnimationFrame(frame)
    needsDraw = true
  }
  function frame () {
    needsDraw = false
    if (gl && !contextLost && viewMode !== 'layer') {
      processDirty()
      if (world.dirty.size) redraw()
    }
    draw3d(); draw2d(); updateHud()
  }

  // ------------------------------------------------------------------ the tools at work
  const targetFor = (t, kind) => (kind === 'hit' ? (t.hit || (t.plane || t.view === '2d' ? t.place : null)) : t.place)

  function toolDown (t, ev) {
    if (ev.altKey || toolId === 'pick') { if (t.hit) { holdBlock(world.get(...t.hit)); toast(`Holding ${B.label(hand())}`) } return }
    if (toolId === 'place' || toolId === 'break') {
      const c = toolId === 'place' ? t.place : t.hit
      if (!c) return
      world.tx = { label: toolId === 'place' ? 'Place' : 'Break', changes: new Map() } // one undo step for the whole stroke
      world.set(c[0], c[1], c[2], toolId === 'place' ? hand() : null)
      drag = { stroke: true, y: c[1], last: c, view: t.view }
      changed(true); return
    }
    if (toolId === 'fill') {
      const c = targetFor(t, 'hit'); if (!c) return
      const bb = sel ? E.boxOf(sel.a, sel.b) : world.bounds()
      if (!bb || c[0] < bb.lo[0] || c[0] > bb.hi[0] || c[2] < bb.lo[2] || c[2] > bb.hi[2]) { toast('Fill area works inside the build or inside the selection. Click inside it.', true); return }
      const n = tryOp(() => E.floodLayer(world, c, hand(), bb))
      if (n != null) { toast(n ? `Filled ${fmt(n)} blocks` : 'Nothing to fill there'); changed() }
      return
    }
    if (toolId === 'paste') {
      if (!clip || !t.place) return
      const at = pasteAt(t.place)
      const n = tryOp(() => E.paste(world, clip, at, { air: toolOpt.pasteAir }))
      if (n != null) { toast(`Pasted ${fmt(clip.cells.length)} blocks`); changed() }
      return
    }
    const start = toolId === 'select' ? targetFor(t, 'hit') : t.place
    if (!start) return
    drag = { start, end: start, radius: 0, view: t.view, free: false }
    updatePreview(); redraw()
  }

  function toolMove (t, ev, px, py) {
    if (!drag) return
    if (drag.stroke) {
      // paint along the same level
      let c
      if (t.view === '2d') c = t.place
      else { const p = hitPlane(t.ray, drag.y + 0.5); if (!p) return; c = [Math.floor(p[0]), drag.y, Math.floor(p[2])] }
      if (!c || (c[0] === drag.last[0] && c[2] === drag.last[2])) return
      const line = E.lineCells(drag.last, c)
      for (const [x, y, z] of line) world.set(x, y, z, toolId === 'place' ? hand() : null)
      drag.last = c; changed(true); return
    }
    let end
    if (t.view === '2d') end = t.place
    else if (ev.shiftKey && toolId !== 'circle') { end = toolId === 'select' ? targetFor(t, 'hit') : t.place; drag.free = true }
    else { const p = hitPlane(t.ray, drag.start[1] + 0.5); end = p ? [Math.floor(p[0]), drag.start[1], Math.floor(p[2])] : null; drag.free = false }
    if (!end) return
    drag.end = end
    drag.radius = Math.round(Math.hypot(end[0] - drag.start[0], (drag.free ? end[1] - drag.start[1] : 0), end[2] - drag.start[2]))
    updatePreview(); redraw()
  }

  function toolUp () {
    if (!drag) return
    const d = drag; drag = null
    if (d.stroke) { finishStroke(); return }
    const cells = tryOp(() => previewCells(d))
    if (toolId === 'select') { sel = selBox(d); syncSel(); preview = null; redraw(); return }
    if (cells && cells.length) {
      const n = tryOp(() => E.setCells(world, cells, hand(), toolById[toolId].name))
      if (n != null) changed()
    } else if (d.box) {
      const n = tryOp(() => E.box(world, d.box.lo, d.box.hi, hand(), { hollow: toolOpt.boxStyle === 'hollow', walls: toolOpt.boxStyle === 'walls' }))
      if (n != null) changed()
    }
    preview = null; redraw()
  }
  // the stroke's transaction was opened by hand in toolDown; close it like World.edit does
  function finishStroke () {
    const tx = world.tx; world.tx = null
    if (tx && tx.changes.size) { world.undoStack.push(tx); if (world.undoStack.length > 300) world.undoStack.shift(); world.redoStack.length = 0 }
    updateUndo()
  }

  function selBox (d) {
    const a = d.start.slice(); const b = d.end.slice()
    if (!d.free) {
      const bb = toolOpt.selFull && world.bounds()
      if (bb) { a[1] = bb.lo[1]; b[1] = bb.hi[1] } else b[1] = a[1] + toolOpt.selHeight - 1
    }
    return { a, b }
  }

  function boxCorners (d) {
    const a = d.start.slice(); const b = d.end.slice()
    if (!d.free && toolId === 'box') b[1] = a[1] + toolOpt.boxHeight - 1
    return E.boxOf(a, b)
  }

  // ghost cells for the tool being dragged (null = draw it as a wireframe box)
  function previewCells (d) {
    d.box = null
    if (toolId === 'circle') return E.circleCells(d.start, d.radius, { filled: toolOpt.circleFilled })
    if (toolId === 'line') return E.lineCells(d.start, d.end)
    if (toolId === 'sphere') return E.sphereCells(d.start, d.radius, { hollow: toolOpt.sphereHollow, dome: toolOpt.dome })
    if (toolId === 'cylinder') return E.cylinderCells(d.start, d.radius, toolOpt.cylHeight, { hollow: toolOpt.cylHollow })
    if (toolId === 'box') {
      const r = boxCorners(d)
      if (E.volume(r) <= 40000) {
        const cells = []; const { lo, hi } = r
        for (let x = lo[0]; x <= hi[0]; x++) {
          for (let z = lo[2]; z <= hi[2]; z++) {
            const side = x === lo[0] || x === hi[0] || z === lo[2] || z === hi[2]
            for (let y = lo[1]; y <= hi[1]; y++) {
              if (toolOpt.boxStyle === 'walls' && !side) continue
              if (toolOpt.boxStyle === 'hollow' && !side && y !== lo[1] && y !== hi[1]) continue
              cells.push([x, y, z])
            }
          }
        }
        return cells
      }
      d.box = r; return null
    }
    return null
  }

  function pasteAt (c) { return [c[0] - Math.floor((clip.size[0] - 1) / 2), c[1], c[2] - Math.floor((clip.size[2] - 1) / 2)] }

  function updatePreview () {
    const previous = preview
    preview = null
    try {
      if (drag && !drag.stroke) {
        if (toolId === 'select') { preview = { box: selBoxPreview() } } else {
          const b = hand()
          const round = ['circle', 'sphere', 'cylinder'].includes(toolId)
          const sig = JSON.stringify([toolId, drag.start, round ? drag.radius : drag.end, drag.free, b, toolOpt])
          if (previous?.sig === sig) { preview = previous; return }
          const r = drag.radius
          const sphere = toolId === 'sphere'
          const height = sphere ? r + 1 : toolOpt.cylHeight
          if ((sphere || toolId === 'cylinder') && (2 * r + 1) ** 2 * height > 24000) {
            const [x, y, z] = drag.start
            preview = { sig, box: { lo: [x - r, sphere && !toolOpt.dome ? y - r : y, z - r], hi: [x + r, y + height - 1, z + r] } }
            return
          }
          const cells = previewCells(drag)
          if (cells) preview = { cells: cells.map(c => [...c, b]), sig }
          else if (drag.box) preview = { box: drag.box, sig }
        }
      } else if (toolId === 'paste' && clip && hover && hover.place) {
        const at = pasteAt(hover.place)
        const sig = `paste|${at}|${clip.v}`
        if (previous?.sig === sig) { preview = previous; return }
        if (clip.cells.length <= 16000) preview = { cells: clip.cells.map(c => [c[0] + at[0], c[1] + at[1], c[2] + at[2], c[3]]), sig }
        preview = preview || {}
        preview.box = { lo: at, hi: [at[0] + clip.size[0] - 1, at[1] + clip.size[1] - 1, at[2] + clip.size[2] - 1] }
      }
    } catch (e) { preview = null }
  }
  const selBoxPreview = () => { const s = selBox(drag); return E.boxOf(s.a, s.b) }

  function turnClip () { if (!clip) return; clip = E.rotateClip(clip, 1); clip.v = (clip.v || 0) + 1; renderToolOpts(); updatePreview(); redraw() }
  function flipClipX () { if (!clip) return; clip = E.flipClip(clip, 'x'); clip.v = (clip.v || 0) + 1; updatePreview(); redraw() }

  // ------------------------------------------------------------------ mouse: 3D
  let space = false
  let activePointer = null
  function cancelGesture () {
    if (drag?.stroke) finishStroke()
    drag = orbit = pan2 = preview = hover = activePointer = null
    redraw()
  }
  window.addEventListener('blur', () => { space = false; cancelGesture() })
  for (const canvas of [glCanvas, cv2]) {
    const cancel = e => { if (activePointer === e.pointerId) cancelGesture() }
    canvas.addEventListener('pointercancel', cancel)
    canvas.addEventListener('lostpointercapture', cancel)
  }
  let orbit = null
  glCanvas.addEventListener('contextmenu', e => e.preventDefault())
  glCanvas.addEventListener('pointerdown', e => {
    if (!e.isPrimary || activePointer !== null) return
    activePointer = e.pointerId
    glCanvas.focus(); glCanvas.setPointerCapture(e.pointerId)
    const px = e.offsetX; const py = e.offsetY
    if (space || e.button === 2 || e.button === 1) { orbit = { x: e.clientX, y: e.clientY, pan: space || e.button === 1 || e.shiftKey, moved: 0, button: e.button }; return }
    if (e.button !== 0 || contextLost) return
    const t = target3d(px, py); t.view = '3d'; toolDown(t, e)
  })
  glCanvas.addEventListener('pointermove', e => {
    if (!e.isPrimary || (activePointer !== null && activePointer !== e.pointerId)) return
    const px = e.offsetX; const py = e.offsetY
    if (orbit) {
      const dx = e.clientX - orbit.x; const dy = e.clientY - orbit.y; orbit.x = e.clientX; orbit.y = e.clientY; orbit.moved += Math.abs(dx) + Math.abs(dy)
      if (orbit.pan) {
        const { r, u } = camBasis(); const k = cam.dist * 0.0018
        for (let i = 0; i < 3; i++) cam.target[i] += (-r[i] * dx + u[i] * dy) * k
      } else { cam.yaw -= dx * 0.008; cam.pitch = clamp(cam.pitch + dy * 0.008, -1.45, 1.53) }
      redraw(); return
    }
    const t = target3d(px, py); t.view = '3d'
    hover = t
    if (drag) toolMove(t, e, px, py)
    else if (toolId === 'paste') updatePreview()
    redraw()
  })
  glCanvas.addEventListener('pointerup', e => {
    if (activePointer !== e.pointerId) return
    activePointer = null
    if (orbit) {
      // a right click without dragging picks the block
      if (orbit.button === 2 && orbit.moved < 4) { const t = target3d(e.offsetX, e.offsetY); if (t.hit) { holdBlock(world.get(...t.hit)); toast(`Holding ${B.label(hand())}`) } }
      orbit = null; return
    }
    toolUp()
  })
  glCanvas.addEventListener('pointerleave', () => { if (!drag) { hover = null; if (toolId === 'paste') preview = null; redraw() } })
  glCanvas.addEventListener('wheel', e => {
    e.preventDefault()
    cam.dist = clamp(cam.dist * Math.exp(e.deltaY * 0.0012), 3, 900); redraw()
  }, { passive: false })

  // ------------------------------------------------------------------ mouse: layer view
  let pan2 = null
  cv2.addEventListener('contextmenu', e => e.preventDefault())
  cv2.addEventListener('pointerdown', e => {
    if (!e.isPrimary || activePointer !== null) return
    activePointer = e.pointerId
    cv2.focus(); cv2.setPointerCapture(e.pointerId)
    if (space || e.button === 2 || e.button === 1) { pan2 = { x: e.clientX, y: e.clientY, moved: 0, button: e.button }; return }
    if (e.button !== 0) return
    toolDown(target2d(e.offsetX, e.offsetY), e)
  })
  cv2.addEventListener('pointermove', e => {
    if (!e.isPrimary || (activePointer !== null && activePointer !== e.pointerId)) return
    if (pan2) { const dx = e.clientX - pan2.x; const dy = e.clientY - pan2.y; pan2.x = e.clientX; pan2.y = e.clientY; pan2.moved += Math.abs(dx) + Math.abs(dy); top.cx -= dx / top.zoom; top.cz -= dy / top.zoom; redraw(); return }
    const t = target2d(e.offsetX, e.offsetY); hover = t
    if (drag) toolMove(t, e)
    else if (toolId === 'paste') updatePreview()
    redraw()
  })
  cv2.addEventListener('pointerup', e => {
    if (activePointer !== e.pointerId) return
    activePointer = null
    if (pan2) { if (pan2.button === 2 && pan2.moved < 4) { const t = target2d(e.offsetX, e.offsetY); if (t.hit) { holdBlock(world.get(...t.hit)); toast(`Holding ${B.label(hand())}`) } } pan2 = null; return }
    toolUp()
  })
  cv2.addEventListener('pointerleave', () => { if (!drag) { hover = null; if (toolId === 'paste') preview = null; redraw() } })
  cv2.addEventListener('wheel', e => {
    e.preventDefault()
    const before = cellAtF(e.offsetX, e.offsetY)
    top.zoom = clamp(top.zoom * Math.exp(-e.deltaY * 0.0015), 3, 80)
    const after = cellAtF(e.offsetX, e.offsetY)
    top.cx += before[0] - after[0]; top.cz += before[1] - after[1]; redraw()
  }, { passive: false })
  const cellAtF = (px, py) => [(px - cv2.clientWidth / 2) / top.zoom + top.cx, (py - cv2.clientHeight / 2) / top.zoom + top.cz]

  // ------------------------------------------------------------------ view, layer
  function setView (v) {
    if (!gl) v = 'layer'
    cancelGesture()
    viewMode = v
    document.querySelectorAll('[data-view]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.view === v)))
    $('pane3d').classList.toggle('hidden', v === 'layer'); $('pane2d').classList.toggle('hidden', v === '3d')
    $('canvases').classList.toggle('both', v === 'both')
    hover = null; redraw()
  }
  document.querySelectorAll('[data-view]').forEach(b => b.addEventListener('click', () => setView(b.dataset.view)))
  function setLayer (y) {
    y = clamp(Math.round(Number(y) || 0), E.LIMIT.min[1], E.LIMIT.max[1])
    if (y === layer && $('layerNum').value === String(y)) return
    cancelGesture()
    layer = y
    $('layerNum').value = y
    const r = $('layerRange')
    if (y < Number(r.min)) r.min = y; if (y > Number(r.max)) r.max = y
    r.value = y
    if (hideAbove) world.dirty.add('all')
    hover = null; redraw()
  }
  $('layerRange').addEventListener('input', e => setLayer(e.target.value))
  $('layerNum').addEventListener('change', e => setLayer(e.target.value))
  $('layerUp').onclick = () => setLayer(layer + 1); $('layerDown').onclick = () => setLayer(layer - 1)
  $('hideAbove').addEventListener('change', e => { hideAbove = e.target.checked; world.dirty.add('all'); redraw() })
  function focusBuild () {
    const bb = world.bounds()
    if (!bb) { cam.target = [0.5, layer, 0.5]; cam.dist = 26; top.cx = 0.5; top.cz = 0.5; redraw(); return }
    const c = [0, 1, 2].map(i => (bb.lo[i] + bb.hi[i] + 1) / 2)
    const size = Math.max(...[0, 1, 2].map(i => bb.hi[i] - bb.lo[i] + 1))
    cam.target = c; cam.dist = clamp(size * 1.6 + 6, 8, 900)
    top.cx = c[0]; top.cz = c[2]
    const w = Math.max(1, cv2.clientWidth || 600); const h = Math.max(1, cv2.clientHeight || 500)
    top.zoom = clamp(Math.min(w / (bb.hi[0] - bb.lo[0] + 4), h / (bb.hi[2] - bb.lo[2] + 4)), 3, 48)
    redraw()
  }
  function zoom (factor) {
    if (viewMode !== 'layer') cam.dist = clamp(cam.dist / factor, 3, 900)
    if (viewMode !== '3d') top.zoom = clamp(top.zoom * factor, 3, 80)
    hover = null; updatePreview(); redraw()
  }
  $('zoomIn').onclick = () => zoom(1.25)
  $('zoomOut').onclick = () => zoom(0.8)
  $('resetCam').onclick = () => {
    cam.yaw = Math.PI / 4; cam.pitch = 0.6; top.zoom = 26
    focusBuild()
  }
  $('focusBtn').onclick = focusBuild
  $('keysBtn').onclick = () => $('keysDlg').showModal()

  // ------------------------------------------------------------------ selection panel
  const SEL_IDS = ['s1x', 's1y', 's1z', 's2x', 's2y', 's2z']
  function syncSel () {
    SEL_IDS.forEach((id, i) => { $(id).value = sel ? (i < 3 ? sel.a[i] : sel.b[i - 3]) : '' })
    if (sel) { const r = E.boxOf(sel.a, sel.b); $('selSize').textContent = `${r.hi[0] - r.lo[0] + 1} × ${r.hi[1] - r.lo[1] + 1} × ${r.hi[2] - r.lo[2] + 1} (wide × tall × long)` } else $('selSize').textContent = 'none'
    redraw()
  }
  SEL_IDS.forEach(id => $(id).addEventListener('change', () => {
    const v = SEL_IDS.map(i => parseInt($(i).value, 10))
    if (v.every(Number.isFinite)) { sel = { a: v.slice(0, 3), b: v.slice(3) }; syncSel() }
  }))
  function needSel () { if (!sel) { toast('Select an area first: press S and drag over it', true); return null } return sel }
  $('selAll').onclick = () => { const bb = world.bounds(); if (!bb) return toast('The build is empty'); sel = { a: bb.lo, b: bb.hi }; syncSel() }
  $('selNone').onclick = () => { sel = null; syncSel() }
  $('selGrowUp').onclick = () => { if (!needSel()) return; if (sel.b[1] >= sel.a[1]) sel.b[1]++; else sel.a[1]++; syncSel() }
  const selOp = (fn, msg) => () => {
    if (!needSel()) return
    const n = tryOp(() => fn(sel.a, sel.b))
    if (n == null) return
    changed()
    if (msg) toast(msg(n))
  }
  $('opFill').onclick = selOp((a, b) => E.box(world, a, b, hand()), n => `Filled with ${B.label(hand())} (${fmt(n)} changed)`)
  $('opClear').onclick = selOp((a, b) => E.clearBox(world, a, b), n => `Removed ${fmt(n)} blocks`)
  $('opWalls').onclick = selOp((a, b) => E.box(world, a, b, hand(), { walls: true }), n => `Walls: ${fmt(n)} blocks`)
  $('opOutline').onclick = selOp((a, b) => E.box(world, a, b, hand(), { hollow: true }), n => `Shell: ${fmt(n)} blocks`)
  $('opHollow').onclick = selOp((a, b) => E.hollow(world, a, b, id => !B.look(id).see), n => n ? `Emptied ${fmt(n)} blocks inside` : 'Nothing solid to hollow out')
  $('opReplace').onclick = selOp((a, b) => { const f = $('replaceFrom').value; return E.replace(world, a, b, f === '' ? null : f, hand()) }, n => `Replaced ${fmt(n)} blocks`)
  function copySel (cut) {
    if (!needSel()) return
    const c = tryOp(() => E.copy(world, sel.a, sel.b)); if (!c) return
    if (!c.cells.length) return toast('Nothing to copy there, the selection is empty', true)
    clip = c; R.ghostSig = ''; preview = null
    if (cut) { E.clearBox(world, sel.a, sel.b); changed() }
    toast(`${cut ? 'Cut' : 'Copied'} ${fmt(c.cells.length)} blocks. Press V to paste.`)
  }
  $('opCopy').onclick = () => copySel(false); $('opCut').onclick = () => copySel(true)
  $('opPaste').onclick = () => setTool('paste')
  const inPlace = (fn, label) => () => { if (!needSel()) return; const r = tryOp(() => E.transformInPlace(world, sel.a, sel.b, fn, label)); if (r) { sel = { a: r.lo, b: r.hi }; syncSel(); changed() } }
  $('opTurn').onclick = inPlace(c => E.rotateClip(c, 1), 'Turn')
  $('opFlipX').onclick = inPlace(c => E.flipClip(c, 'x'), 'Mirror')
  $('opFlipZ').onclick = inPlace(c => E.flipClip(c, 'z'), 'Mirror')
  document.querySelectorAll('[data-dir]').forEach(b => b.addEventListener('click', () => {
    if (!needSel()) return
    const dir = b.dataset.dir.split(',').map(Number); const n = clamp(parseInt($('moveN').value, 10) || 1, 1, 256); const what = $('moveWhat').value
    const d = dir.map(v => v * n)
    if (what === 'shift') { sel = { a: sel.a.map((v, i) => v + d[i]), b: sel.b.map((v, i) => v + d[i]) }; syncSel(); return }
    if (what === 'move') { if (tryOp(() => E.move(world, sel.a, sel.b, d)) != null) { sel = { a: sel.a.map((v, i) => v + d[i]), b: sel.b.map((v, i) => v + d[i]) }; syncSel(); changed() } return }
    if (tryOp(() => E.stack(world, sel.a, sel.b, dir, n)) != null) { changed(); toast(`Repeated ${n} time${n === 1 ? '' : 's'}`) }
  }))
  $('moveWhat').addEventListener('change', () => { $('moveHint').textContent = { move: 'Pick a direction to move the selected blocks.', stack: 'Pick a direction: copies of the selection are put next to it, like //stack.', shift: 'Pick a direction to slide the selection box (the blocks stay).' }[$('moveWhat').value] })

  // ------------------------------------------------------------------ after every change
  let statsTimer = null
  let replaceChosen = false
  $('replaceFrom').addEventListener('change', () => { replaceChosen = true })
  // Enter in a small number box hands the keys back to the editor
  document.querySelectorAll('.vbar input, .xyz input').forEach(i => i.addEventListener('keydown', e => { if (e.key === 'Enter') { i.dispatchEvent(new Event('change')); i.blur() } }))
  function changed (quick) {
    updateUndo(); redraw(); scheduleSave()
    clearTimeout(statsTimer); statsTimer = setTimeout(updateStats, quick ? 400 : 60)
  }
  function updateStats () {
    const bb = world.bounds(); const mats = world.materials()
    $('stBlocks').textContent = fmt(world.count)
    $('stSize').textContent = bb ? [0, 1, 2].map(i => bb.hi[i] - bb.lo[i] + 1).join(' × ') : '–'
    $('mats').innerHTML = mats.slice(0, 80).map(([id, n]) => `<li><img src="${iconURL(id)}" alt="" width="16" height="18" style="image-rendering:pixelated"><span>${esc(B.label(id))}</span><em>${fmt(n)}</em></li>`).join('')
    const cur = $('replaceFrom').value
    $('replaceFrom').innerHTML = '<option value="*">any block</option><option value="">empty space</option>' + mats.map(([id]) => `<option value="${esc(id)}">${esc(B.label(id))}</option>`).join('')
    if (replaceChosen && [...$('replaceFrom').options].some(o => o.value === cur)) $('replaceFrom').value = cur
    else if (mats.length) $('replaceFrom').value = mats[0][0]
    renderExtraPalette(mats)
    $('buildHint').textContent = world.count ? `${fmt(world.count)} blocks, straight to the bots.` : 'Place some blocks first.'
    $('buildNow').disabled = !world.count
  }
  function updateUndo () {
    const u = world.undoStack[world.undoStack.length - 1]; const r = world.redoStack[world.redoStack.length - 1]
    $('undoBtn').disabled = !u; $('redoBtn').disabled = !r
    $('undoBtn').title = u ? `Undo ${u.label} (Ctrl+Z)` : 'Nothing to undo'; $('redoBtn').title = r ? `Redo ${r.label} (Ctrl+Y)` : 'Nothing to redo'
  }
  function undo () { const l = world.undo(); if (l) { toast(`Undid: ${l}`); changed() } }
  function redo () { const l = world.redo(); if (l) { toast(`Redid: ${l}`); changed() } }
  $('undoBtn').onclick = undo; $('redoBtn').onclick = redo

  // ------------------------------------------------------------------ keys
  document.addEventListener('keydown', e => {
    if (e.target.closest('input, select, textarea') || document.querySelector('dialog[open]')) return
    const k = e.key; const ctrl = e.ctrlKey || e.metaKey
    if (k === ' ' && !e.target.closest('button')) { e.preventDefault(); space = true; return }
    if (drag && k === 'Escape') { cancelGesture(); return }
    if (drag && k !== 'Shift') cancelGesture()
    if (ctrl) {
      const l = k.toLowerCase()
      if (l === 'z' && !e.shiftKey) { e.preventDefault(); undo() } else if (l === 'y' || (l === 'z' && e.shiftKey)) { e.preventDefault(); redo() } else if (l === 'c') { e.preventDefault(); copySel(false) } else if (l === 'x') { e.preventDefault(); copySel(true) } else if (l === 'v') { e.preventDefault(); setTool('paste') } else if (l === 'a') { e.preventDefault(); $('selAll').click() } else if (l === 's') { e.preventDefault(); saveProject() }
      return
    }
    if (k === '/') { e.preventDefault(); showPanel('blocks'); $('blockSearch').select(); return }
    if (k === '+' || k === '=') { zoom(1.25); return }
    if (k === '-') { zoom(0.8); return }
    if (/^[1-9]$/.test(k)) { setSlot(Number(k) - 1); return }
    if (toolId === 'paste' && (k === 'r' || k === 'R')) { turnClip(); return }
    if (toolId === 'paste' && (k === 'm' || k === 'M')) { flipClipX(); return }
    const t = TOOLS.find(x => x.key === k.toUpperCase())
    if (t && !e.altKey) { setTool(t.id); return }
    if (k === 'Escape') { if (toolId === 'paste') setTool(prevTool); else { sel = null; syncSel() } redraw(); return }
    if (k === 'Delete' || k === 'Backspace') { e.preventDefault(); $('opClear').click(); return }
    if (k === '[' || k === 'PageDown') { setLayer(layer - 1); return }
    if (k === ']' || k === 'PageUp') { setLayer(layer + 1); return }
    if (k === 'h' || k === 'H') { $('hideAbove').checked = !hideAbove; $('hideAbove').dispatchEvent(new Event('change')); return }
    if (k === 'f' || k === 'F') { focusBuild(); return }
    if (k === 'Tab' && e.target.matches('canvas, body')) { e.preventDefault(); setView({ '3d': 'layer', layer: 'both', both: '3d' }[viewMode]); return }
    if (k === '?') { $('keysDlg').showModal(); return }
    if (k.startsWith('Arrow')) {
      e.preventDefault()
      const step = e.shiftKey ? 8 : 2
      if (viewMode === 'layer') { top.cx += k === 'ArrowLeft' ? -step : k === 'ArrowRight' ? step : 0; top.cz += k === 'ArrowUp' ? -step : k === 'ArrowDown' ? step : 0 } else {
        const f = [-Math.sin(cam.yaw), 0, -Math.cos(cam.yaw)]; const r = [Math.cos(cam.yaw), 0, -Math.sin(cam.yaw)]
        const fw = k === 'ArrowUp' ? 1 : k === 'ArrowDown' ? -1 : 0; const rt = k === 'ArrowRight' ? 1 : k === 'ArrowLeft' ? -1 : 0
        for (let i = 0; i < 3; i++) cam.target[i] += (f[i] * fw + r[i] * rt) * step
      }
      redraw()
    }
  })
  // keep the drag going when Shift is pressed or let go mid-drag
  document.addEventListener('keyup', e => { if (e.key === ' ') space = false; if (e.key === 'Shift' && drag) redraw() })
  window.addEventListener('resize', redraw)
  new ResizeObserver(redraw).observe($('canvases'))

  // ------------------------------------------------------------------ save, open, export
  const projName = () => ($('projName').value.trim() || 'My build').slice(0, 60)
  const fileBase = () => projName().replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '-').toLowerCase() || 'build'
  function download (data, name, type) {
    const url = URL.createObjectURL(new Blob([data], { type }))
    const a = document.createElement('a'); a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 2000)
  }
  const editorMeta = () => ({ editor: { app: 'Block Builder editor', version: 1, hotbar: hotbar.slice(), slot, layer } })
  // project = keeps the editor's own coordinates; export = moved so the corner is 0,0,0
  function projectDoc () {
    const bb = world.bounds()
    const doc = E.toBlueprint(world, projName(), editorMeta())
    if (bb) {
      doc.editor.offset = bb.lo
      for (const e of doc.blocks) { if (e.from) { e.from = e.from.map((v, i) => v + bb.lo[i]); e.to = e.to.map((v, i) => v + bb.lo[i]) } else { e.x += bb.lo[0]; e.y += bb.lo[1]; e.z += bb.lo[2] } }
    }
    return doc
  }
  function saveProject () { download(JSON.stringify(projectDoc()), `${fileBase()}.json`, 'application/json'); toast('Saved. Open it here again any time (it also works as a build file for the bots).') }
  $('saveBtn').onclick = saveProject
  $('exportJson').onclick = () => {
    if (!world.count) return toast('Place some blocks first', true)
    download(JSON.stringify(E.toBlueprint(world, projName()), null, 1), `${fileBase()}.json`, 'application/json')
    toast('Exported. Its bottom north-west corner is 0 0 0: that corner goes at --origin.')
  }
  $('exportSchem').onclick = async () => {
    if (!world.count) return toast('Place some blocks first', true)
    try {
      const raw = E.toSchemNbt(world)
      const gz = await new Response(new Blob([raw]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer()
      download(gz, `${fileBase()}.schem`, 'application/octet-stream')
      toast('Exported a .schem (works with WorldEdit, Litematica and the bots)')
    } catch (e) { toast('Could not make the schematic: ' + e.message, true) }
  }
  $('newBtn').onclick = async () => {
    if (world.count && !(await confirmDlg('Start a new build?', 'The current build is cleared. Save it first if you want to keep it.', 'Clear it'))) return
    world.clear(); sel = null; clip = null; setTool('place'); syncSel(); $('projName').value = 'My build'; setLayer(0); focusBuild(); changed()
  }
  function confirmDlg (title, text, ok) {
    $('confirmTitle').textContent = title; $('confirmText').textContent = text; $('confirmOk').textContent = ok
    const d = $('confirmDlg'); d.returnValue = ''
    return new Promise(resolve => { d.onclose = () => resolve(d.returnValue === 'ok'); d.showModal() })
  }
  $('openBtn').onclick = () => $('openFile').click()
  $('openFile').addEventListener('change', e => { const f = e.target.files[0]; e.target.value = ''; if (f) openFile(f) })
  window.addEventListener('dragover', e => e.preventDefault())
  window.addEventListener('drop', e => { e.preventDefault(); const f = e.dataTransfer.files[0]; if (f) openFile(f) })
  async function openFile (f) {
    const ext = (f.name.match(/\.[^.]+$/) || [''])[0].toLowerCase()
    if (!['.json', '.schem', '.litematic', '.schematic'].includes(ext)) return toast('Open a .json build file or a .schem, .litematic or .schematic', true)
    if (world.count && !(await confirmDlg(`Open ${f.name}?`, 'It replaces what\'s in the editor now. Save first if you want to keep it.', 'Open it'))) return
    try {
      toast(`Opening ${f.name}…`)
      let meta = null
      if (ext === '.json') {
        const doc = JSON.parse(await f.text())
        const tmp = new E.World(); meta = E.loadBlueprint(tmp, doc)
        replaceWorld(tmp)
      } else {
        // schematics are read by the server (the same reader the bots use)
        const up = await fetch('/api/upload?name=' + encodeURIComponent(f.name), { method: 'POST', body: f })
        const uj = await up.json(); if (!up.ok) throw new Error(uj.error)
        const r = await fetch('/api/blueprint?id=' + uj.id); const packed = await r.json(); if (!r.ok) throw new Error(packed.error)
        const tmp = new E.World(); E.loadPacked(tmp, packed); replaceWorld(tmp)
      }
      $('projName').value = (meta && meta.name) || f.name.replace(/\.[^.]+$/, '')
      if (meta && meta.editor && Array.isArray(meta.editor.hotbar)) meta.editor.hotbar.slice(0, 9).forEach((h, i) => { if (typeof h === 'string') hotbar[i] = h })
      renderHotbar(); setTool('place'); sel = null; syncSel()
      const bb = world.bounds(); setLayer(bb ? bb.lo[1] : 0)
      focusBuild(); changed(); toast(`Opened ${f.name}: ${fmt(world.count)} blocks`)
    } catch (e) { toast(`Couldn't open ${f.name}: ${e.message}`, true) }
  }
  // swap in another world's blocks as one undoable step
  function replaceWorld (src) {
    world.edit('Open', w => { const old = []; w.forEach((x, y, z) => old.push([x, y, z])); for (const [x, y, z] of old) w.set(x, y, z, null); src.forEach((x, y, z, b) => w.set(x, y, z, b)) })
  }

  // keep the work in this browser
  let saveTimer = null
  function scheduleSave () { clearTimeout(saveTimer); saveTimer = setTimeout(saveLocal, 900) }
  function saveLocal () {
    try {
      if (world.count > 400000) { $('savedNote').textContent = 'Too big to keep in the browser: use Save'; return }
      localStorage.setItem(STORE, JSON.stringify({ name: projName(), doc: projectDoc(), hotbar, slot, layer, cam, view: viewMode }))
      $('savedNote').textContent = 'Kept in this browser'
    } catch (e) { $('savedNote').textContent = 'Couldn\'t keep it in the browser: use Save' }
  }
  $('projName').addEventListener('input', scheduleSave)
  function loadLocal () {
    try {
      const s = JSON.parse(localStorage.getItem(STORE) || 'null'); if (!s) return false
      E.loadBlueprint(world, s.doc); world.undoStack.length = 0
      $('projName').value = s.name || 'My build'
      if (Array.isArray(s.hotbar)) s.hotbar.slice(0, 9).forEach((h, i) => { if (typeof h === 'string') hotbar[i] = h })
      slot = clamp(s.slot | 0, 0, 8)
      if (s.cam && Array.isArray(s.cam.target)) Object.assign(cam, { target: s.cam.target, yaw: +s.cam.yaw || cam.yaw, pitch: +s.cam.pitch || cam.pitch, dist: +s.cam.dist || cam.dist })
      setLayer(s.layer | 0)
      if (['3d', 'layer', 'both'].includes(s.view)) setView(s.view)
      return true
    } catch { return false }
  }

  // ------------------------------------------------------------------ build it now
  const settings = () => { try { return JSON.parse(localStorage.getItem(SETTINGS) || '{}') || {} } catch { return {} } }
  const bmode = () => document.querySelector('input[name=bmode]:checked').value
  let defaults = {}
  fetch('/api/defaults').then(r => r.json()).then(d => { defaults = d || {} }).catch(() => {})
  function fillBuildForm () {
    const s = settings()
    const set = (id, v) => { if (v != null && v !== '') $(id).value = v }
    set('bx', s.ox); set('by', s.oy); set('bz', s.oz); set('bHost', s.host); set('bPort', s.port); set('bVersion', s.version)
    set('bOwner', s.owner); set('bChests', s.chests); set('bBots', s.bots); set('bPlayer', s.playerName)
    $('bPlayerChk').checked = !!s.playerChk
    if (['command', 'place', 'survival'].includes(s.mode)) document.querySelector(`input[name=bmode][value=${s.mode}]`).checked = true
    for (const [id, k] of [['bHost', 'host'], ['bPort', 'port'], ['bVersion', 'version']]) if (defaults[k]) $(id).placeholder = String(defaults[k])
    $('bCfg').textContent = Object.keys(defaults).length ? 'Empty boxes use your saved settings (mcbuild.config.json).' : ''
    updateBuildForm()
  }
  function updateBuildForm () {
    const m = bmode()
    $('bSurv').classList.toggle('hidden', m !== 'survival'); $('bBotsRow').classList.toggle('hidden', m === 'command')
    $('bPlayer').classList.toggle('hidden', !$('bPlayerChk').checked)
    document.querySelector('.trio').style.opacity = $('bPlayerChk').checked ? 0.4 : 1
    if (m === 'survival') {
      const mats = world.materials()
      $('bMats').innerHTML = `<b>Put these in the chests:</b> ${mats.slice(0, 12).map(([id, n]) => `${fmt(n)} ${esc(B.label(id).toLowerCase())}`).join(', ')}${mats.length > 12 ? `, and ${mats.length - 12} more kinds` : ''}. Plus some dirt for the pillars it stands on.`
    }
  }
  document.querySelectorAll('input[name=bmode]').forEach(r => r.addEventListener('change', updateBuildForm))
  $('bPlayerChk').addEventListener('change', updateBuildForm)
  function buildOpts () {
    const v = id => $(id).value.trim()
    const origin = $('bPlayerChk').checked ? (v('bPlayer') ? '@' + v('bPlayer').replace(/^@/, '') : '') : (['bx', 'by', 'bz'].every(id => v(id) !== '') ? [v('bx'), v('by'), v('bz')].join(',') : '')
    const m = bmode()
    const o = { action: 'build', origin, mode: m, host: v('bHost'), port: v('bPort'), version: v('bVersion'), bots: m === 'command' ? '1' : String(clamp(parseInt(v('bBots'), 10) || 1, 1, 8)) }
    if (m === 'survival') { o.owner = v('bOwner'); o.chests = v('bChests') }
    return o
  }
  function rememberSettings () {
    const s = settings(); const v = id => $(id).value.trim()
    Object.assign(s, { ox: v('bx'), oy: v('by'), oz: v('bz'), host: v('bHost'), port: v('bPort'), version: v('bVersion'), owner: v('bOwner'), chests: v('bChests'), bots: v('bBots'), playerName: v('bPlayer'), playerChk: $('bPlayerChk').checked, mode: bmode() })
    if (s.chests) s.chestMode = 'list'
    try { localStorage.setItem(SETTINGS, JSON.stringify(s)) } catch {}
  }
  function checkBuild (o) {
    if (!o.origin) return $('bPlayerChk').checked ? 'Type the player\'s name.' : 'Type the X, Y and Z of where it goes (press F3 in the game to see where you stand).'
    if (!/^-?\d+,-?\d+,-?\d+$/.test(o.origin) && !/^@\w{1,16}$/.test(o.origin)) return 'The position needs whole numbers, and a player name only letters, digits and _.'
    if (o.port && !/^\d+$/.test(o.port)) return 'The port is a number, like 25565.'
    if (o.mode === 'survival' && o.owner && !/^\w{1,16}$/.test(o.owner)) return 'Your Minecraft name only has letters, digits and _.'
    if (o.mode === 'survival' && o.chests && !/^\s*(-?\d+[\s,]+-?\d+[\s,]+-?\d+\s*;?\s*)+$/.test(o.chests)) return 'Chest positions look like 100 64 200; 104 64 200'
    return ''
  }
  async function postJson (url, body) {
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    const j = await r.json().catch(() => ({}))
    if (!r.ok) throw new Error(j.error || r.statusText)
    return j
  }
  // hands the build to the server, which keeps it with the other uploads
  async function sendDesign () { return postJson('/api/design', { name: projName(), build: E.toBlueprint(world, projName()) }) }

  $('buildNow').onclick = () => {
    if (!world.count) return
    const bb = world.bounds()
    $('buildLead').textContent = `${fmt(world.count)} blocks, ${[0, 1, 2].map(i => bb.hi[i] - bb.lo[i] + 1).join(' × ')} (wide × tall × long).`
    $('buildErr').textContent = ''
    showRun(false); fillBuildForm(); $('buildDlg').showModal()
  }
  $('buildCancel').onclick = () => $('buildDlg').close()
  $('buildOpenPage').onclick = async () => {
    rememberSettings()
    try { const d = await sendDesign(); window.open(`/?file=${d.id}`, '_blank'); $('buildDlg').close() } catch (e) { $('buildErr').textContent = e.message }
  }
  $('buildForm').addEventListener('submit', async e => {
    e.preventDefault()
    if (!$('buildRun').classList.contains('hidden')) return
    const o = buildOpts(); const bad = checkBuild(o)
    $('buildErr').textContent = bad
    if (bad) return
    rememberSettings()
    $('buildGo').disabled = true
    try {
      const d = await sendDesign()
      watchRun()
      await postJson('/api/run', { ...o, fileId: d.id })
      showRun(true)
    } catch (err) {
      $('buildErr').textContent = /already in progress/.test(err.message) ? 'The bots are busy with another build. Stop it on the build page first.' : err.message
    } finally { $('buildGo').disabled = false }
  })
  function showRun (on) {
    $('buildSetup').classList.toggle('hidden', on); $('buildRun').classList.toggle('hidden', !on)
    $('buildGo').classList.toggle('hidden', on); $('buildStop').classList.toggle('hidden', !on)
    $('buildOpenPage').textContent = on ? 'Watch on the build page' : 'Open in build page'
    if (on) { $('runState').textContent = 'Joining the server…'; $('runState').className = 'runstate'; $('runBar').classList.add('indet'); $('runFill').style.width = '0'; $('runLog').textContent = '' }
  }
  $('buildStop').onclick = async () => { $('runState').textContent = 'Stopping (it saves its progress)…'; try { await postJson('/api/stop', {}) } catch {} }
  // percent done from the CLI's progress lines (the same lines the build page reads)
  function progressOf (raw) {
    const line = raw.replace(/^\[\w{1,16}\] /, '')
    let m
    if ((m = /^\s*\[\d+\/\d+\] ([\d.]+)%/.exec(line))) return Number(m[1])
    if ((m = /^Progress: (\d+)\/(\d+) blocks/.exec(line)) || (m = /^Placed (\d+)\/(\d+) blocks/.exec(line)) || (m = /pass \d+: (\d+)\/(\d+)/.exec(line))) return Math.min(99, 100 * m[1] / Math.max(1, m[2]))
    if (/^Done!/.test(line)) return 100
    return null
  }
  let es = null
  function watchRun () {
    if (es) es.close()
    es = new EventSource('/api/events')
    let pend = ''; const lines = []
    es.onmessage = ev => {
      const m = JSON.parse(ev.data)
      if (m.type === 'reset') { lines.length = 0 }
      if (m.type === 'out') {
        pend += m.text
        let i
        while ((i = pend.search(/[\r\n]/)) >= 0) {
          const line = pend.slice(0, i).trim(); pend = pend.slice(i + 1)
          if (!line) continue
          lines.push(line); if (lines.length > 200) lines.shift()
          const pc = progressOf(line)
          if (pc != null) { const p = clamp(pc, 0, 100); $('runBar').classList.remove('indet'); $('runFill').style.width = `calc((100% - 4px) * ${p / 100})`; $('runState').textContent = `Building… ${Math.floor(p)}%` } else if (/^(\[\w+\] )?Joined, Minecraft/.test(line) && /Joining/.test($('runState').textContent)) $('runState').textContent = 'Joined. Building…'
        }
        // a friendly look at what it's doing, without the raw console
        const last = lines.filter(l => !/^\$ /.test(l)).slice(-3)
        $('runLog').textContent = last.join('\n')
      }
      if (m.type === 'exit') {
        $('runBar').classList.remove('indet')
        const ok = m.status === 'done'
        $('runState').textContent = ok ? `Done! Built in ${m.seconds}s` : m.status === 'stopped' ? 'Stopped. Build it again to carry on where it left off.' : 'It stopped with a problem'
        $('runState').className = 'runstate ' + (ok ? 'ok' : m.status === 'stopped' ? '' : 'bad')
        if (ok) $('runFill').style.width = 'calc(100% - 4px)'
        const errLine = lines.filter(l => /^Error:|error/i.test(l)).pop()
        if (!ok && errLine) $('runLog').textContent = errLine.replace(/^Error:\s*/, '')
        $('buildStop').classList.add('hidden')
        es.close(); es = null
      }
    }
  }

  // ------------------------------------------------------------------ start
  if (!gl) { setView('layer'); document.querySelectorAll('[data-view="3d"],[data-view="both"]').forEach(b => { b.disabled = true; b.title = 'This browser can\'t show 3D (WebGL2)' }) }
  localSheet.onload = () => {
    B.useLocalTextures()
    iconCache.clear(); texCanvas.clear()
    R.looks.clear(); R.ghostSig = ''
    world.dirty.add('all')
    renderHotbar(); renderPalette(); renderToolOpts(); updateStats(); redraw()
  }
  localSheet.src = '/local-blocks.png'
  new ResizeObserver(redraw).observe($('canvases'))
  const restored = loadLocal()
  renderHotbar(); renderPalette(); setTool('place'); syncSel(); updateUndo()
  if (!restored) focusBuild()
  setLayer(layer); changed()
  $('savedNote').textContent = restored ? 'Restored from this browser' : ''
  redraw()
  window.__editor = { world, E, cam, setTool, setLayer, get sel () { return sel }, set sel (v) { sel = v; syncSel() }, get clip () { return clip }, holdBlock, changed }
})()
