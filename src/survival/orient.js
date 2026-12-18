'use strict'
// Survival mode: how to click so a block ends up with the rotation the
// blueprint asks for. In survival the game decides a block's state from the
// way the player looks, which face they click and where on that face.
//
// Directions are named like the game: down, up, north (-z), south (+z),
// west (-x), east (+x). "refDir" is where the clicked block sits, seen from
// the spot being filled. The clicked face is the one facing back at the spot.

const { baseOf, propsOf } = require('./materials')

const DIRS = {
  down: [0, -1, 0], up: [0, 1, 0], north: [0, 0, -1], south: [0, 0, 1], west: [-1, 0, 0], east: [1, 0, 0]
}
const ALL = ['down', 'north', 'south', 'east', 'west', 'up']
const SIDES = ['north', 'south', 'east', 'west']
const OPP = { down: 'up', up: 'down', north: 'south', south: 'north', west: 'east', east: 'west' }
const CW = { north: 'east', east: 'south', south: 'west', west: 'north' }
const CCW = { east: 'north', south: 'east', west: 'south', north: 'west' }
const AXIS = { y: ['down', 'up'], x: ['east', 'west'], z: ['north', 'south'] }

// Mineflayer yaw (radians) for looking towards a horizontal direction.
const YAW = { north: 0, west: Math.PI / 2, south: Math.PI, east: -Math.PI / 2 }
const PITCH_LEVEL = -0.35 // a little down: still counts as "looking sideways"
const PITCH_DOWN = -1.45
const PITCH_UP = 1.45
function lookToward (dir) {
  if (dir === 'down') return { yaw: 0, pitch: PITCH_DOWN }
  if (dir === 'up') return { yaw: 0, pitch: PITCH_UP }
  return { yaw: YAW[dir], pitch: PITCH_LEVEL }
}
// rotation 0..15 (standing signs, banners, heads): the game uses
// floor((180 + playerYawDegrees) * 16 / 360 + 0.5) & 15, with yaw 0 = south.
function yawForRotation (r) {
  const notch = r * 22.5 - 180 // degrees, the game's convention
  return Math.PI - notch * Math.PI / 180 // Mineflayer's convention
}

// Blocks that face back at the player who placed them (horizontal).
const FACES_BACK = /^(furnace|blast_furnace|smoker|chest|trapped_chest|ender_chest|lectern|loom|stonecutter|beehive|bee_nest|chiseled_bookshelf|carved_pumpkin|jack_o_lantern|end_portal_frame|repeater|comparator|decorated_pot|vault|crafter_horizontal_unused)$|_glazed_terracotta$/
// Blocks that face back at the player, including up/down.
const FACES_BACK_6 = /^(dispenser|dropper|piston|sticky_piston|barrel|crafter)$/
// Blocks that face the same way as the player.
const FACES_SAME = /(_stairs|_door|fence_gate|_bed|campfire)$/
// Hanging off the side of a block: facing = the clicked face.
const WALL_HUNG = /(wall_torch|_wall_sign|_wall_hanging_sign|_wall_banner|_wall_head|_wall_skull|^ladder|_wall_fan)$/
const USES_CLICKED_FACE = /^(end_rod|lightning_rod|amethyst_cluster|large_amethyst_bud|medium_amethyst_bud|small_amethyst_bud)$/
const ROTATION_16 = /(_sign|_banner|_head|_skull)$/
const FACE_ATTACHED = /(_button|^lever|^grindstone)$/
// Hang off another block: need that block to be part of the build, never scaffolding.
const ATTACHED = /torch|lantern|button|lever|ladder|sign|door|rail|carpet|pressure_plate|banner|vine|sapling|flower|tulip|orchid|allium|bluet|daisy|cornflower|lily|dandelion|poppy|redstone_wire|repeater|comparator|_bed$|bell|candle|head|skull|tripwire|_fan$|mushroom$|fungus$|roots$|sprouts$|grass$|fern$|bush$|crop|wheat|carrots|potatoes|beetroots|stem$|cocoa|snow$/
const GRAVITY = /^(sand|red_sand|suspicious_sand|gravel|suspicious_gravel|[a-z_]+_concrete_powder|anvil|chipped_anvil|damaged_anvil|dragon_egg|pointed_dripstone)$/

function vec (dir) { return DIRS[dir] }
function faceOf (refDir) { const v = DIRS[refDir]; return [-v[0], -v[1], -v[2]] } // ref -> target

// Click point on the reference block (0..1 in each axis), centre of the clicked face,
// moved to the upper or lower half for side faces when asked.
function hitPoint (refDir, half = null) {
  const f = faceOf(refDir)
  const p = [0.5 + f[0] * 0.5, 0.5 + f[1] * 0.5, 0.5 + f[2] * 0.5]
  if (f[1] === 0 && half === 'top') p[1] = 0.75
  if (f[1] === 0 && half === 'bottom') p[1] = 0.25
  return p
}

/**
 * Placement rule for one blueprint block state.
 * {
 *   refDirs: allowed reference directions (best first), or null for any,
 *   support: direction of the block it rests on / hangs from (must not be
 *            scaffolding), or null,
 *   gravity: true if it falls without a block under it,
 *   look(refDir) -> { yaw, pitch } | null (null = just look at the click point),
 *   hit(refDir) -> [x, y, z] click point on the reference block,
 *   check: state properties to compare after placing,
 *   double: true for a double slab (second click into the same spot),
 *   needsFree: directions that must be empty (door top, bed head)
 * }
 */
function placementRule (state) {
  const base = baseOf(state)
  const p = propsOf(state)
  const rule = { refDirs: null, support: null, gravity: GRAVITY.test(base), look: () => null, hit: r => hitPoint(r), check: [], double: false, needsFree: [] }
  const facing = p.facing

  if (/_slab$/.test(base)) {
    const half = p.type === 'top' ? 'top' : 'bottom'
    rule.refDirs = half === 'top' ? ['up', ...SIDES] : ['down', ...SIDES]
    rule.hit = r => hitPoint(r, half)
    rule.check = ['type']
    rule.double = p.type === 'double'
    return rule
  }
  if (/_stairs$/.test(base) && facing) {
    const half = p.half === 'top' ? 'top' : 'bottom'
    rule.refDirs = half === 'top' ? ['up', ...SIDES] : ['down', ...SIDES]
    rule.hit = r => hitPoint(r, half)
    rule.look = () => lookToward(facing)
    rule.check = ['facing', 'half']
    return rule
  }
  if (p.axis && /^[xyz]$/.test(p.axis)) {
    rule.refDirs = AXIS[p.axis]
    rule.check = ['axis']
    return rule
  }
  if (WALL_HUNG.test(base) && facing && SIDES.includes(facing)) {
    rule.refDirs = [OPP[facing]]
    rule.support = OPP[facing]
    rule.check = ['facing']
    return rule
  }
  if (/_trapdoor$/.test(base) && facing) {
    const half = p.half === 'top' ? 'top' : 'bottom'
    rule.refDirs = [OPP[facing], half === 'top' ? 'up' : 'down']
    rule.hit = r => hitPoint(r, half)
    rule.look = r => (r === 'up' || r === 'down') ? lookToward(OPP[facing]) : null
    rule.check = ['facing', 'half']
    return rule
  }
  if (FACE_ATTACHED.test(base) && p.face && facing) {
    if (p.face === 'wall') { rule.refDirs = [OPP[facing]]; rule.support = OPP[facing] } else {
      const r = p.face === 'floor' ? 'down' : 'up'
      rule.refDirs = [r]
      rule.support = r
      rule.look = () => ({ yaw: YAW[facing], pitch: p.face === 'floor' ? PITCH_DOWN : PITCH_UP })
    }
    rule.check = ['face', 'facing']
    return rule
  }
  if (base === 'hopper' && facing) {
    rule.refDirs = facing === 'down' ? ['up', 'down'] : [facing]
    rule.check = ['facing']
    return rule
  }
  if (USES_CLICKED_FACE.test(base) && facing) {
    rule.refDirs = [OPP[facing]]
    rule.check = ['facing']
    return rule
  }
  if (base === 'observer' && facing) {
    rule.look = () => lookToward(facing)
    rule.check = ['facing']
    return rule
  }
  if (FACES_BACK_6.test(base) && facing) {
    rule.look = () => lookToward(OPP[facing])
    rule.check = ['facing']
    return rule
  }
  if (FACES_BACK.test(base) && facing && SIDES.includes(facing)) {
    rule.look = () => lookToward(OPP[facing])
    rule.check = ['facing']
  } else if (FACES_SAME.test(base) && facing && SIDES.includes(facing)) {
    rule.look = () => lookToward(facing)
    rule.check = ['facing']
  } else if (/anvil$/.test(base) && facing) {
    rule.look = () => lookToward(CCW[facing])
    rule.check = ['facing']
  } else if (ROTATION_16.test(base) && p.rotation !== undefined && /^\d+$/.test(p.rotation)) {
    rule.look = () => ({ yaw: yawForRotation(Number(p.rotation)), pitch: PITCH_DOWN })
    rule.check = ['rotation']
  }
  if (/_door$/.test(base)) { rule.refDirs = ['down']; rule.support = 'down'; rule.needsFree = ['up'] }
  if (/_bed$/.test(base) && facing) { rule.refDirs = ['down']; rule.support = 'down'; rule.needsFree = [facing] }
  if (base === 'lantern' || base === 'soul_lantern') {
    const r = p.hanging === 'true' ? 'up' : 'down'
    rule.refDirs = [r]; rule.support = r
  }
  if (!rule.support && ATTACHED.test(base) && !/(_stairs|_slab|_wall|_fence|_block|_planks)$/.test(base)) {
    rule.support = 'down'
    rule.refDirs = rule.refDirs || ['down']
  }
  return rule
}

/** True if the block placed has the rotation the blueprint wanted (only checked props). */
function rotationMatches (wanted, actualProps, check) {
  const want = propsOf(wanted)
  for (const k of check) {
    if (want[k] === undefined) continue
    if (String(actualProps[k]) !== want[k]) return false
  }
  return true
}

module.exports = { placementRule, rotationMatches, hitPoint, faceOf, vec, lookToward, yawForRotation, DIRS, ALL, SIDES, OPP, CW, CCW, ATTACHED, GRAVITY }
