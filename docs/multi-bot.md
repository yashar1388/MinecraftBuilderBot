# Several bots on one build: design

This is the plan for letting 2 to 8 bots work on the same build at the same time, written
before the code. Section 7 lists the options as they ended up.

## 1. Where more bots help, and where they don't

| Mode | What limits speed | More bots? |
|---|---|---|
| `command` (`/fill`, `/setblock`) | The **server** applies every block on its main thread. One bot can already send far more than the server can apply; `--max-bps` exists to slow it *down*. | **No.** Extra bots would only add load. Command mode and undo always use one bot (the first name); the others don't even join. |
| `place` (creative, flying) | The **bot**: fly to the spot, look, click, wait for the server to confirm. About 3 to 8 blocks a second per bot. | **Yes**, close to N times faster on big builds, until the shared speed limit (`--max-rate`) is reached. |
| `survival` | The **bot**: walking, chest trips, building and removing pillars. | **Yes**. Big builds go roughly N times faster. Small builds gain less because the bots wait for each other near the edges and there's a final pass that only one bot does. |

## 2. One program, several connections

All bots run inside **one Node process**, each with its own Mineflayer connection.

* The work queue, the chest list and the shared speed limit are plain objects in memory, so
  two bots can never both take the same area or the same stack of blocks. Separate processes would
  need file locks for all of that.
* One console, one Ctrl+C, one progress file, one set of chat commands.
* The cost is one CPU core for every bot. Mineflayer's per-bot work is small (physics 20 times a
  second), so 8 bots are fine on a normal computer.

Bots join **one at a time, 1.5 s apart**. Paper and Spigot refuse logins that come too quickly
(`connection-throttle`, 4 s by default), so when a join is refused with "throttled" the bot
waits 5 s and tries again, up to 3 times.

## 3. Splitting the work: areas

The build's footprint is cut into **areas of 8 x 8 columns**, lined up with the world grid
(x and z divisible by 8). Each area covers the **full height** of the build.

Why columns rather than layers or stripes:

* **Support stays inside one area.** Sand, gravel and other falling blocks rest on the block
  under them, which is in the same column, so it's in the same area. The same goes for anything
  stacked straight up. One bot does a whole column bottom-up, which is the order that always works.
* **Bots stay apart.** Two bots working on different areas are usually several blocks apart, so
  they don't push each other, stand in each other's way or block each other's clicks.
* **Small enough to share out evenly.** A bot that finishes early takes the next free area, so a
  fast bot ends up doing more areas than a slow one (simple work stealing). 8 x 8 is small enough
  that a 9 x 9 house still splits into a few areas, and big enough that a bot isn't always walking
  to a new area.

### Taking an area

The queue keeps every area in one of these states: *to do*, *working (by a bot)*, *done*,
*blocked (missing materials)* or *partly done*.

When a bot needs work it takes, in this order:

1. a *to do* area that **doesn't touch** (including diagonally) an area another bot is working on,
   nearest to the bot first;
2. otherwise the nearest *to do* area, even if it touches someone else's. Near the end of a small
   build this is the only way to keep every bot busy. The safety rules in section 4 still hold.

If there's nothing left to take, the bot is finished. In survival mode it puts its blocks back
in the chests first.

### Blocks that need another area: the end pass

Some blocks can't be done inside their own area:

* a block that can only be placed against a neighbour in another area that isn't built yet;
* a torch, sign, button or similar hanging on a wall in another area;
* in survival mode, **doors, gates and other blocks that close a gap**. These wait for the very
  end, so no bot can be shut inside a building that another bot is still working on.

A bot doesn't wait for these. It leaves them in a shared **end pool** and moves on. Once every
area is done, **one bot** (the first one that becomes free) does the end pool with the whole
build in view: everything else is built by then, so every neighbour is in place. The other bots
are finished at that point.

## 4. Keeping bots out of each other's way

Place mode (flying, creative): bots hover 2 blocks above where they place, in their own area.
If a click is refused because another bot is in the way, the block goes back to the end of the
area's list (the place mode retry), then to the end pool. Nothing is given up because of another bot.

Survival mode adds these rules to the planner for each bot:

* **Pillars never go inside another bot's working area**, and never into a spot where any part
  of the build still has to go, whichever area it belongs to.
* **Other bots' bodies count as solid.** A bot never plans to stand where another bot is standing,
  or to place a block into it. Plans are remade after every short stretch, so this stays current.
* **"Can I still get out?" looks at the whole build**, not just the bot's own area, so a bot never
  closes the last gap while it, its pillar **or another bot** is inside. Plans can be a few seconds
  old, so this is checked again right before each block goes in.
* Bots with nothing to do wait **outside** the build, by the chests, and the end pass starts
  only once the other bots have walked out, so a door never shuts anyone in.
* A bot only calls a block "missing" if the chests really have none left **and no other bot is
  carrying any**. Otherwise it waits a moment and plans again.
* If a placement is refused while another bot is standing within 1 block of that spot, it doesn't
  count towards giving up on that block.

## 5. Survival mode: sharing the chests

* **One chest list for all bots.** When a bot plans a trip it *reserves* the stacks it will take.
  Other bots plan around those reservations, so two bots never walk to the same 12 glass. A
  reservation is released when the trip ends (taken or not).
* **One "missing" list.** If an area needs something nobody can find, the bot marks that area
  *blocked* and takes another one. So the whole crew builds everything it can first.
* **One message, one `!recheck`.** Only when no bot has anything left to do does the crew wait.
  It says once in chat what is missing for the whole build, for example "I'm missing 12 Glass,
  30 Oak Planks. Put them in one of my chests and type !recheck". `!recheck` is answered by one
  bot looking in the chests. If something arrived, the blocked areas go back in the queue and
  every bot carries on.
* **Commands apply to the whole crew**, and are taken from the owner only, through the first
  bot (so a command isn't handled once per bot). `!pause`, `!resume`, `!stop`, `!skip` and
  `!status` (which reports every bot's state).
* **Chat is shared too.** One queue for all bots, at most one line every 3 s in total, and the same
  line isn't repeated within a minute (so 4 bots saying "Morning!" is one line). Each bot speaks
  as itself.
* **Pillar blocks**: each bot can have one pillar up, so the dry run asks for
  *peak for one bot x number of bots* (plus a few spare).
* **Scaffold record**: one shared file (`house.json.survival.json`) lists every pillar block that's
  up and which bot placed it. At the start, leftovers from an earlier run are taken down before
  the others start. If a bot disconnects with its pillar up, the bot doing the end pass takes it down.

## 6. Speed limit, crashes and resuming

* **Shared speed limit.** `--max-rate n` caps placements per second for **all bots together**
  (default 20) in place and survival mode. Chat is limited as above. Each bot also has its own
  `--delay`.
* **A bot disconnects** (kicked, timed out): its area goes back to *to do* and another bot will
  take it. In place mode the program tries to bring that bot back once after 10 s. In survival mode
  the rest carry on without it, because a bot that rejoins may have lost its inventory and be
  standing somewhere odd. If every bot is gone, the program stops and you run the same command again.
* **Resuming.** Finished areas are written to `house.json.<id>.bots.json` (the id changes if
  the blueprint, origin, mode or layers change). Running the same command again skips those areas
  and checks the rest. Both modes already skip blocks that are right in the world, so even a
  partly done area costs little. `--fresh` ignores the file. The file is removed when the
  build finishes.

## 7. Options as built

| Option | Default | Meaning |
|---|---|---|
| `--bot-name Name` | `Builder` | Name of the bot when there's one. Same as the older `--username`, which still works. |
| `--bots N` | 1 | How many bots join (1 to 8). |
| `--bot-prefix P` | `Builder` | With `--bots N` and no `--bot-names`: the bots are called P1, P2 ... PN. |
| `--bot-names A,B,C` | - | Exact names, comma-separated. The number of names sets how many bots join. If `--bots` is also given, the numbers must match. |
| `--max-rate n` | 20 | Place and survival mode: at most n blocks placed per second by all bots together. |

The config file keys are `botName`, `bots`, `botPrefix`, `botNames` (a list or "A,B,C") and `maxRate`.
Every name must be allowed on the server: whitelisted if there's a whitelist, opped for command and
place mode, and its own Microsoft account when `--auth microsoft` is used.

## 8. Not in this version

* Several bots in command mode (see section 1).
* Bots working across several computers.
* Splitting one tall area between two bots (one for the top, one for the bottom). Columns
  keep support simple, and in practice builds are wider than they are tall.
