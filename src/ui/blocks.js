'use strict'
// The editor's block palette. To add a block, add one line to BLOCKS:
//
//   { id: 'mossy_cobblestone', name: 'Mossy cobblestone', tex: 'mossy' }
//
//   id    the Minecraft block id (what the bot places), lowercase, no "minecraft:"
//   name  what the editor shows
//   tex   a texture from TEXTURES below, or { top, side, bottom } to use different ones
//   see   true for blocks you can see through (glass, leaves): they don't hide the faces behind them
//
// A block with no texture of its own still works: it gets a plain colour picked from its id.
// Blocks in an opened file that aren't listed here show up under "In this build".
;(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./catalog'))
  else root.Blocks = factory(blockCatalog)
})(typeof self !== 'undefined' ? self : this, function (catalog) {
  const BLOCKS = [
    { id: 'oak_planks', name: 'Oak planks', tex: 'oakPlanks' },
    { id: 'oak_log', name: 'Oak log', tex: { top: 'oakLogTop', side: 'oakLog', bottom: 'oakLogTop' } },
    { id: 'spruce_planks', name: 'Spruce planks', tex: 'sprucePlanks' },
    { id: 'spruce_log', name: 'Spruce log', tex: { top: 'spruceLogTop', side: 'spruceLog', bottom: 'spruceLogTop' } },
    { id: 'cobblestone', name: 'Cobblestone', tex: 'cobblestone' },
    { id: 'stone', name: 'Stone', tex: 'stone' },
    { id: 'stone_bricks', name: 'Stone bricks', tex: 'stoneBricks' },
    { id: 'bricks', name: 'Bricks', tex: 'bricks' },
    { id: 'dirt', name: 'Dirt', tex: 'dirt' },
    { id: 'grass_block', name: 'Grass block', tex: { top: 'grassTop', side: 'grassSide', bottom: 'dirt' } },
    { id: 'sand', name: 'Sand', tex: 'sand' },
    { id: 'gravel', name: 'Gravel', tex: 'gravel' },
    { id: 'glass', name: 'Glass', tex: 'glass', see: true },
    { id: 'oak_leaves', name: 'Oak leaves', tex: 'leaves', see: true },
    { id: 'white_wool', name: 'White wool', tex: 'whiteWool' },
    { id: 'smooth_stone', name: 'Smooth stone', tex: 'smoothStone' }
  ]

  // ---- textures: 16x16 pixel grids made from a few rules, in the same style as the main page's art
  function rng (a) { return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296 } }
  const grid = fill => Array.from({ length: 16 }, (_, y) => Array.from({ length: 16 }, (_, x) => fill(x, y)))
  function blotch (base, tones, n, seed) {
    const r = rng(seed); const g = grid(() => base)
    for (let i = 0; i < n; i++) {
      const w = 1 + Math.floor(r() * 3); const h = 1 + Math.floor(r() * 2); const x0 = Math.floor(r() * 16); const y0 = Math.floor(r() * 16); const t = tones[Math.floor(r() * tones.length)]
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (x0 + x < 16 && y0 + y < 16) g[y0 + y][x0 + x] = t
    }
    return g
  }
  const planks = (light, mid, dark, grain) => grid((x, y) => {
    const board = Math.floor(y / 4); const line = y % 4 === 3; const joint = (x === (board % 2 ? 4 : 11)) && !line
    return line || joint ? dark : (y % 4 === 0 ? light : (x + board * 5) % 9 === 0 && y % 4 === 1 ? grain : mid)
  })
  const bark = (a, b, c, seed) => { const r = rng(seed); const cols = Array.from({ length: 16 }, () => r()); return grid((x, y) => { const v = (cols[x] + ((y * 7 + x * 3) % 5) / 10) % 1; return v < 0.33 ? a : v < 0.7 ? b : c }) }
  const rings = (outer, a, b) => grid((x, y) => {
    if (x === 0 || y === 0 || x === 15 || y === 15) return outer
    const d = Math.max(Math.abs(x - 7.5), Math.abs(y - 7.5))
    return Math.floor(d) % 2 ? a : b
  })
  const bricks = (mortar, tones, h = 4, w = 8) => grid((x, y) => {
    const row = Math.floor(y / h); const ox = (row % 2) * (w / 2); const bx = (x + ox) % w
    if (y % h === h - 1 || bx === w - 1) return mortar
    return tones[(Math.floor((x + ox) / w) * 7 + row * 3) % tones.length]
  })
  const TEXTURES = {
    oakPlanks: () => planks('#c49d65', '#b8905a', '#8c6a3c', '#a98048'),
    sprucePlanks: () => planks('#82603a', '#73532f', '#4f3820', '#664a2a'),
    oakLog: () => bark('#5e4a2e', '#6d5634', '#4a3a24', 5),
    oakLogTop: () => rings('#6d5634', '#b8905a', '#a07c4a'),
    spruceLog: () => bark('#3b2a17', '#4a3520', '#2e2112', 8),
    spruceLogTop: () => rings('#4a3520', '#73532f', '#62462a'),
    cobblestone: () => {
      const g = blotch('#7d7d7d', ['#6a6a6a', '#959595', '#5c5c5c', '#a3a3a3'], 46, 11)
      // dark cracks between the stones
      const cracks = [[0, 4], [1, 4], [2, 5], [3, 5], [4, 4], [5, 3], [6, 3], [7, 4], [8, 4], [9, 5], [10, 5], [11, 4], [12, 4], [13, 3], [14, 3], [15, 4], [4, 5], [4, 6], [4, 7], [5, 8], [5, 9], [11, 5], [11, 6], [12, 7], [12, 8], [0, 10], [1, 10], [2, 11], [3, 11], [4, 10], [5, 10], [6, 11], [7, 11], [8, 12], [9, 12], [10, 11], [11, 11], [12, 10], [13, 10], [14, 11], [15, 11], [8, 13], [8, 14], [8, 15], [2, 12], [2, 13], [14, 12], [14, 13]]
      for (const [x, y] of cracks) g[y][x] = '#4a4a4a'
      return g
    },
    stone: () => blotch('#858585', ['#7b7b7b', '#909090', '#767676'], 30, 7),
    smoothStone: () => grid((x, y) => (y === 0 || y === 15 || x === 0 || x === 15 ? '#8f8f8f' : (x + y * 3) % 11 === 0 ? '#a8a8a8' : '#9e9e9e')),
    stoneBricks: () => bricks('#5f5f5f', ['#7f7f7f', '#868686', '#7a7a7a'], 8, 16).map((row, y) => row.map((c, x) => (y % 8 === 0 && c !== '#5f5f5f' ? '#959595' : c))),
    bricks: () => bricks('#b9aea1', ['#96473a', '#a14f41', '#8c4034']),
    dirt: () => blotch('#8b5f3d', ['#7c5232', '#98694a', '#704a2c'], 30, 3),
    grassTop: () => blotch('#79b24b', ['#6fa642', '#84bc55', '#689c3c'], 26, 9),
    grassSide: () => {
      const d = blotch('#8b5f3d', ['#7c5232', '#98694a', '#704a2c'], 30, 4); const gr = blotch('#79b24b', ['#6fa642', '#84bc55', '#689c3c'], 16, 12); const r = rng(21)
      return d.map((row, y) => row.map((c, x) => (y < 3 || (y === 3 && r() < 0.7) || (y === 4 && r() < 0.3)) ? gr[y][x] : c))
    },
    sand: () => blotch('#dbcf9d', ['#d2c48e', '#e3d8aa', '#cbbd86'], 34, 13),
    gravel: () => blotch('#837d7b', ['#6e6866', '#9b9593', '#5d5755', '#a8a09c'], 60, 17),
    glass: () => grid((x, y) => {
      if (x === 0 || y === 0 || x === 15 || y === 15) return '#d7eef2'
      if ((x === 3 && y >= 3 && y <= 5) || (x === 4 && y === 2) || (x === 2 && y === 6) || (x === 11 && y === 11) || (x === 12 && y === 10)) return '#ffffff'
      return null // see-through
    }),
    leaves: () => { const r = rng(31); return grid(() => { const v = r(); return v < 0.18 ? null : v < 0.45 ? '#3f7d24' : v < 0.8 ? '#4f9a2e' : '#62b33a' }) },
    whiteWool: () => blotch('#e9ecec', ['#dcdfdf', '#f4f6f6', '#d2d6d6'], 40, 19)
  }

  // Unknown blocks: a plain colour from the id, with a little noise so faces read as blocks.
  function colourFor (id) {
    const name = id.replace(/\[.*/, '')
    const known = [[/glass/, '#b9dfe6'], [/wool|concrete|terracotta/, null], [/log|wood|stem/, '#6d5634'], [/plank|door|trapdoor|fence|stairs|slab|sign/, '#b8905a'], [/leaves/, '#4f9a2e'], [/stone|cobble|andesite|diorite|granite|deepslate|tuff/, '#858585'], [/brick/, '#9b4c3e'], [/sand/, '#dbcf9d'], [/dirt|mud|podzol/, '#8b5f3d'], [/grass|moss/, '#79b24b'], [/water/, '#3f76e4'], [/lava|magma/, '#e06a1b'], [/torch|lantern|glowstone|shroomlight/, '#f6c445'], [/iron/, '#d8d8d8'], [/gold/, '#f5d94a'], [/diamond/, '#5fe0d0'], [/quartz/, '#ece6df'], [/snow/, '#f6fafa'], [/ice/, '#9cc0f5']]
    const COLOURS = { white: '#e9ecec', orange: '#f07613', magenta: '#bd44b3', light_blue: '#3aafd9', yellow: '#f8c527', lime: '#70b919', pink: '#ed8dac', gray: '#3e4447', light_gray: '#8e8e86', cyan: '#158991', purple: '#792aac', blue: '#35399d', brown: '#724728', green: '#546d1b', red: '#a12722', black: '#141519' }
    for (const [re, c] of known) {
      if (!re.test(name)) continue
      if (c) return c
      const col = Object.keys(COLOURS).sort((a, b) => b.length - a.length).find(k => name.startsWith(k + '_'))
      if (col) return COLOURS[col]
    }
    let h = 0; for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) >>> 0
    return `hsl(${h % 360} 45% 55%)`
  }
  function plainTexture (colour, seed) {
    const r = rng(seed)
    return grid(() => { const v = r(); return v < 0.15 ? shade(colour, -0.1) : v > 0.88 ? shade(colour, 0.08) : colour })
  }
  // hex or hsl -> slightly darker/lighter hex (works on #rrggbb; hsl falls back to itself)
  function shade (c, k) {
    if (!/^#[0-9a-f]{6}$/i.test(c)) return c
    const n = parseInt(c.slice(1), 16)
    const f = v => Math.max(0, Math.min(255, Math.round(v + 255 * k)))
    return '#' + [n >> 16, (n >> 8) & 255, n & 255].map(f).map(v => v.toString(16).padStart(2, '0')).join('')
  }

  const byId = new Map(BLOCKS.map(b => [b.id, b]))
  const SEE = /glass|leaves|ice$|water|lava|torch|lantern|fence|pane|bars|door|trapdoor|sign|button|lever|rail|flower|sapling|carpet|ladder|vine|slab|stairs|wall$|chain|grass$|fern/
  for (const id of Object.keys(catalog)) {
    if (byId.has(id)) continue
    const name = id[0].toUpperCase() + id.slice(1).replace(/_/g, ' ')
    const block = { id, name, tex: 'plain:' + id, see: SEE.test(id) }
    BLOCKS.push(block)
    byId.set(id, block)
  }
  let local = false
  function useLocalTextures () { local = true }

  // { top, side, bottom } texture grids (or keys) and whether you can see through it, for any block id (with or without states)
  function look (id) {
    const name = id.replace(/\[.*/, '')
    const b = byId.get(name)
    if (local && b && catalog[name]) {
      const [top, side, bottom] = catalog[name]
      return { key: name, top, side, bottom, see: !!b.see, known: true }
    }
    if (b) {
      const t = typeof b.tex === 'string' ? { top: b.tex, side: b.tex, bottom: b.tex } : b.tex
      return { key: name, top: t.top, side: t.side, bottom: t.bottom || t.top, see: !!b.see, known: true }
    }
    const k = 'plain:' + name
    return { key: name, top: k, side: k, bottom: k, see: SEE.test(name), known: false }
  }
  let seed = 100
  const cache = new Map()
  function texture (key) {
    if (cache.has(key)) return cache.get(key)
    let g
    if (key.startsWith('plain:')) g = plainTexture(colourFor(key.slice(6)), seed++)
    else if (TEXTURES[key]) g = TEXTURES[key]()
    else g = plainTexture('#ff00ff', 1)
    cache.set(key, g)
    return g
  }
  const label = id => { const b = byId.get(id.replace(/\[.*/, '')); if (b) return b.name + (id.includes('[') ? ' ' + id.slice(id.indexOf('[')) : ''); const n = id.replace(/\[.*/, '').replace(/_/g, ' '); return n.charAt(0).toUpperCase() + n.slice(1) + (id.includes('[') ? ' ' + id.slice(id.indexOf('[')) : '') }

  return { BLOCKS, TEXTURES, useLocalTextures, look, texture, label, colourFor }
})
