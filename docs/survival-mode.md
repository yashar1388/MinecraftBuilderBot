# Survival mode: design plan

Status: plan for `--mode survival` (place mode without op or creative).
Written before the code; the "Decisions" and "Unsure" lists are kept up to date as it is built.

The bot joins as a normal survival player. It has no commands, no creative inventory and no flying.
So two things that place mode got for free become the whole problem:

1. **Resources.** Every block has to come out of a chest the owner filled.
2. **Positioning.** The bot can only place a block it can reach (about 4.5 blocks from its eyes),
   only against a neighbouring block face, and only while standing on something.
   Anything high needs something temporary to stand on, and that has to be removed afterwards.

---

## 1. Facts this design relies on (checked)

Checked against the installed Mineflayer 4.39.1 source (`node_modules/mineflayer/lib/plugins`):

| Need | API | Notes |
|---|---|---|
| Place with a chosen look and click point | `bot._genericPlace(ref, face, { forceLook: 'ignore', delta, swingArm })` | Internal (underscore) but stable for years; `bot.placeBlock` takes no options. `delta` sets the cursor (hit point) on the face, which decides top/bottom halves. |
| Set the rotation the server sees | `bot.look(yaw, pitch, true)` then `bot.waitForTicks(2)` | `force` only updates the local value; the rotation packet goes out on the next physics tick, so wait before sending the place packet. |
| Confirm a placement | `blockUpdate:x,y,z` event, then `bot.blockAt` | I don't use `bot.placeBlock`'s own wait: it watches the cell across the face, which is wrong for the second half of a double slab. |
| Break | `bot.dig(block, true)` | Uses the held item; `bot.digTime` tells how long. |
| Chests | `bot.openContainer(block)` → `window.withdraw(itemId, null, count)`, `window.deposit(...)`, `window.containerItems()`, `window.close()` | `withdraw` throws if the inventory is full. Double chests open as one 54-slot window from either half. |
| Inventory | `bot.inventory.items()`, `bot.inventory.emptySlotCount()`, `bot.equip(item, 'hand')` | 36 storage slots (27 + 9 hotbar). |
| Stack sizes | `bot.registry.itemsByName[name].stackSize` | 64, 16 (signs, eggs, buckets...) or 1 (tools, beds...). |
| Chat from a player | `message` event: `(msg, position, senderUuid)`; plus the legacy `chat` / `whisper` events | On 1.19+ the sender UUID comes from the server, so it can't be faked by typing a fake name. Older or plugin-formatted chat only has the text. |
| Hunger / health / death | `bot.food`, `bot.health`, `bot.consume()`, `death` and `respawn` events | |
| Time | `bot.time.timeOfDay` (0 to 24000; night about 13000 to 23000) | |
| Climbing | prismarine-physics treats ladders, vines **and scaffolding** as climbable | Useful later (see "Not in the first version"). |

Vanilla server rules that matter (from the game, not from Mineflayer):

* The server checks the distance from the player's eyes to the clicked block (1.20.5+: block interaction
  range 4.5 plus 1.0 slack, measured to the nearest point of the block). I plan with **4.0 to the
  middle of the clicked face**, which is safely inside every version.
* The vanilla server does **not** ray-cast: it doesn't check that the clicked face is visible or that the
  player is really looking at it. Anti-cheat plugins may. (See "Unsure".)
* A block can't be placed where an entity stands (including the bot itself).
* Non-ops can't build inside **spawn protection** (16 blocks around world spawn by default).
* Clicking chests, doors, furnaces, buttons, signs and similar *uses* them instead of placing against
  them, unless sneaking. I simply never click those as a reference.

---

## 2. Resources

### 2.1 The material list

Worked out from the blueprint before connecting (so `--dry-run` and the web page can show it).

For each block in the blueprint:

| Block | Item(s) needed |
|---|---|
| normal block | 1 of the item with the same name |
| `*_slab[type=double]` | 2 slabs (placed as two clicks into the same spot) |
| `*_wall_torch`, `*_wall_sign`, `*_wall_banner`, `*_wall_head` ... | the floor version (`torch`, `oak_sign`, ...) |
| `candles=N`, `pickles=N`, `eggs=N`, snow `layers=N` | N items (v1: places 1 and reports the rest) |
| door / tall plant `half=upper`, bed `part=head`, `piston_head` | nothing: it appears by itself with the other half |
| `redstone_wire`, `tripwire`, crops, cocoa, berry bush ... | `redstone`, `string`, seeds/`carrot`/`potato`, `cocoa_beans`, `sweet_berries` ... |
| water, lava, waterlogged, fire, portals, farmland, dirt path, potted plants | **not done in v1**; listed as "can't do these yet" (each needs buckets, tools or extra clicks) |

Then add:

* **Scaffolding blocks**: the *peak number needed at one time* (section 3.5) plus 10% spare for drops
  that roll away. These are reused, not used up. Default block: `dirt` (cheap, quick to break by hand,
  drops itself, doesn't fall). Can be changed (`--scaffold-block`).
* **Optional**: food (any edible item) and a shovel (faster scaffold removal), pickaxe/axe if there are
  stone/wood blocks in the way. The bot takes them from the chests if they're there and doesn't
  complain if they're not.

The list is shown in plain words ("64 Oak Planks (1 stack), 3 Glass Panes"), grouped in stacks, with the
number of chest trips it will roughly take (`ceil(total stacks / free slots)`).

### 2.2 Where the chests are

Three ways, first one that's set wins:

1. `--chests "x,y,z x,y,z ..."`: exact positions.
2. `--chest-area x1,y1,z1:x2,y2,z2`: every chest, trapped chest and barrel inside that box.
3. Nothing set: every chest/barrel within 16 blocks of where the bot is when it joins.

The bot keeps a **chest index**: for each container, what it held when last opened. It is refreshed
each time a chest is opened, so the owner adding or taking things never confuses it for long.
Double chests are recognised and opened once.

### 2.3 Trips

Inventory is 36 slots. The bot keeps some for itself: the scaffold stacks, one tool, one food stack.
The rest is filled per trip:

1. Look ahead in the plan from the current step and add up the items the next placements use,
   stopping when the free slots are full (a stack of 64 takes a slot, 65 takes two).
2. Walk to the nearest chests that have them and take exactly that.
3. Leftovers stay in the inventory if they're used later; at the end everything left over (including the
   scaffold blocks) is put back into the chests.

Before climbing a tower the bot makes sure it has everything that tower's work needs, so it doesn't climb
up, run out halfway and have to take the tower down to fetch more.

### 2.4 When something is missing

At the start the bot compares the full material list with everything in the chests and posts **one**
summary of what's short. It still starts: it builds everything it can.

During the build, when it needs an item that's not in its inventory and not in any chest:

1. It keeps placing everything else in the current section that doesn't depend on the missing block.
2. When nothing else can be done, it climbs down (removing the tower), goes to the chests and says in chat:

   > I'm missing 64 Oak Planks and 3 Glass Panes. Put them in one of my chests and type **!recheck**

3. It stays on the server and waits near the chests. It never logs off by itself while waiting.
4. On `!recheck` from the owner it opens every chest again, takes what it needs and carries on. If it's
   still short it says what's still missing (not the whole list again).

The command words:

| Type in chat | What happens |
|---|---|
| `!recheck` | check the chests again for what's missing and carry on |
| `!recheck oak_planks` | same; the item name is only there to remind you, it checks for everything missing |
| `!status` | what it's doing and what (if anything) it's waiting for |
| `!skip oak_planks` | build without that block; those spots are listed at the end |
| `!pause` / `!resume` | stop after the current block / carry on |
| `!stop` | take down its scaffolding, put things back in the chests, and log off |
| `!help` | lists these |

A private message works too: `/msg Builder recheck` (with or without the `!`).

**Who can use the commands.** Only the owner (`--owner YourName`, "Your Minecraft name" on the web page).
If no owner is given but the origin is `@YourName`, that player is the owner. Without an owner the
commands are turned off and the bot says so when it starts. On 1.19+ the bot checks the sender's UUID
from the server, so another player can't fake it by typing `<YourName> !recheck`. On older servers or
servers whose chat plugins hide the sender, it falls back to the name in the message; with
`online-mode=false` anyone can join *as* your name anyway, which is why the README already insists on a
whitelist.

**Not spamming.**
* At most one chat line every 3 seconds (vanilla kicks at about 10 lines in a burst).
* Long lists are cut ("... and 7 more, type !status") so a line stays under 256 characters.
* While waiting, the reminder repeats after 2, 5, 10, 20 and 30 minutes, then every 30 minutes.
  Every reminder is also in the console / web page.
* `--wait-timeout <minutes>` (default 0 = wait forever, as asked): after that it takes down its
  scaffolding, reports what's done and stops.
* While waiting it also quietly re-checks the chests by itself every 10 minutes, in case you
  restocked and forgot to type the command.

---

## 3. Positioning

### 3.1 What one standing spot can reach

With feet at height `T`, eyes are at `T + 1.62`. With 4.0 reach to the clicked face, the horizontal
reach to a block's face by layer is about:

| layer | feet-1 | feet | head | head+1 | head+2 |
|---|---|---|---|---|---|
| horizontal reach | 3.4 | 3.8 | 4.0 | 3.9 | 3.5 |

So one spot covers a **5-layer band** (`T-1 .. T+3`) out to about 3.4 blocks around it, minus the two
cells the bot is standing in. A person on the ground can build walls up to 4 high without any help; above
that something has to lift them.

### 3.2 Options for getting higher, and the choice

| Option | Good | Bad | Verdict |
|---|---|---|---|
| **Pillar ("nerd pole")**: jump and place a block under yourself, repeat. Remove by digging the block under your feet, one at a time, top down. | Works anywhere, needs nothing but blocks, reuses every block, one block per level, no fall damage on the way down | Slow-ish (≈0.5 s up, ≈0.75 s down per level with dirt by hand); bot can't walk sideways at the top | **v1 default** |
| Stand on the build itself (floors, wall tops, roof stairs) | Free | Only where the build gives a surface | **always used when possible** |
| Minecraft's scaffolding block | Instant to break, climbable | Special placement rules (columns, 6-block overhang, breaking the bottom drops the whole column as items to collect); harder to place exactly | later |
| Ladders | Climbable | Need a wall behind them | no |
| Flying | | Not allowed in survival (anti-fly kicks) | no |
| Bridges / walkways sideways from a tower | Reach the middle of big overhangs | Extra blocks; removal while standing on them is fiddly | later, only if needed |

### 3.3 Where towers go

A tower is a 1x1 column. A column is allowed only if every cell from the tower's base to its top **plus
two cells for the bot** is:

* air in the finished build (or outside the build), and currently empty,
* not a spot still waiting to be built,
* not directly under a block that falls (sand etc.) or hangs (torch etc.) — those must rest on the build,
  never on scaffolding, or they'd drop when it's removed.

The base is the highest surface the bot can walk to in that column: the ground, or the build itself
(e.g. the 2nd floor). Starting from the build makes towers much shorter.

Preferred columns: outside the build's walls (the bot can always walk away from those); inside a room
only when nothing outside reaches, and only if the bot can still walk out of that room afterwards.

### 3.4 Order: why "column by column"

Take a wall perimeter `P` long and `H` high and towers that each serve about 6 blocks of wall
(`2 × 3.4` rounded down). There are about `P / 6` tower spots.

| Strategy | Peak scaffolding at once | Total scaffolding placed | Problems |
|---|---|---|---|
| A. Layer by layer, towers left up | `(P/6) × (H-4)` | `(P/6) × (H-4)` | huge peak |
| B. Layer by layer, tear down each band | `H-4` | `(P/6) × (4 + 8 + ... )`, grows with `H²` | very slow |
| **C. Column by column** (finish everything one tower can reach, all the way up, then take it down and move on) | **`H-4`** (one tower) | `(P/6) × (H-4)` | a block might need a neighbour from the *next* column first |

Example, a 15 × 15 house 12 high: A needs about 72 dirt at once, B and C need 8. B places about 180
in total, C about 72. C is as cheap as A in work and as cheap as B in blocks, so **C is the default**.

The catch with C ("a block needs a neighbour that isn't built yet") is handled by the readiness rule below:
a block that can't be placed yet waits; it is picked up again from the next tower that can reach it, and a
final clean-up pass catches the rest.

### 3.5 The planner, step by step

The planner is a simulation that runs before every section (and again if anything goes differently than
planned). It is pure code, so it's tested without a server.

State: which cells are solid (world + placed build blocks + scaffold), the bot's standing spot,
the remaining blocks.

**A block is ready** when:
* normal block: it has a solid neighbour to click that isn't a "usable" block (chest, door...), and,
  if its rotation needs a particular face (log axis, wall torch), that neighbour exists;
* falling block (sand, gravel, concrete powder, anvil...): the block under it is part of the build or
  the world (not scaffolding);
* hanging block (torch, door, sign, button, ladder...): the block it hangs on is part of the build or the
  world (not scaffolding).

**A standing spot** is a cell with something solid under it and two free cells (feet, head). The bot can
walk between spots sideways, step up 1, or drop down up to 3. The planner finds every spot the bot can
walk to from where it is (breadth-first search over the section plus a margin).

**Loop**, per section:

1. Ready blocks reachable **from where the bot stands**? Place them, lowest first (lower blocks become
   supports for higher ones). Never place into the bot's own two cells, and never place a block that would
   shut the bot in (when the bot is inside the build's box, it checks it can still walk out).
2. Else, ready blocks reachable from **another spot it can walk to**? Walk to the spot that reaches the
   most of them.
3. Else, if the bot is on a tower and the next ready blocks are straight above its reach: **extend the
   tower** (pillar up) just enough.
4. Else, if it's on a tower: **take the tower down** (dig down to the base, picking the blocks back up).
5. Else, ready blocks exist but nothing reaches them: **build a tower**. For the lowest such block, try
   every allowed column within reach of it; the top is the lowest height that reaches it (feet two below
   the block); choose the column that reaches the most waiting blocks per scaffold block.
6. Else (nothing ready): the section is done for now; anything left waits for later sections and the
   final clean-up pass.

Invariant: **at most one tower stands at any time**, and it's always removed before the bot leaves the
section. So the scaffold peak is simply the tallest tower in the plan, and the plan reports it per section
and overall. That number goes into the material list.

**Sections**: the build's footprint is cut into squares (6 × 6 by default, about what one tower reaches),
worked through in a back-and-forth sweep. Blocks that couldn't be placed in their own section are tried
again in each following section that can reach them, then in a final pass over everything.

**Taking a tower down**: the bot stands on top, digs the block under its feet, drops one block (no fall
damage), repeats. It only ever digs cells that the scaffold record says it placed, never a build block.
The drops land on it and are picked up; afterwards it walks over any dropped items within 4 blocks.

**Scaffold record**: every scaffold cell is written to a small file next to the blueprint
(`house.json.survival.json`) the moment it's placed and removed from it when dug. If the bot dies,
disconnects or is stopped, the next run starts by taking down whatever is left in that record (only cells
that still hold the scaffold block).

### 3.6 Rotation (stairs, slabs, logs ...)

In survival the rotation comes from where the player looks and which face/where on the face they click.
The bot sets its look first (`bot.look`, waits two ticks) and then clicks with an exact hit point.

| Block | How it's set |
|---|---|
| stairs | `facing` = the way the bot looks; `half=top` = click the underside of the block above, or the upper half of a side face |
| slabs | bottom: top face below or lower half of a side; top: underside above or upper half of a side; double: second click into the slab |
| logs, pillars, basalt, hay, chains (`axis`) | click a face on that axis (top/bottom for `y`, east/west for `x`, north/south for `z`) |
| wall torch, ladder, wall sign/banner, lever/button on a wall | click the side of the block it hangs on |
| furnace, chest, smoker, glazed terracotta... | faces back at the bot: look the opposite way |
| dispenser, dropper, piston, barrel (6 directions) | same, including up/down by looking down/up |
| observer | looks the same way as the bot |
| doors, fence gates, beds | `facing` = the way the bot looks (door hinge: best effort) |
| trapdoors | side click: `facing` = clicked face, `half` from click height; top/bottom click: faces back at the bot |
| hopper | points into the block clicked |
| standing sign / banner / head (`rotation=0..15`) | from the bot's exact yaw |

After placing, it reads the block back and compares the rotation. If it's wrong it reports it (it doesn't
break and retry in v1, since breaking costs time and some blocks need tools).

Not set in v1 (they need extra clicks after placing): open/closed doors and trapdoors, repeater delay,
comparator mode, note block pitch, lit/powered states, door hinges when the neighbours decide them.
Shapes the game works out itself (fence/pane/wall connections, stair corners, redstone) are left to the
game.

### 3.7 Getting around

No extra library: the planner already knows the walkable spots, so the bot follows its own path cell by
cell (look at the next cell, walk, jump for a step up) with Mineflayer's normal physics. If a step takes
too long (something in the way, a mob), the section is re-planned from the real world. (A full
pathfinding library could replace this later.)

### 3.8 Blocks already in the way

Grass, flowers, snow layers and similar are simply placed over. A real block where the build wants
something else (or wants air) is dug if the bot can break it by hand or with a tool it has, and the drop
is put in a chest at the next trip. If it can't (no tool, too hard), that spot is reported.

---

## 4. Staying alive and being a good guest

* **Hunger**: eats when food drops below 14 if it has food; says once in chat if it's hungry with nothing
  to eat.
* **Getting hurt**: below 8 health it stops, gets down off the tower, says so in chat and waits for
  `!resume`.
* **Night**: on any difficulty but peaceful it stops at dusk, takes the tower down and waits by the
  chests until morning (`--keep-building-at-night` turns that off).
* **Dying**: it respawns, says where it died and what scaffolding is still up, and waits for `!resume`.
  Its dropped items are not chased in v1.
* **Spawn protection / refused placements**: if the server refuses the same placement twice the bot
  skips it, and if it happens a lot it says spawn protection is the likely cause.
* **Ctrl+C / Stop button / `!stop`**: stops after the current block, takes down the tower, saves the
  scaffold record and leaves.

## 5. Resume

Survival mode doesn't need a progress file for the build itself: like place mode it looks at the world and
skips blocks that are already right. The only saved state is the scaffold record (3.5), so leftovers from
a crash are cleaned up first.

---

## 6. Decisions (and why)

1. `--mode survival` is its own mode, not a flag on place mode: the code paths share almost nothing.
2. Dirt pillars are the v1 scaffolding (simplest thing that works everywhere and is easy to remove).
3. One tower at a time, column by column: smallest peak scaffolding without the `H²` work of strategy B.
4. No pathfinding dependency: the planner's own walk graph drives movement, so the plan and the movement
   agree on what's walkable.
5. Missing materials never make the bot leave; it builds what it can, then waits for `!recheck`.
6. Commands are owner-only, checked by UUID where the server gives one.

Added while building it:

7. Doors, gates and other blocks that would close a gap go in last, from outside the build. Without
   this the bot could seal itself in early and then couldn't reach the roof.
8. After the normal passes, a last pass allows a block the wrong way round when no face gives the right
   rotation (for example a sideways log with nothing on either end). It's still placed, and listed at
   the end so you can fix it by hand.
9. If it isn't carrying food, it takes up to 8 of a food item from a chest (never one the build needs)
   and puts what's left back at the end.

## 7. Unsure (to confirm on a real server)

* **Anti-cheat plugins** may object to clicking a face the bot isn't looking at or to placing against the
  face under its feet while jumping. Vanilla and Paper without anti-cheat are fine as far as I know.
* **Exact rotation rules** for a few blocks (observer, hopper, door hinge) come from my reading of the
  game's behaviour, not from testing; the read-back check reports any mismatch.
* **Pillar timing**: the jump-then-place timing works with Mineflayer's physics in tests of other bots,
  but laggy servers may need a slower setting; the bot verifies each level and retries once.
* **Chat sender detection** on servers with chat plugins (they sometimes send all chat as system messages).
  Then only the name-in-message fallback works.
* **Spawn protection** detection is a guess from repeated refusals; the server doesn't say why.
* All of this is tested against a simulated world in `test/`, not yet against a live server.

## 8. Not in the first version

Water/lava/waterlogged blocks, multi-item blocks (candles, pickles, snow layers), state fix-ups that
need extra clicks, Minecraft's scaffolding block, sideways walkways, fighting mobs, picking up its own
items after death, crafting missing blocks from raw materials.
