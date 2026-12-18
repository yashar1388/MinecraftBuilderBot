'use strict'
// Survival mode: a simple model of the world around the build, good enough to
// plan where the bot can stand, walk and click. Each cell is classified by its
// block name only (no exact shapes): the plan is re-made from the real world if
// reality disagrees.

const { baseOf } = require('./materials')

const AIR = /^(air|cave_air|void_air)$/
const SOFT = /^(short_grass|grass|tall_grass|fern|large_fern|dead_bush|snow|seagrass|tall_seagrass|vine|glow_lichen|structure_void|light)$/
const LIQUID = /^(water|lava|bubble_column)$/
// No collision: can walk through, can't stand on, don't click.
const DECOR = /torch|_sign$|_banner$|button$|^lever$|rail$|_carpet$|^moss_carpet$|pressure_plate$|^redstone_wire$|^tripwire|sapling$|^(dandelion|poppy|blue_orchid|allium|azure_bluet|oxeye_daisy|cornflower|lily_of_the_valley|wither_rose|torchflower|sunflower|lilac|rose_bush|peony|pitcher_plant|spore_blossom)$|_tulip$|^ladder$|vines|^cobweb$|_mushroom$|_fungus$|_roots$|sprouts$|^(wheat|carrots|potatoes|beetroots|sweet_berry_bush|nether_wart|sugar_cane|kelp|kelp_plant|bamboo_sapling|pink_petals|leaf_litter|wildflowers|hanging_roots|small_dripleaf|big_dripleaf_stem|cave_vines|cave_vines_plant)$|_coral_fan$|_coral_wall_fan$|_coral$|stem$|^fire$|^soul_fire$|portal$|^nether_portal$/
// Collide but can't be stood on (1.5 high, or doors).
const TALL = /_fence$|_wall$|fence_gate$|_door$|^(cactus|scaffolding)$|^iron_bars$|_pane$/
// Right-clicking these uses them instead of placing against them.
const USABLE = /chest$|barrel$|furnace$|smoker$|crafting_table$|_door$|_trapdoor$|fence_gate$|button$|^lever$|_bed$|anvil$|enchanting_table$|^(lectern|loom|stonecutter|grindstone|cartography_table|smithing_table|brewing_stand|beacon|bell|jukebox|note_block|hopper|dispenser|dropper|repeater|comparator|daylight_detector|cake|composter|cauldron|respawn_anchor|crafter|chiseled_bookshelf|decorated_pot|flower_pot|campfire|soul_campfire|end_portal_frame|vault|trial_spawner|command_block|structure_block)$|shulker_box$|_sign$|candle|^dragon_egg$|^lodestone$/

const CELL = {
  air: { pass: true, stand: false, click: false, replace: true },
  soft: { pass: true, stand: false, click: false, replace: true },
  liquid: { pass: false, stand: false, click: false, replace: true },
  decor: { pass: true, stand: false, click: false, replace: false },
  tall: { pass: false, stand: false, click: true, replace: false },
  usable: { pass: false, stand: true, click: false, replace: false },
  usableTall: { pass: false, stand: false, click: false, replace: false },
  solid: { pass: false, stand: true, click: true, replace: false },
  unknown: { pass: false, stand: false, click: false, replace: false }
}

const kindCache = new Map()
function kindOf (state) {
  if (state === null || state === undefined) return 'unknown'
  const base = baseOf(state)
  let k = kindCache.get(base)
  if (k) return k
  if (AIR.test(base)) k = 'air'
  else if (SOFT.test(base)) k = 'soft'
  else if (LIQUID.test(base)) k = 'liquid'
  else if (DECOR.test(base)) k = 'decor'
  else if (USABLE.test(base)) k = TALL.test(base) ? 'usableTall' : 'usable'
  else if (TALL.test(base)) k = 'tall'
  else k = 'solid'
  kindCache.set(base, k)
  return k
}
const cellOf = state => CELL[kindOf(state)]

const key = (x, y, z) => x + ',' + y + ',' + z
const unkey = k => k.split(',').map(Number)

/**
 * The planner's world: what's there now (lookup) plus changes made while
 * planning (overrides). Scaffold cells are remembered separately so nothing
 * that falls or hangs is ever rested on them.
 */
class PlanWorld {
  constructor (lookup) {
    this.lookup = lookup // (x, y, z) -> block state string | null (unknown)
    this.over = new Map()
    this.cache = new Map()
    this.scaffold = new Set()
  }

  get (x, y, z) {
    const k = key(x, y, z)
    if (this.over.has(k)) return this.over.get(k)
    if (this.cache.has(k)) return this.cache.get(k)
    const v = this.lookup(x, y, z)
    this.cache.set(k, v)
    return v
  }

  set (x, y, z, state) { this.over.set(key(x, y, z), state) }
  cell (x, y, z) { return cellOf(this.get(x, y, z)) }
  pass (x, y, z) { return this.cell(x, y, z).pass }
  // Can the bot's feet be at (x, y, z)?
  standAt (x, y, z) { return this.cell(x, y - 1, z).stand && this.pass(x, y, z) && this.pass(x, y + 1, z) }
  isScaffold (x, y, z) { return this.scaffold.has(key(x, y, z)) }
  addScaffold (x, y, z, block) { this.set(x, y, z, block); this.scaffold.add(key(x, y, z)) }
  removeScaffold (x, y, z) { this.set(x, y, z, 'air'); this.scaffold.delete(key(x, y, z)) }
}

module.exports = { kindOf, cellOf, PlanWorld, key, unkey, CELL }
