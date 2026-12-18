'use strict'
// Survival mode: which items a blueprint needs, in what amounts, and how many
// inventory slots / chest trips that is. Works without a server (dry run) and
// with one (then the registry decides which items really exist).

const AIR = new Set(['air', 'cave_air', 'void_air'])

const baseOf = s => s.replace(/\[.*/, '')
function propsOf (s) {
  const m = /\[(.*)\]$/.exec(s)
  const out = {}
  if (!m) return out
  for (const part of m[1].split(',')) {
    const [k, v] = part.split('=')
    if (k && v !== undefined) out[k.trim()] = v.trim()
  }
  return out
}

// Blocks whose item has a different name.
const SPECIAL_ITEMS = {
  redstone_wire: 'redstone',
  tripwire: 'string',
  wheat: 'wheat_seeds',
  carrots: 'carrot',
  potatoes: 'potato',
  beetroots: 'beetroot_seeds',
  cocoa: 'cocoa_beans',
  sweet_berry_bush: 'sweet_berries',
  pumpkin_stem: 'pumpkin_seeds',
  melon_stem: 'melon_seeds',
  bamboo_sapling: 'bamboo',
  kelp_plant: 'kelp',
  cave_vines: 'glow_berries',
  cave_vines_plant: 'glow_berries',
  tall_seagrass: 'seagrass',
  big_dripleaf_stem: 'big_dripleaf',
  torchflower_crop: 'torchflower_seeds',
  pitcher_crop: 'pitcher_pod'
}

// Things v1 can't do with simple clicks. Value = plain reason shown to people.
const UNSUPPORTED = [
  [/^(water|lava|bubble_column)$/, 'needs a bucket'],
  [/^(fire|soul_fire)$/, 'needs flint and steel'],
  [/portal$|^end_gateway$/, 'portals can\'t be placed'],
  [/^(farmland|dirt_path)$/, 'needs a hoe or shovel on dirt'],
  [/^potted_/, 'needs a flower pot and a plant'],
  [/^(piston_head|moving_piston)$/, 'part of a piston'],
  [/^(bedrock|barrier|command_block|chain_command_block|repeating_command_block|structure_block|structure_void|jigsaw|light|spawner|end_portal_frame|reinforced_deepslate|budding_amethyst|frosted_ice)$/, 'not something a survival player can place'],
  [/_cauldron$/, 'a filled cauldron needs a bucket'],
  [/^(attached_pumpkin_stem|attached_melon_stem)$/, 'grows by itself']
]

// Half of a two-block thing: it appears when the other half is placed.
function isAutoHalf (base, props) {
  if (props.half === 'upper' && /door|tall_grass|large_fern|sunflower|lilac|rose_bush|peony|pitcher_plant|small_dripleaf|tall_seagrass/.test(base)) return true
  if (props.part === 'head' && base.endsWith('_bed')) return true
  if (base === 'piston_head') return true
  return false
}

/**
 * What one blueprint block needs.
 * Returns { item, count } | { auto: true } (nothing, comes with another half)
 *       | { air: true } | { unsupported: reason }
 */
function itemFor (state, registry = null) {
  const base = baseOf(state)
  const props = propsOf(state)
  if (AIR.has(base)) return { air: true }
  if (props.waterlogged === 'true') { /* placed dry; noted by the caller */ }
  for (const [re, why] of UNSUPPORTED) if (re.test(base)) return { unsupported: why }
  if (isAutoHalf(base, props)) return { auto: true }
  let item = SPECIAL_ITEMS[base] || base.replace('_wall_', '_').replace(/^wall_/, '')
  if (base.endsWith('_wall_fan')) item = base.replace('_wall_fan', '_fan')
  let count = 1
  if (/_slab$/.test(base) && props.type === 'double') count = 2
  if (registry && !registry.itemsByName[item]) {
    if (registry.itemsByName[base]) item = base
    else return { unsupported: 'no item to place it with' }
  }
  return { item, count }
}

// Stack sizes without a server: most things stack to 64.
const STACK16 = /(_sign|_hanging_sign|_banner|ender_pearl|snowball|^egg|bucket|honey_bottle|armor_stand)$/
const STACK1 = /(_bed|_sword|_pickaxe|_axe|_shovel|_hoe|_boat|_raft|minecart|totem|_helmet|_chestplate|_leggings|_boots|elytra|shield|trident|potion|_stew|cake)$|^(saddle|bow|crossbow|bucket_of|water_bucket|lava_bucket)/
function stackSize (item, registry = null) {
  if (registry && registry.itemsByName[item]) return registry.itemsByName[item].stackSize || 64
  if (STACK1.test(item)) return 1
  if (STACK16.test(item)) return 16
  return 64
}

function emptyBill () {
  return { items: new Map(), unsupported: new Map(), auto: 0, placements: 0, waterlogged: 0, air: 0, multiCount: 0 }
}

// Adds n blocks of one state to a bill.
function addToBill (bill, state, n, registry) {
  const r = itemFor(state, registry)
  if (r.air) { bill.air += n; return }
  if (r.auto) { bill.auto += n; return }
  if (r.unsupported) {
    const b = baseOf(state)
    const u = bill.unsupported.get(b) || { reason: r.unsupported, count: 0 }
    u.count += n
    bill.unsupported.set(b, u)
    return
  }
  const props = propsOf(state)
  if (props.waterlogged === 'true') bill.waterlogged += n
  // candles=3, pickles=2, eggs=4, snow layers=5: v1 places one and reports the rest
  if (['candles', 'pickles', 'eggs'].some(p => Number(props[p]) > 1) || (baseOf(state) === 'snow' && Number(props.layers) > 1)) bill.multiCount += n
  bill.items.set(r.item, (bill.items.get(r.item) || 0) + r.count * n)
  bill.placements += n
}

/**
 * The whole material list for a blueprint (Map "x,y,z" -> block state).
 * skipKeys: positions already correct in the world (not needed).
 * Returns { items: Map(item -> count), unsupported: Map(block -> {reason, count}),
 *           auto: n, placements: n, waterlogged: n, air: n, multiCount: n }
 */
function billOfMaterials (blocks, { registry = null, skip = null } = {}) {
  const bill = emptyBill()
  for (const [k, state] of blocks) {
    if (skip && skip.has(k)) continue
    addToBill(bill, state, 1, registry)
  }
  return bill
}

/** Same, from counts (Map block state -> how many), e.g. from countSchematic. */
function billFromCounts (counts, { registry = null } = {}) {
  const bill = emptyBill()
  for (const [state, n] of counts) addToBill(bill, state, n, registry)
  return bill
}

// What a person would need to do the blocks the bot can't (shown next to them).
function NEEDS (block) {
  if (block === 'water' || block === 'bubble_column') return 'a water bucket'
  if (block === 'lava') return 'a lava bucket'
  if (/^(fire|soul_fire)$/.test(block)) return 'flint and steel'
  if (block === 'farmland') return 'dirt and a hoe'
  if (block === 'dirt_path') return 'dirt and a shovel'
  if (/^potted_/.test(block)) return `a flower pot and ${block.replace(/^potted_/, '').replace(/_/g, ' ')}`
  if (/_cauldron$/.test(block)) return 'a cauldron and a bucket'
  return null // creative-only blocks, portals, piston parts: no way to place them by hand
}

/** Inventory slots needed to carry these items (Map item -> count). */
function slotsFor (items, registry = null) {
  let n = 0
  for (const [item, count] of items) n += Math.ceil(count / stackSize(item, registry))
  return n
}

// "oak_planks" -> "Oak Planks"
function prettyName (item, registry = null) {
  const d = registry && registry.itemsByName[item]
  if (d && d.displayName) return d.displayName
  return item.split('_').map(w => w ? w[0].toUpperCase() + w.slice(1) : w).join(' ')
}

/** "64 Oak Planks, 3 Glass Panes" style text, longest first, cut at maxItems. */
function describeItems (items, { registry = null, maxItems = Infinity } = {}) {
  const list = [...items].filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
  const shown = list.slice(0, maxItems).map(([item, n]) => `${n} ${prettyName(item, registry)}`)
  if (list.length > maxItems) shown.push(`and ${list.length - maxItems} more`)
  return shown.join(', ')
}

module.exports = { itemFor, billOfMaterials, billFromCounts, NEEDS, slotsFor, stackSize, prettyName, describeItems, baseOf, propsOf, AIR }
