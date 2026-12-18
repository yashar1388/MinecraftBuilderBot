#!/usr/bin/env node
// Generates examples/medieval-house.json  (run: node examples/gen-medieval-house.js)
// Local coordinates: house body x0..10, z0..8 (front wall at z=0, door faces -z/north),
// porch and garden path at negative z. Everything is shifted by OZ so the blueprint starts at z=0.
const fs = require('fs');
const path = require('path');
const OZ = 7;
const blocks = [];
const S = (x, y, z, block) => blocks.push({ x, y, z: z + OZ, block });
const B = (x1, y1, z1, x2, y2, z2, block, hollow) => {
  const o = { from: [x1, y1, z1 + OZ], to: [x2, y2, z2 + OZ], block };
  if (hollow) o.hollow = true;
  blocks.push(o);
};

// ---- floor and foundation ---------------------------------------------------
B(0, 0, 0, 10, 0, 8, 'cobblestone');
B(1, 0, 1, 9, 0, 7, 'spruce_planks');
B(4, 0, 2, 6, 0, 2, 'stripped_spruce_log[axis=x]');          // doormat-ish plank strip
// ---- walls: plaster (white concrete) shell with a cobblestone base course ----
B(0, 1, 0, 10, 4, 8, 'white_concrete', true);
B(1, 1, 1, 9, 4, 7, 'air');
B(0, 1, 0, 10, 1, 8, 'cobblestone', true);
for (const [x, z] of [[2, 0], [7, 0], [0, 3], [10, 6], [4, 8], [8, 8], [0, 7]]) S(x, 1, z, 'mossy_cobblestone');
// ---- oak timber frame ----------------------------------------------------------
for (const x of [0, 10]) for (const z of [0, 8]) B(x, 1, z, x, 4, z, 'oak_log');       // corner posts
for (const x of [4, 6]) B(x, 2, 0, x, 3, 0, 'oak_log');                                // beside the door
B(5, 2, 8, 5, 3, 8, 'oak_log');                                                         // back wall
B(0, 2, 4, 0, 3, 4, 'oak_log');                                                         // west wall
B(10, 2, 8, 10, 3, 8, 'oak_log');
B(0, 4, 0, 10, 4, 0, 'oak_log[axis=x]');                                                // top plates
B(0, 4, 8, 10, 4, 8, 'oak_log[axis=x]');
B(0, 4, 1, 0, 4, 7, 'oak_log[axis=z]');
B(10, 4, 1, 10, 4, 7, 'oak_log[axis=z]');
// ---- windows -----------------------------------------------------------------------
for (const x of [2, 8]) B(x, 2, 0, x, 3, 0, 'glass_pane');                              // front
for (const x of [2, 8]) B(x, 2, 8, x, 3, 8, 'glass_pane');                              // back
for (const z of [2, 6]) B(0, 2, z, 0, 3, z, 'glass_pane');                              // west
for (const z of [1, 7]) B(10, 2, z, 10, 3, z, 'glass_pane');                            // east
// open spruce trapdoors as shutters, on the outside of the front wall
for (const x of [1, 3, 7, 9]) for (const y of [2, 3])
  S(x, y, -1, 'spruce_trapdoor[facing=north,half=bottom,open=true]');
// flower boxes under the front windows
for (const [x, f] of [[2, 'poppy'], [8, 'cornflower']]) {
  B(x - 1, 1, -1, x + 1, 1, -1, 'moss_block');
  S(x, 2, -1, f);
}
// ---- front door --------------------------------------------------------------------
S(5, 1, 0, 'dark_oak_door[facing=south,half=lower,hinge=left,open=false]');
S(5, 2, 0, 'dark_oak_door[facing=south,half=upper,hinge=left,open=false]');
S(5, 3, 0, 'glass_pane');                                                               // transom
S(4, 3, -1, 'wall_torch[facing=north]');
S(6, 3, -1, 'wall_torch[facing=north]');
// ---- gable walls + roof (dark oak, pitched across x, ridge runs along z) ---------------
for (const z of [0, 8]) {
  for (let i = 0; i <= 5; i++) {
    const y = 5 + i;
    B(i, y, z, 10 - i, y, z, 'white_concrete');
  }
  B(5, 5, z, 5, 10, z, 'oak_log');                          // king post
  S(4, 7, z, 'glass_pane'); S(6, 7, z, 'glass_pane');       // little attic window
  B(2, 5, z, 4, 5, z, 'oak_log[axis=x]'); B(6, 5, z, 8, 5, z, 'oak_log[axis=x]'); // collar line
}
for (let i = 0; i <= 5; i++) {
  const y = 5 + i;
  B(i - 1, y, -1, i - 1, y, 9, 'dark_oak_stairs[facing=east,half=bottom,shape=straight]');
  B(11 - i, y, -1, 11 - i, y, 9, 'dark_oak_stairs[facing=west,half=bottom,shape=straight]');
}
B(5, 10, 1, 5, 10, 7, 'spruce_log[axis=z]');                // ridge beam seen from inside
B(5, 11, -1, 5, 11, 9, 'dark_oak_slab[type=bottom]');       // ridge cap
// ---- chimney outside the east wall + fireplace inside ----------------------------------
B(11, 0, 3, 12, 3, 5, 'cobblestone');
B(11, 4, 3, 12, 10, 5, 'stone_bricks');
B(11, 11, 3, 12, 11, 5, 'stone_brick_slab[type=bottom]');
B(9, 1, 3, 9, 4, 3, 'stone_bricks'); B(9, 1, 5, 9, 4, 5, 'stone_bricks');
B(9, 3, 4, 9, 4, 4, 'stone_bricks');
S(9, 1, 4, 'campfire[facing=west,lit=true]');
// ---- interior: ceiling beams + lanterns -------------------------------------------------
for (const z of [2, 4, 6]) B(1, 4, z, 8, 4, z, 'spruce_log[axis=x]');
for (const x of [4, 6]) S(x, 3, 1, 'wall_torch[facing=south]');            // by the door
for (const x of [3, 7]) S(x, 3, 7, 'lantern[hanging=false]');             // on the bookshelves
S(9, 5, 3, 'lantern[hanging=false]');                                      // on top of the fireplace
// bed + chest + lantern (back-left corner)
S(1, 1, 6, 'red_bed[facing=south,part=foot]');
S(1, 1, 7, 'red_bed[facing=south,part=head]');
S(2, 1, 7, 'chest[facing=north,type=single]');
// dining table with four chairs (stairs face away from the table)
S(5, 1, 4, 'spruce_fence'); S(5, 2, 4, 'spruce_pressure_plate');
S(4, 1, 4, 'spruce_stairs[facing=west,half=bottom]');
S(6, 1, 4, 'spruce_stairs[facing=east,half=bottom]');
S(5, 1, 3, 'spruce_stairs[facing=north,half=bottom]');
S(5, 1, 5, 'spruce_stairs[facing=south,half=bottom]');
// bookshelf wall and lectern
B(3, 1, 7, 7, 2, 7, 'bookshelf');
S(5, 1, 7, 'lectern[facing=north]');
// kitchen corner (front-left)
S(1, 1, 1, 'crafting_table');
S(2, 1, 1, 'furnace[facing=south,lit=false]');
S(3, 1, 1, 'barrel[facing=up]');
// carpet from the door to the table
B(5, 1, 1, 5, 1, 2, 'red_carpet');
// ---- porch (front) ------------------------------------------------------------------------
B(3, 0, -3, 7, 0, -1, 'stone_bricks');
B(4, 0, -3, 6, 0, -3, 'stone_brick_stairs[facing=south,half=bottom,shape=straight]');
for (const x of [3, 7]) B(x, 1, -3, x, 3, -3, 'oak_log');
B(3, 4, -2, 7, 4, -1, 'dark_oak_slab[type=bottom]');
B(3, 4, -3, 7, 4, -3, 'dark_oak_stairs[facing=south,half=bottom,shape=straight]');
S(5, 3, -2, 'lantern[hanging=true]');
S(2, 0, -1, 'barrel[facing=up]');
S(8, 0, -1, 'barrel[facing=up]');
// ---- garden path with lamp posts ---------------------------------------------------------
for (let z = -7; z <= -4; z++) {
  B(4, 0, z, 6, 0, z, z % 2 ? 'cobblestone_slab[type=bottom]' : 'stone_brick_slab[type=bottom]');
}
for (const x of [3, 7]) {
  B(x, 0, -6, x, 1, -6, 'spruce_fence');
  S(x, 2, -6, 'lantern[hanging=false]');
}

const out = { name: 'Medieval timber-frame house', blocks };
fs.writeFileSync(path.join(__dirname, 'medieval-house.json'), JSON.stringify(out, null, 1));
console.log('wrote', blocks.length, 'entries');
