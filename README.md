# mcbuild

A small bot that joins your Minecraft **Java Edition** server as a normal player and builds things from a JSON blueprint or a schematic file (`.schem`, `.litematic`, `.schematic`). No mods and no mod loader: it's a separate Node.js app (built on [Mineflayer](https://github.com/PrismarineJS/mineflayer)) that talks to the server the same way the game does. That means it works on any vanilla server, including singleplayer worlds opened with "Open to LAN".

Supported Minecraft versions: whatever Mineflayer supports, currently 1.8 up to 26.1.

## 1. Install

You need [Node.js](https://nodejs.org) 18 or newer.

```bash
cd minecraft-builder
npm install
npm test          # optional, checks the planner works
```

## 2. Set up your server (one time)

The bot logs in **without a Microsoft account** ("offline mode"), so the server has to allow that. Only do this on a server you own.

1. Stop the server and open `server.properties`:
   ```properties
   online-mode=false
   white-list=true
   enforce-whitelist=true
   ```
   `online-mode=false` lets the bot join without an account. The whitelist is important: with online mode off, anyone can join with *any* name, including yours, so the whitelist is what keeps strangers out. Don't port-forward a server set up like this.
2. Start the server and, in the server console, run:
   ```
   whitelist add Builder
   whitelist add YourName
   op Builder
   ```
   (`Builder` is the bot's default name. Use whatever you set with `--bot-name`. Using several bots? Whitelist and op **every** name, for example `Builder1`, `Builder2`, `Builder3`. See [Several bots](#several-bots).)
   Heads-up: in offline mode your own account gets a different UUID, so your inventory/position may look reset. Use a test world if that matters.
3. The bot needs **op** for command mode (`/fill`, `/setblock`, `/tp`) and to switch itself to creative in place mode.

**Singleplayer:** open your world, press Esc, *Open to LAN*, turn **Allow Cheats** on and note the port it prints. Then run the bot with `--port <that port>`. LAN worlds always accept offline players. If the bot can't run commands, type `/op Builder` yourself once it has joined.

**Want to keep online mode on?** Give the bot its own Microsoft account and run it with `--auth microsoft`; it will show a login code the first time.

## 3. Build something

Preview first (no connection, draws each layer as text):

```bash
node src/cli.js preview examples/tiny-house.json
```

Build it, with the blueprint's corner at world position 100 64 200:

```bash
node src/cli.js build examples/tiny-house.json --origin 100,64,200
```

Or build it right where you're standing (you need to be near the bot, e.g. `/tp Builder YourName` first):

```bash
node src/cli.js build examples/tiny-house.json --origin @YourName
```

Check what it would do without touching the world:

```bash
node src/cli.js build examples/tiny-house.json --origin 100,64,200 --dry-run
```

### Two ways to build

| | `--mode command` (default) | `--mode place` |
|---|---|---|
| How | Sends `/fill` and `/setblock`. Neighbouring identical blocks are merged into one `/fill`. | Flies next to each block and places it like a player would, in creative. |
| Speed | Very fast, a whole house in a few seconds | About as fast as a quick player |
| Block states (`oak_stairs[facing=north]`) | Exact | Ignored (it places the default rotation) |
| Floating blocks | Fine | Needs something next to it to place against; it retries after placing the rest and reports anything it couldn't do |
| Needs | op | creative (it switches itself with op) |

There's also a third way, `--mode survival`, for servers where the bot has no cheats. See [Survival mode](#survival-mode-no-cheats) below. Place and survival mode can also use [several bots](#several-bots) at once.

In place mode, `--move auto` (default) flies short hops and uses `/tp` for long jumps, `--move fly` never teleports, and `--move tp` always teleports.

### Progress and resume

Command mode saves its progress next to the blueprint (`house.json.progress.json`) every few commands. If the bot gets disconnected or you press Ctrl+C, run the **same command** again and it carries on (it redoes the last 20 commands to be safe). `--fresh` starts over. Changing the blueprint, origin or mode also starts over automatically.

Place mode doesn't need a progress file: it looks at the world and skips blocks that are already right, so re-running just finishes the job.

### Export instead of running

```bash
node src/cli.js export examples/tiny-house.json --origin 100,64,200 --out house.mcfunction
```

Gives you a plain list of commands you can paste into a datapack function or command blocks.

## Survival mode (no cheats)

`--mode survival` builds like a normal survival player: no op, no creative, no commands. It takes the blocks out of chests you fill, walks to each spot, and climbs temporary dirt pillars to reach high places, then digs them away again.

```bash
node src/cli.js build examples/tiny-house.json --mode survival --origin 100,64,200 --owner Steve --chests "96,64,196 97,64,196"
```

**Before you start**

1. Put one or more chests near the build and fill them with the blocks. Run the same command with `--dry-run` first: it prints a shopping list, how many pillar blocks it needs, and roughly how many chest trips it will make.
2. Add the pillar blocks to a chest too (dirt by default). It only ever has one pillar up at a time and reuses the same blocks, so you need far fewer than you'd think: the dry run says "needs up to 9 Dirt at once … Bring 11".
3. Leave the bot's inventory empty-ish. It needs free slots to carry things.
4. Make sure the bot is in survival mode (`/gamemode survival Builder`), not adventure.

`--chests` takes chest positions (`x,y,z`, space-separated). Leave it out and it uses every chest within 16 blocks of where the bot joins. `--chest-area x1,y1,z1 x2,y2,z2` uses every chest in a box instead.

**What to put in the chests**: `mcbuild materials <file>` lists every item and how many, biggest first, with stacks, the pillar blocks to bring and roughly how many chest trips it takes. It works the same for blueprints and schematics (`.schem`, `.litematic`, `.schematic`), and for very big schematics too: it counts the blocks layer by layer without loading them all, so a 1042 x 323 x 797 file (268 million cells) takes a few seconds and about 600 MB. It uses the same layers as the build (`--cut-below`, `--cut-above`, `--layers`), and `--scaffold-block`, `--bots` and `--version` (for exact stack sizes). `--json` gives the list as JSON for scripts.

```
node src/cli.js materials castle.schem --cut-below 10
```

How blocks turn into items: a double slab needs 2 slabs; the top half of a door or tall plant, and the head of a bed, come with the other half (no item); wall torches, signs and banners need the normal torch, sign or banner; crops need their seeds (wheat needs wheat seeds, carrots a carrot); air needs nothing. Blocks the bot can't place are listed apart with the reason, and what you'd need to do them by hand: water and lava (a bucket), fire (flint and steel), farmland and paths (dirt plus a hoe or shovel), potted plants (a pot and the plant), and blocks nobody can get in survival (bedrock, barriers, command blocks, light blocks, spawners, portals). Candles, sea pickles and snow with several in one spot are counted once (the bot places one). For builds up to 40,000 blocks the pillar numbers come from the real planner (on flat ground, 10 seconds at most); for bigger or slower ones it's a rough guess (the tallest pillar, up to 64), and the list says so.

**Talking to it in the game chat**

Only the player named in `--owner` can give it commands (it checks the player's account, not just the name). If you leave `--owner` out it uses the name from `--origin @Name`.

| Type | What happens |
|---|---|
| `!recheck` | Look in the chests again. Use this after you've added something it was missing. |
| `!status` | How far it is and what it's waiting for |
| `!skip oak_planks` | Build the rest without that block |
| `!pause` / `!resume` | Stop and wait where it is, then carry on |
| `!stop` | Take the pillar down, put the leftover blocks back and leave |
| `!help` | List these |

You can also whisper them (`/msg Builder recheck`), with or without the `!`.

**When something runs out** it builds everything else it can first, then says in chat exactly what it's missing, for example *"I'm missing 12 Glass. Put them in one of my chests and type !recheck"*. It stays on the server and reminds you now and then (after 2, 5, 10, 20 and 30 minutes, then every half hour), and quietly checks the chests by itself every 10 minutes. `--wait-timeout 60` makes it give up after an hour instead of waiting forever.

**Staying safe**: it waits by the chests at night (`--keep-building-at-night` turns that off), eats food from the chests when hungry, stops and comes down if it gets hurt, and stops if it dies. It never shuts itself inside a building: doors and other blocks that close a gap go in last, from the outside.

**Turning blocks the right way**: stairs, slabs (top, bottom and double), logs, doors, torches on walls, furnaces, chests and most other blocks with a direction come out the right way round. If it really can't (for example a sideways log with nothing to click on either end), it places it anyway and lists it at the end.

**If it gets interrupted**: just run the same command again. It looks at the world, skips what's already there, and first takes down any pillar it left behind. It remembers its pillars in a small file next to the blueprint (`house.json.survival.json`), so it never digs up your own dirt.

**What it can't do yet**: water, lava, fire, portals, farmland and potted plants are skipped (the dry run and `mcbuild materials` list them). It doesn't dig out the ground under a build, use ladders, or fly. It works best on fairly flat, open ground near the chests; a build on the side of a cliff may leave some blocks it can't reach, which it lists at the end. A fully closed box with no way out can't be roofed from inside. The full design and reasoning is in [docs/survival-mode.md](docs/survival-mode.md).

## Several bots

Up to 8 bots can work on one build at the same time in **place** and **survival** mode:

```bash
node src/cli.js build castle.schem --mode place --origin 100,64,200 --bots 3
```

That joins `Builder1`, `Builder2` and `Builder3`. Choose the names yourself with `--bot-names Ann,Ben,Cat`, or change the start of the name with `--bot-prefix Helper` (giving `Helper1`, `Helper2` ...). For a single bot, `--bot-name Bob` sets its name.

**Before you start:** every bot name has to be allowed on the server, the same as one bot: whitelisted, and opped for place mode. With `--auth microsoft`, every name needs its own Minecraft account.

**How they share the work:** the build is cut into areas of 8 x 8 blocks (as tall as the build). Each bot takes a free area, builds it from the bottom up, then takes the next one. A bot that finishes early simply does more areas. They pick areas away from each other when they can, so they don't get in each other's way. Anything that needs a block from another area first (a torch on a wall next door, and in survival mode doors and gates) is left for the end and done by one bot once everything else stands.

**In survival mode** the bots share the chests: they never walk to the same stack, there's one "I'm missing ..." message for the whole crew, and one `!recheck` gets everyone going again. Only the first bot listens for your commands, and they apply to all of them (`!pause` pauses every bot, `!status` shows what each one is doing). Each bot can have its own pillar up, so the dry run asks for pillar blocks for all of them.

**Where it doesn't help:**
* **Command mode always uses one bot.** There the server does the actual work, and one bot can already send more than the server can handle.
* **Small builds.** A build that fits in one or two 8 x 8 areas only keeps one or two bots busy. The dry run tells you how many areas there are.
* **Your server's limits.** All the bots together place at most 20 blocks a second (`--max-rate` changes that), so a busy server isn't flooded.

**If a bot drops out**, its area goes back in the queue and the others carry on (in place mode it tries to rejoin once). Finished areas are remembered next to the blueprint (`house.json.<id>.bots.json`), so running the same command again skips them. `--fresh` starts over.

The full design, including why it splits the work this way, is in [docs/multi-bot.md](docs/multi-bot.md).

## Web page (optional)

Prefer clicking to typing? Start **Block Builder**, a web page for the same tool, styled after the current minecraft.net look (dark surfaces, green bevelled buttons, pixel headings, isometric block art):

```bash
npm run ui          # or: node src/ui.js [--port 8080]
```

then open **http://localhost:8080** (it picks the next free port if 8080 is taken and prints the address). The **Editor** tab lets you draw a build yourself, see [Build editor](#build-editor-draw-your-own-builds).

- Drop a `.schem`, `.litematic`, `.schematic` or `.json` file on the page. The page measures it (size, blocks, building steps, areas, rough time) using the CLI's own `--dry-run`, and updates as you change things. That is also the preview.
- Choose **Build it** or **Remove it**, then work down the **Settings** card. Each part has a plain-language label and a line of help, and parts that don't apply to your choice stay hidden:
  1. **Connection**: server address, port, Minecraft version and how the bots sign in. Blank fields use `mcbuild.config.json`.
  2. **Bots**: a name box for the bot (type any name; the default is `Builder`). In *Like a player* and *Survival* mode you can also pick how many bots join (up to 8) and name each one; empty boxes get `Builder1`, `Builder2`... Several bots share one build by taking turns on 8 by 8 block areas, see [docs/multi-bot.md](docs/multi-bot.md). *Quick build* and *Remove it* always use one bot, because the server is the limit there, and the page says so. A yellow box lists the exact `whitelist add` (and `op`, which survival doesn't need) commands for the names you typed, with a Copy button: every bot name has to be allowed on the server. The how-many control only shows if your CLI has `--bots` and `--bot-names` (the page asks the CLI with `--help`, so it never passes a flag the CLI would reject).
  3. **Mode**: *Quick build* (commands, needs op), *Like a player* (places blocks one by one, needs op) or *Survival* (no cheats, takes blocks from your chests, no op needed). Each card says in one sentence what it does and what it needs.
  4. **Survival setup** (only in survival mode): the owner name that may give chat orders, where the chests are (near the bot, a list of chests, or every chest in a box), the pillar block, how long to wait for missing materials and whether to build at night. It shows the **materials to put in the chests** as a table sorted by amount (item, amount, stacks), with the pillar blocks to bring, the chest trips, the blocks the bot has to skip and why, and a Copy list button. This works for schematics as well as blueprints, also huge ones: the page runs `mcbuild materials` in the background, shows a progress bar while it counts, keeps the answer for the same file and settings, and recounts when you change the layers, *Also clear the empty space*, the pillar block or the number of bots. For builds over 3 million blocks it skips the slower full dry run and takes the numbers from the count. It also explains `!recheck` and the other chat commands.
  5. **Build area**: where it goes (X, Y, Z or next to a player), "Clear the area first", and under *Build only part of it* the layer options, "also clear the empty space inside", "skip unknown blocks" and "start over".
  6. **Speed**: normal, gentle for a laggy server, or custom; the shared blocks-per-second limit for all bots together (`--max-rate`, place and survival); how a place-mode bot moves around.
- Removing a build always uses commands, so the Mode and Survival parts are hidden when you choose **Remove it**.
- **Build it!** shows a little builder putting up a wall block by block, with an XP-style progress bar, percentage and time left. With several bots there is also a small bar per bot showing how many areas it has finished (the CLI starts each bot's lines with `[Name]`), and the overall bar follows the CLI's own `Progress:` line. **Stop** pauses and saves progress; press the button again to carry on.
- Problems are explained in plain words with what to do next (server not reachable, bot not opped, not whitelisted, version not supported, unreadable file...). The raw console is not shown; "Copy debug info" at the bottom of the page copies it for support.
- Removing a build and "Clear the area first" show a warning and ask you to confirm before they run (the page then passes `--yes`, since there is no terminal for the 5 second countdown).

It only listens on `127.0.0.1`, rejects requests from other sites, and only runs `src/cli.js` on files you uploaded (kept in `.ui-uploads/`, safe to delete). One run at a time. The fonts (Monocraft for headings and buttons, Noto Sans for text, both SIL Open Font License; licence in `src/ui/fonts`) are bundled, so it works offline. Text colours meet WCAG AA contrast.

## Build editor (draw your own builds)

The web page has a second tab, **Editor** (**http://localhost:8080/editor**), where you draw a build yourself, block by block or with WorldEdit-style tools, and then hand it to the bots without saving any files.

**Looking around.** The **3D** view shows the build with Minecraft-style blocks; right-drag to turn, middle-drag (or Shift + right-drag) to slide, the wheel to zoom, **F** to fit the whole build. The **Layer** view is a top-down map of one layer (north is up); **Both** shows them side by side. The layer slider (or **[** and **]**) picks the layer you work on: clicking empty space puts blocks on that layer, and **Hide above** (**H**) cuts away everything higher so you can work inside.

**Navigation.** Space + drag pans either canvas. Use **+** and **−** to zoom, **Reset view** to return to the default angle, or **F** to frame the build. Open **Project** for files, exports and material counts.

**Blocks.** Press **/** to search by name or ID, then Enter to pick the first match. Pick a block in the **Blocks** list to put it in the hotbar, then **1-9** switches between hotbar slots. Right-click (or Alt + click) any block to hold it. You can also type any Minecraft block id (with states, like `oak_log[axis=x]`). Blocks the editor has no texture for get a plain colour and show up under *In this build*.

**Tools** (left rail, letter = key):

| Tool | What it does |
|---|---|
| Place **B** / Break **E** | Click to place or remove one block; drag to paint a row on the same level |
| Pick **I** | Hold the block you click |
| Select **S** | Drag over an area (Shift: drag up and down too). Height and "full height of the build" are in the panel. The two corners can also be typed in |
| Fill area **G** | Fills the connected area on one layer (a floor inside walls), inside the build or the selection |
| Line **L** | Drag from one end to the other |
| Box **X** | Solid, hollow or walls only, with a height |
| Circle **D** | Drag from the center to the edge of a one-layer ring. Check **Fill center** for a disk. |
| Sphere **O** / Cylinder **C** | Press on the middle and drag out the size; hollow, dome (top half) and height options |
| Paste **V** | Click where the copy goes; **R** turns it, **M** mirrors it |

What the drag tools will make shows as a green see-through preview before you let go.

**Selection buttons** (like WorldEdit's commands): *Fill* (`//set`), *Clear* (Delete), *Walls* (`//walls`), *Shell* (`//faces`), *Hollow* (`//hollow`), *Replace* (`//replace`, any block, empty space or one block, with the block in your hand), *Copy* / *Cut* / *Paste* (Ctrl+C / X / V), *Turn* a quarter turn and *Mirror* east-west or north-south (stairs, logs and other blocks that point somewhere turn with it), and the arrow pad to *move* the blocks (`//move`), *repeat* them next to themselves (`//stack`) or just slide the selection box. **Ctrl+Z** / **Ctrl+Y** undo and redo every step (up to 300). Press **?** in the editor for all the keys.

**Saving.** The editor keeps your work in the browser, so it's still there next time. **Save** downloads a project `.json` you can open again; **Open** takes a `.json` blueprint or a `.schem`, `.litematic` or `.schematic` (read by the same code the bots use, up to 4 million blocks). **Export .json** writes a blueprint for the CLI, moved so the build's bottom north-west corner is `0,0,0` (that corner goes at `--origin`); same blocks next to each other are merged into boxes so the file stays small. **Export .schem** writes a Sponge schematic (v2), which WorldEdit, Litematica and the bots all read.

**Build it now.** The green button sends the build straight to the bots: choose *Quick build* (commands, op), *Block by block* (creative) or *Survival* (from your chests, with the list of blocks to put in them), type where the bottom north-west corner goes (or a player name) and the server, then **Build it!**. A progress bar shows how it's going, and **Stop** saves the progress like on the build page. *Open in build page* takes the build to the main tab instead, with every setting (layers, speed, several bots, clear the area...). Both tabs remember the server, position and mode you used last. Behind the scenes the build is stored with the uploads (`.ui-uploads/`), so building the same design again carries on where it stopped.

**Java 26.4 palette.** The catalog has 1,309 entries. Air, cave air, void air and structure void are treated as empty. Some entries are technical blocks and cannot be placed in survival. The palette does not change the bot protocol versions supported by Mineflayer.

**Local textures.** The editor uses a local sheet built from your Java 26.4 client. The PNG stays outside Git. On a new checkout, install Pillow in a Python 3.10+ environment and run `python3 scripts/block-atlas.py "/path/to/26.4.jar"` from the project root. On macOS the script defaults to the standard launcher path. Refresh the editor after generating it. Without the sheet the same catalog works with procedural textures. The preview uses representative faces, fixed foliage colors and still frames for animated textures.

**Editor checks.** Run `npm test` for the model and server tests. With Playwright and its Chromium browser installed, `node scripts/check-editor.cjs` also tests browser interactions, redraw after deletion and WebGL recovery.

Good to know: stairs, slabs, fences and the like are drawn as full cubes in the editor, but their real shape and states are kept and built. Everything runs in the browser and on your computer; the 3D view needs WebGL2 (any current browser), and without it the editor falls back to the layer view.

## Blueprint format

A JSON file with a `blocks` list. Coordinates are **relative**: `0,0,0` is the origin you pass with `--origin`. Later entries overwrite earlier ones at the same spot, so you can fill a box and then carve `air` out of it.

```json
{
  "name": "Tiny house",
  "origin": [100, 64, 200],
  "blocks": [
    { "from": [0, 0, 0], "to": [6, 0, 6], "block": "cobblestone" },
    { "from": [0, 1, 0], "to": [6, 4, 6], "block": "oak_planks", "hollow": true },
    { "from": [1, 1, 1], "to": [5, 3, 5], "block": "air" },
    { "x": 3, "y": 3, "z": 5, "block": "wall_torch[facing=north]" }
  ]
}
```

- `{ "x", "y", "z", "block" }` is one block.
- `{ "from", "to", "block" }` is a solid box, add `"hollow": true` for just the shell.
- `block` is the normal Minecraft id: `stone`, `minecraft:stone`, or with states, `oak_stairs[facing=east,half=top]`.
- `origin` in the file is optional; `--origin` on the command line wins.
- The file can also be just the array, without the `{ "blocks": ... }` wrapper.

Unknown block names are caught before anything is built. Without a server you can check them with `preview ... --version 1.21.11`.

The order it builds in: air first (clearing), then normal blocks bottom-up, then blocks that fall (sand, red sand, gravel, concrete powder, anvils, dragon eggs, scaffolding, pointed dripstone) bottom-up once everything that holds them up is there, and finally things that hang off other blocks (torches, doors, signs, ladders...) so a torch on a sand wall still has its sand. A falling block with nothing under it at all in the blueprint will still fall, same as in normal Minecraft.

## Settings

Run `node src/cli.js --help` for the full list. The options come in these groups:

| Group | Options | What they're for |
|---|---|---|
| **Where** | `--origin x,y,z` or `--origin @Name` | Where the blueprint's corner goes |
| **How** | `--mode command` (default), `place`, `survival` | Commands (fast, needs op), flying like a creative player, or a real survival player with chests |
| **Bots** | `--bot-name`, `--bots`, `--bot-prefix`, `--bot-names` | What the bot is called, and how many join (see [Several bots](#several-bots)) |
| **Server** | `--host`, `--port`, `--auth`, `--version` | How to reach the server |
| **Survival** | `--owner`, `--chests`, `--chest-area`, `--scaffold-block`, `--wait-timeout`, `--keep-building-at-night` | See [Survival mode](#survival-mode-no-cheats) |
| **Speed** | `--delay`, `--max-rate`, `--max-bps`, `--sync-every`, `--move` | Slowing down for busy servers |
| **Schematics** | `--with-air`, `--cut-below`, `--cut-above`, `--layers`, `--skip-unknown` | Which part of a schematic to build |
| **Other** | `--dry-run`, `--fresh`, `--clear-area`, `--no-forceload`, `--yes`, `--verbose` | |

Put the ones you always use in `mcbuild.config.json` in the folder you run it from (copy `mcbuild.config.example.json`), so you don't need to type them every time:

```json
{ "host": "localhost", "port": 25565, "botName": "Builder", "auth": "offline", "mode": "command", "delay": 50 }
```

The file uses the same names written in camelCase (`botName`, `bots`, `botPrefix`, `botNames`, `maxRate`, `owner`, `chests`, `scaffoldBlock`, `waitTimeout` ...). Options on the command line win over the file. The older `--username` / `"username"` still work and mean the same as `--bot-name`.

## Undo a build

Built something in the wrong spot? Run `undo` with the **same file and the same `--origin`** you built with:

```bash
node src/cli.js undo examples/tiny-house.json --origin 100,64,200 --dry-run   # see what it would clear
node src/cli.js undo examples/tiny-house.json --origin 100,64,200
```

It works out every position the build put a block in and sets those back to **air** with merged `/fill` commands. Torches, doors and other hanging blocks go first so they don't pop off as items, then everything else from the top down so nothing falls.

Before you use it, know this:
- **It can't restore what was there before.** If you built on top of grass or into a hill, those blocks are gone and undo leaves air.
- Anything you changed inside the build's spots since then is removed too.
- It gives you 5 seconds to press Ctrl+C before it starts (`--yes` skips that).
- By default it only clears spots where the build placed a real block. If you built with `--with-air`, undo with `--with-air` as well.
- It uses commands, so the bot needs op. Progress is saved like a normal build, so if it stops, run it again.

## Schematics (.schem, .litematic, .schematic)

You can build schematics directly, no conversion step needed:

```bash
node src/cli.js preview mansion.schem                 # size + block list
node src/cli.js build mansion.litematic --origin 100,64,200
node src/cli.js build old-castle.schematic --origin @YourName --mode place
```

Or convert one into a blueprint JSON you can edit:

```bash
node src/cli.js import mansion.schem --out mansion.json
```

Supported:

| File | Made by | Notes |
|---|---|---|
| `.schem` | WorldEdit / FAWE 1.13+, Amulet, most download sites | Sponge format v1, v2 and v3 |
| `.litematic` | Litematica | all regions are merged into one build |
| `.schematic` | old MCEdit / WorldEdit (before 1.13) | old numeric ids are mapped to modern block names |

- **Block states are kept** (stair direction, log axis, slab type...). Command mode places them exactly. Place mode ignores them, so for schematics use command mode.
- **Air is skipped** by default, so the build is pasted over whatever is there. `--with-air` also clears the empty space inside the schematic's box.
- **Blocks your server's version doesn't know are skipped** with a warning instead of stopping the build. A few renamed blocks are converted automatically (`chain` ↔ `iron_chain`, `grass` ↔ `short_grass`).
- Chest contents, sign text, banners' patterns and entities (item frames, armor stands, mobs) are not copied.
- The schematic's lowest corner goes at `--origin`.
- Huge schematics work too (tested with a 1042 x 323 x 797 one, 268 million cells). If a few stray blocks hang far below the build (a lava fall, say), the bot points out where the build really starts so you can `--cut-below` them. If the build won't fit under the height limit, it tells you how much to lower your origin.

### Schematics that include the ground

Lots of downloaded schematics were saved with the terrain under them (dirt, stone, even bedrock). The bot spots this and tells you, e.g.:

```
Heads-up: this schematic looks like it includes the ground it was built on: ... under a grass layer at y=26.
  To build just the build on top of your own ground, add --cut-below 26 (keeps the grass layer) or --cut-below 27 (drops it).
```

`--cut-below n` drops the bottom n layers, and layer n is placed at your `--origin` height. Blocks that would end up above the build limit (319) or below the bottom of the world are skipped with a warning, so lower your origin if that happens.

### Picking layers (`--cut-below`, `--cut-above`, `--layers`)

Layer numbers are the file's own: for a schematic, 0 is its bottom layer (`preview` shows the range).

| Option | Keeps | Moves the build? |
|---|---|---|
| `--cut-below 26` | layer 26 and up | yes, layer 26 goes at your origin's height |
| `--cut-above 120` | layer 120 and down | no |
| `--layers 26-80` | layers 26 to 80 (inclusive) | without `--cut-below`, layer 26 goes at the origin's height |
| `--layers 81-` / `--layers 0-80` | 81 to the top / bottom to 80 | same as above |

They can be combined and the tightest range wins, e.g. `--cut-below 26 --cut-above 120`.

**Building in slices.** Keep the same `--cut-below` and `--origin` and only change `--layers`, and every slice lines up:

```bash
node src/cli.js build cathedral.schem --origin 380,84,1380 --cut-below 26 --layers 26-80
node src/cli.js build cathedral.schem --origin 380,84,1380 --cut-below 26 --layers 81-
```

- Each slice keeps its own progress, so stopping and resuming different slices never mixes them up.
- `undo` needs the **same** layer options as the build it's undoing (e.g. undo just the top slice with `--cut-below 26 --layers 81-`).
- Works with `--clear-area` (it clears only the height of the slice you're building), `preview` and `--dry-run`.
- For "up to layer 80" use `--layers 0-80` or `--cut-above 80` (`--layers -80` confuses the command line, `--layers=-80` works).

### Big builds

Command mode is built for big pastes:

- **Region by region.** The build is split into 128x128 areas (8x8 chunks). The bot teleports once to each area, keeps its chunks loaded with `/forceload` while it works there, finishes it completely, then moves on. (The classic cathedral went from 6,472 teleports to 15.)
- **Bigger boxes.** Boxes can be any shape up to the 32,768-block `/fill` limit, and a common block is allowed to "overpaint" spots of rarer blocks that get placed straight after (a brick wall with windows = one `/fill` + the windows). The cathedral went from 262k to 200k commands.
- **Batches.** Commands are sent back to back. Every `--sync-every` commands (default 50) the bot waits until the server has actually handled them, so a busy server slows the bot down instead of getting flooded. `--max-bps` (default 20000) caps blocks changed per second. Ops never get kicked for command spam.
- If a chunk still wasn't loaded in time, that region is automatically redone once.
- Progress with speed and time left is printed every few seconds. Ctrl+C is safe: run the same command again and it restarts the region it was in.
- If the server lags, try `--delay 5 --sync-every 20 --max-bps 5000`. If you stopped it hard and chunks stay loaded, `/forceload remove all` clears them.

### Clear the area first (`--clear-area`)

Off by default. With `--clear-area`, before building each region the bot sets **everything** inside the build's footprint, from the build's lowest block up to its highest, to air (top-down, so sand above doesn't fall in). Use it to paste into a hill or forest without old terrain poking through.

```bash
node src/cli.js build castle.schem --origin 380,84,1380 --cut-below 26 --clear-area --dry-run   # shows how much it clears
node src/cli.js build castle.schem --origin 380,84,1380 --cut-below 26 --clear-area
```

- **It deletes whatever is in that box**: terrain, trees, other builds. You get a 5 second countdown (`--yes` skips it).
- The footprint is the build's rectangle (per region), not its exact shape.
- Undo can't bring cleared stuff back, it only removes the build's own blocks.
- Works with `--cut-below` (the box starts at the lowest layer you kept). Command mode only.

### Where to get schematics

Only use ones the creator shares for download, and credit them if you show the build off.

- [Planet Minecraft](https://www.planetminecraft.com/projects/) - huge free collection. Open a project and look for a "Schematic" download.
- [MinecraftMaps schematics](https://www.minecraftmaps.com/schematics) - houses, castles, megabuilds.
- [BuiltByBit](https://builtbybit.com/tags/schem/) - mostly paid, high-quality server builds.
- Make your own: build in singleplayer, select it with WorldEdit (`//pos1`, `//pos2`, `//copy`, `//schem save name`) or save it with Litematica, then build it on your server with this bot.

## Newer Minecraft versions (e.g. "No data available for version 26.4")

The bot can only speak Minecraft versions that Mineflayer supports (run `node -p "require('mineflayer').latestSupportedVersion"` to see the newest). New versions usually get support a few weeks after release. Until then you have two options:

1. **Update**: `npm update mineflayer minecraft-protocol minecraft-data`, then try again.
2. **Use ViaProxy**, a standalone translator that sits between the bot and the server (no server mods):
   - Download the latest `ViaProxy-*.jar` from [its releases page](https://github.com/ViaVersion/ViaProxy/releases) and run it with Java (`java -jar ViaProxy-*.jar` opens a window, `java -jar ViaProxy-*.jar cli --help` shows the headless options).
   - Set the **server address** to your real server, the **server version** to your server's version (check it's in ViaProxy's list), and **authentication** to none/offline. Start it. By default it listens on port 25568.
   - Point the bot at ViaProxy and tell it to use a version Mineflayer knows:
     ```bash
     node src/cli.js build examples/tiny-house.json --origin 100,64,200 --host localhost --port 25568 --version 26.1
     ```
   Your server still needs `online-mode=false` and the bot whitelisted and opped, same as before.

## Good to know

- `/fill` only works in loaded chunks, so command mode teleports the bot near each part of the build before sending commands.
- Ops aren't kicked for sending commands quickly. If you lower `--delay` a lot on a slow server and see lag, raise it again.
- Place mode keeps the bot hovering above the layer it's building. Big terrain in the way can block it; `--move tp` avoids that.
- `/fill` can do at most 32,768 blocks at a time; bigger boxes are split automatically.
