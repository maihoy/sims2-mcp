# sims2-mcp

A live **Model Context Protocol** server for **The Sims 2 Legacy Collection**.

It lets a language model in any MCP client (Claude Desktop, Cursor, OpenCode, Antigravity, …) watch a loaded lot in real time — every Sim's needs, mood, skills, hobbies, wants and fears, and the state of the house — and gently direct the Sims of the active household through their normal pie-menu interactions.

The model plays like a co-player: it sees what you see, starts sensible or funny actions, comments through in-game notifications, and never touches visitors, shopkeepers or technical NPCs. It is a co-player or a commentator, not an autopilot: it will not take the Sims off your hands entirely — [why, below](#a-co-player-not-an-autopilot).

- No npm dependencies: Node.js built-ins only.
- Nothing is injected into the game process and nothing in the game's install folder is changed. The bridge talks through files and through the game's own scripting.
- The one game object it adds is built on your machine from a stock object of your own game files.
- A safe mode for a save that matters, a `wait` that lets time pass without polling, and a ready block for Claude Desktop, Cursor, OpenCode and Cline (`tools/mcp-config.js`).

## How it works

```
MCP client (a language model)
   │ stdio JSON-RPC
mcp\server.js                    reads pie-menu tables straight from the game packages
   │ files in <Documents>\EA Games\The Sims 2 Legacy\llm_bridge\
TS2-Extender (LazyDuchess)       loads two Lua scripts:
   ├─ zz_llm_probe.lua           every frame: writes state.txt and objects.txt, runs simple commands
   └─ "Controller - LLM Bridge"  a tiny global object in Downloads; queues interactions in the game's script thread
```

There are two channels, because of how the game works:

- **Per-frame commands** — notifications, cheats, needs, teleporting. The Extender's frame callback runs them. They are fine for simple calls; running game scripts from that callback crashes the game.
- **Game-thread commands** — queueing a pie-menu interaction, writing a simulator global. They are handed to a small global object whose script does the work inside the game's own script thread, the way mods do it.

Details, file formats and the reasons behind every rule: [docs/HOW_IT_WORKS.md](docs/HOW_IT_WORKS.md).

## Requirements

- **The Sims 2 Legacy Collection**. Written and tested against executable version **1.18.0.189**.
- **TS2-Extender 1.0.0** by LazyDuchess — <https://github.com/LazyDuchess/TS2-Extender>. It is not bundled; install it first, as its README describes (the Legacy Collection needs the `winmm.dll` loader variant).
- **Windows 10 or 11** and **Node.js 18 or newer**.

## Install

1. Get this repository (clone it or download the ZIP).
2. Run

   ```
   node tools\install-bridge.js
   ```

   It copies four Lua scripts into `<Documents>\EA Games\The Sims 2 Legacy\` (the per-frame bridge, the script of the controller's thread and the one it runs inside a Sim's context), builds `Downloads\llm_bridge_controller.package` from a stock object of your game - the controller with the two trees that run a game function as a Sim (`cheat_sim`, `run_game_function` with `as_sim`) - and makes sure the object's id and the instances it adds are used by none of your packages. A controller package built before 2026-12-22 has no such trees: run the installer again after closing the game.
   - `--dry-run` shows the plan and writes nothing.
   - `--uninstall` removes exactly the files it added.
   - It never writes into Downloads while the game is running.

   The game is looked up in the usual install locations. If it is elsewhere, set `SIMS2_GAME_ROOT` to its folder (the one that holds `Base`, `EP1`…`EP9`).
3. Optional, for live wants and fears and for live memories: run `tools\build-read-wants.cmd` (needs only the C# compiler that ships with Windows). Without it everything works except `get_sim_wants`, and `get_sim_memories` reads the saved neighborhood only. Run it again after updating the repository.
4. Register the server with your MCP client. `node tools\mcp-config.js <claude|cursor|opencode|cline> [--safe] [--functions]` prints the block for one of them with the paths of this computer filled in (`--json` prints only the block; `--safe` starts the server in [safe mode](#safe-mode)). By hand, these are the four — all paths may be absolute:

   **Claude Desktop** (`%APPDATA%\Claude\claude_desktop_config.json`; Claude Code reads the same entry under `mcpServers` of `.mcp.json`):

   ```json
   {
     "mcpServers": {
       "sims2": {
         "command": "node",
         "args": ["C:\\path\\to\\sims2-mcp\\mcp\\server.js"],
         "env": { "SIMS2_GAME_ROOT": "D:\\The Sims 2 Legacy" }
       }
     }
   }
   ```

   **Cursor** (`.cursor\mcp.json` of the project, or `%USERPROFILE%\.cursor\mcp.json` for every project): the same block.

   **OpenCode** (`opencode.json(c)` of the project, or `~/.config/opencode/opencode.json(c)` for every project):

   ```json
   {
     "$schema": "https://opencode.ai/config.json",
     "mcp": {
       "servers": {
         "sims2": {
           "type": "local",
           "command": ["node", "C:\\path\\to\\sims2-mcp\\mcp\\server.js"],
           "environment": { "SIMS2_GAME_ROOT": "D:\\The Sims 2 Legacy" }
         }
       }
     }
   }
   ```

   **Cline** (the file that *MCP Servers → Configure → Configure MCP Servers* opens; `~/.cline/data/settings/cline_mcp_settings.json` for the CLI):

   ```json
   {
     "mcpServers": {
       "sims2": {
         "command": "node",
         "args": ["C:\\path\\to\\sims2-mcp\\mcp\\server.js"],
         "env": { "SIMS2_GAME_ROOT": "D:\\The Sims 2 Legacy" },
         "disabled": false,
         "autoApprove": ["get_game_state", "wait", "get_sim_wants", "get_sim_memories", "list_objects", "get_object_actions", "bridge_status"]
       }
     }
   }
   ```

   `autoApprove` lets Cline run the tools that only read without asking; whatever acts still asks. `SIMS2_GAME_ROOT` is needed only when the game is not in its usual place; leave `env` / `environment` out altogether then.

   Environment variables (all optional): `SIMS2_GAME_ROOT`, `SIMS2_USER_DIR` (defaults to `<Documents>\EA Games\The Sims 2 Legacy`), `SIMS2_BRIDGE_DIR`, `SIMS2_DOWNLOADS_DIR`, `SIMS2_SAFE_MODE`, `SIMS2_ALLOW_GAME_FUNCTIONS` (= `1` offers `run_game_function`).

## First run

Start the game and load a household. Ask the client to call `bridge_status`: `gameRunning: true` and a growing `controllerAttributes` loop counter mean that both channels are alive. If the state is stale, the scripts are not loaded: check that `TS2Extender.asi` is in the game's `EP9\TSBin`, then call `bridge_status` with `reload_scripts`.

Then tell the model how you want it to play, in the system prompt of the client. The descriptions of the tools carry what a model must know about the bridge: the scale of the needs (−100..+100, a Sim is at ease down to −60), who fills a pet's dish, what is refused on a pause, which cheat tool does what and what was tried in play. A prompt is text, not a fence: what it asks of the model the model may still do — the fence is [safe mode](#safe-mode), and it covers what goes through the server.

## Tools

| Tool | What it does |
|---|---|
| `get_game_state` | Clock, speed, pause, free will, family funds, lot type, `lotHealth` (fires, broken objects, dirty plumbing, dirty dishes and spoiled food, puddles, weeds, roaches, bills, clutter, food in fridges, vehicles), every Sim (role, `lifeStage` — baby, toddler, child, teen, adult or elder; `age` is the game's code for it, not a number of days —, needs, skills, personality, zodiac sign, biography as of the last save, aspiration, 10 hobbies, 18 interests, current interaction, queue, `queueLength` — how many interactions wait behind the running one — and `idle`, nothing running and nothing queued) and relationships. Needs run from −100 to 100 and **0 is the middle of the bar**: by the game's own checks a Sim is at ease down to −60, complains below −60 and fails at −99 — act below −60, never over a value near 0. |
| `wait` | Lets game time pass without polling: sleeps up to 50 seconds and answers with a small summary — the clock, and for every controllable Sim `idle`, what it is doing and what is queued, its mood and its lowest need. At once when the game is paused or not reporting; before the time is up when the Sim `sim_id` is idle (never within the first 4 seconds, for the state may be 3 seconds old) or a controllable Sim has a need at or below `stop_on_low`. Sends nothing to the game. |
| `get_sim_wants` | Live wants, fears, locked wants and the lifetime want of each household Sim, in English and in the game's language. Needs `read_wants.exe` (step 3 of the install). |
| `get_sim_memories` | The memories of Sims: what happened, with whom, whether it was good or bad, and when — in English and in the game's language. By default live from the running game for the Sims it has loaded (with the moment they were read), and the last save with dates for the others. The live part needs `read_wants.exe` (step 3 of the install). |
| `list_objects` | Objects of the lot with condition fields; filters by name, room, category, broken or dirty. The list is a snapshot; one older than 15 seconds is asked for again from the game by itself (`refreshed: true`), `refresh: false` reads it as it is. |
| `get_object_actions` | Pie-menu interactions of an object or a Sim: the `action_id` to queue, its name, and `ages` — the stages of life the line is flagged for (the game refuses a Sim outside them) —, read from the game's files and from Downloads, custom content first, as the game does. An object without a table of its own gets the menu of its own group (`menuGroup`), a group without any the menu of its semi-global. Lines with `hidden: true` are not pie-menu entries but the internal parts of an interaction (a menu's choice, a state): their parent is queued instead, usually with `p0` = the chosen Sim. Comes with hints for what is easy to misread: a crib, a fridge and a bed where a baby or toddler is concerned, a puddle, a phone, a pet's dish (a Sim fills it, the pet eats). In safe mode the starred debug lines are left out even with `include_debug`. With `include_debug` come, on a Sim, the lines `Spawn.../<object>` that create Maxis's test objects next to the Sim (`spawnHint` lists them) where a mod makes that menu available — see [Cheats](#cheats-the-cheat-tools-the-spawn-menu-and-the-mods). |
| `push_interaction` | Queues an interaction for a Sim. Works while the game runs unpaused; when the game refuses it because the Sim's stage of life is not among the line's `ages`, the error says so. For a baby or toddler the older Sim is the one who acts, with `p0` = the child's Sim id: on a crib `0` Put To Bed, on a fridge `10` Baby Bottle (a toddler) or `4` Feed Baby (a baby). After a push, `wait` and look at the Sim's `queue` and `currentInteraction`. In safe mode a starred debug line is refused. |
| `cancel_interaction` | Cancels a waiting interaction of a Sim's queue. |
| `cancel_current_interaction` | Stops an endless current interaction (sleeping, reading, swinging). |
| `set_motive` | Sets one need from −100 to 100. Not offered in safe mode. |
| `get_global` / `set_global` | Reads or writes a simulator global, for example `"Free Will"` or `"Speed"`. In safe mode `set_global` takes only these two, by name. |
| `show_notification` | Shows a text banner in the corner of the game screen. |
| `run_cheat` | Runs a console command, as typed into the cheat bar. Not offered in safe mode. |
| `cheat` | The console cheats of this game by name, with the value checked — `money`, `max_motives`, `motive_decay`, `aging`, `lock_aspiration`, `aspiration_points`, `aspiration_level`, `unlock_career_rewards`, `force_twins`, `set_hour`, `slow_motion`, `show_headlines`, `control_pets`. For `money` the funds are read again. Not offered in safe mode. |
| `set_sim_data` | Writes a skill, a personality trait, the zodiac sign, the aspiration score, the school grade, the career level, job performance, influence, the hobbies, the interests or the fatness straight into a Sim — what the manipulators of the mods do, without the object. Other fields are refused. Not offered in safe mode. |
| `set_relationship` | Sets the relationship Sim A holds towards Sim B: `ltr`, `str` (−100..100) and the marks crush / love / going_steady / engaged / marry / enemy — the Relationships section of the manipulators. Written with the game's own `SetNeighborRelationship`; one-way. Not offered in safe mode. |
| `cheat_sim` | The lines of the manipulators that change a Sim itself, as named actions run in the Sim's own script context: become / cure `vampire`, `witch`, `plantsim`, `zombie`, `werewolf`; `make_selectable`, `make_unselectable`, `move_in`; `set_aspiration`. Plantsims and zombies only from adults (younger Sims get a broken panel). `make_selectable` and `move_in` are for a visitor, `make_unselectable` for a member of the household with a portrait; all three are refused for a technical NPC — the maid, a delivery, a ghost —, which would break. Not offered in safe mode. |
| `age_up` | Sets the days left in the stage of life to 0 and pushes the Sim's own "Grow Up": the next stage about half a minute later. Refused for elders. Not offered in safe mode. |
| `list_game_functions` | The global functions of the game by name (about 1,400) with the recipes a cheater uses: which function, on which object, with which parameters. |
| `run_game_function` | Runs one of them in the game's script thread — from the controller (parameters and Stack Object), or with `as_sim: true` in the script context of a Sim ("My" is the Sim: what changes a Sim itself needs it), or with `guid` a private tree of an object type (the potions' cures). Only while the server is started with `SIMS2_ALLOW_GAME_FUNCTIONS=1` (or `--allow-functions`); functions that kill, break or delete are refused by their name, as whole words. Not offered in safe mode. |
| `teleport_object` | Moves a Sim or an object to a tile. Not offered in safe mode. |
| `bridge_status` | Health of the bridge, loop counters of the controller, the stale-command protection of both sides, the state of the action catalog and whether safe mode is on; can hot-reload the Lua scripts. `threadError` is an error of the controller's thread that is not over — nothing of the game thread has answered since it was written, and the `Ping` this call sends was not answered either; an error the thread has run past since is `lastThreadError` with `recovered: true`. |

### Action ids

`action_id` is the string index of a line in the object's pie-menu table. `get_object_actions` lists them for anything on the lot, each with `ages`, the stages of life the line is flagged for: the game refuses a Sim outside them, so compare `ages` with the Sim's `lifeStage` first. Some that were tried in the game:

| Object | `action_id` = interaction |
|---|---|
| Toilet | `0` Use, `2` Clean, `4` Unclog |
| Bath or shower | `0` Take a Shower, `1` Clean, `2` Repair |
| Bed | `0` Sleep, `2` Make Bed, `4` Relax |
| Fridge | `0` Have a Snack, `2` Have Meal, `3` Serve Meal — meals need `p0` = the id of a hidden `Food - … - Menu` object: `list_objects` with `category: 40` |
| Puddle | `1` Mop Up |
| Roaches | `0` Spray |
| Homework | `2` Do Homework |
| Food delivery | `0` Put Away |
| Another Sim | `29` Greet, `139` Talk…/Chat, `533` Talk…/About Hobby, `127` Entertain…/Joke, `150` Play…/Tickle, `91` Hug…/Friendly, `56` Hug…/Romantic |
| Baby or toddler | An older Sim does everything, with `p0` = the child's Sim id where it is given: on the child `97` Change Diaper, `88` Snuggle, `79` Cuddle Baby, `171` Play With Baby; on the crib `0` Put To Bed, `2` Get Sleeper Out; on the fridge `10` Baby Bottle (a toddler), `4` Feed Baby (a baby). `460` Toss In Air is the pets' line, and a toddler cannot use a bed. |
| Pet food dish | `1` Fill Bowl, `2` Clean, `3` Call To Eat — for a Sim who is a child or older. `0` Eat is the pet's own line: push it with `sim_id` = the pet's id, or leave the pet to eat by itself once the bowl is full. |
| A pet | A pet of the household is a controllable Sim. Its lines in the Sim's menu are those flagged for the animals: `451` Ask For Love…/Stroke, `438` Play…/Finger Wiggle, `454` Play…/Cat Teaser, `455` Ask For Food, `459` Pounce, `460` Toss In Air. |

### Cheats: the cheat tools, the `Spawn...` menu and the mods

The models that played on 2026-12-21 used the mods' cheat objects only when the player put them on the lot. The server now carries the three things those objects are made of:

- **The console, by name** (`cheat`). The cheat table of this game was read from its executable, every entry with its help text: `money [+/-][value]` (adds to or subtracts from the family funds), `maxMotives`, `motiveDecay [on/off]`, `aging [on|off]`, `lockAspiration [on/off]`, `aspirationPoints [num]`, `aspirationLevel [0-5]`, `unlockCareerRewards`, `forcetwins`, `setHour [0-23]`, `slowMotion [0-8]`, `showHeadlines [on|off]` — the four about aspiration and career act on the Sim the player has selected. `kaching`, `motherlode` and `familyFunds` stay with `run_cheat`. Of all of these only `maxMotives` was tried through the bridge in play.
- **The fields of a Sim, written straight in** (`set_sim_data`): skills, personality, zodiac sign, aspiration score, school grade, career level, job performance, influence, hobbies, interests, fatness — the bridge's `SetPData` command; tried in play on 2026-12-21/22 for a skill, a personality trait, the zodiac sign, the school grade and the fatness. The stage of life, the family and the NPC flags are refused.
- **Relationships** (`set_relationship`): written with the game's own `SetNeighborRelationship` / `SetFlag` — tried in play on 2026-12-22 (LTR, STR and the marks; the trees of the game for this change nothing when they run from the controller).
- **A tree run as the Sim** (`cheat_sim`, `run_game_function` with `as_sim`): the controller's tree `Sub - In Sim Stack` starts `LLM Bridge - In Sim` in the stack of the Sim, and there the game's own functions act with My = the Sim (see [HOW_IT_WORKS](docs/HOW_IT_WORKS.md), section 14). Tried in play on 2026-12-22: a teen became a vampire and was cured by the game's potion (with the memory), an elder became a witch and was dewitched, a visitor became selectable and moved in, the aspiration was changed with the game's own `Aspiration - Cheat` (new wants), and a man became pregnant by a Pollination Technician (`Pregnancy - Make Pregnant`: her neighbor id, the father's, her object id — the father was nID 368 "PT Vienna"). Plantsims and zombies are for adults and elders only — a teen got the flag and a broken panel, `cheat_sim` refuses younger Sims.
- **The global functions of the game, by name** (`run_game_function`, `list_game_functions`): `Long Term Aspiration - Modify Points`, `Wants - Refresh All - Recalc`, `Pregnancy - Make Pregnant`, `Move In - Normal`… — the calls the manipulators are made of; `list_game_functions` gives the recipes and what was tried in play. **Switched off unless the server is started with `SIMS2_ALLOW_GAME_FUNCTIONS=1`**: from the per-frame callback of the bridge `RunTree` crashed the game twice (that callback is never used for it); from the game's script thread it was tried in play on 2026-12-22 without a crash. Needs the controller package built with `tools\build-controller.js` of 2026-12-22 or later for `as_sim`. Functions whose name speaks of killing, breaking or deleting are refused by their name, as whole words: as a part of a word, `kill` refused every `Skill - …` function until 2026-12-22. "Break Up" ends a marriage, not an object: `Marriage - Break Up` is allowed.

`age_up` sets the days left in the stage to 0 and pushes the Sim's own "Grow Up" (229 in the Sim's menu) — tried in play on 2026-12-22 (a child became a teen); refused for elders.

Then the objects themselves. The Sims of this game carry a `Spawn...` menu — Maxis's own test-object spawners (lines 246–561 of the Sim's table, named `Spawn.../…` in the game's own text), which a package in Downloads makes available by taking their test functions away. `get_object_actions` on a Sim reads the table the game reads (custom content first, see [HOW_IT_WORKS](docs/HOW_IT_WORKS.md), section 13): with `include_debug: true` the `Spawn.../…` lines are there, and `spawnHint` lists them with their numbers. Pushed on a Sim with `object_id` = that same Sim, a line is meant to create the named object next to the Sim: `255` Tombstone of L and D, `361` Sim Modder, `266` Memory Manager, `270` NPC and Townie Maker, `429` Badge Juicer, `561` Genie Lamp, `485` Wishing Well, `506` Voodoo Doll… The menus of the cheat objects the mods add — Sim Manipulator with its fifteen manipulators, Sim Blender, the InSIMenator with its adjustors — `get_object_actions` reads like any object's. Most of what they hold, `cheat_sim`, `set_sim_data`, `set_relationship`, `cheat` and `run_game_function` do without the objects (see [Cheats](#cheats-the-cheat-tools-the-spawn-menu-and-the-mods)). Three of these lines kill or break (`258` Rodney's Death Creator, `259` NPC Killer, `261` Break Inducer); safe mode refuses every `Spawn...` line, being debug lines, and every cheat tool.

**Not tried in play yet** (2026-12-22): spawning an object through `push_interaction`, which lines of a cheat object act at once and which open a dialog for the player, most of the console cheats as to their effect (the console takes them), `Marriage - Get Engaged/Married`, `Marriage - Break Up`, `Family - Set Relation`, `Cure Lycanthropy`, and the werewolf transformation itself; the pregnancy itself is verified as begun, the birth is not seen yet. `cheat_sim` with `make_selectable`, `move_in` and `make_unselectable` was tried in play as raw commands only: through the tool the three ran so far against the pretend game of the hazard test — which answers like the script of the controller, and so showed that the tool sent two of their commands with too few parameters (fixed on 2026-12-22).

The crib and fridge lines for a child were read from the game's own tables and scripts and are to be tried in play at the first toddler; the rest were tried in the game.

Ids of objects and Sims change when another lot is loaded; read them again with `list_objects` and `get_game_state`.

## Behaviour and safety

- **Only members of the active household can be directed.** Visitors, unselectable Sims and technical NPCs are refused both by the server and by the controller in the game; they can still be the *target* of an interaction. The one thing a visitor may get is the tree that makes it join the household (`cheat_sim` with `move_in`, or `make_selectable` for its portrait alone); a technical NPC is refused that too, by the server and once more by the controller, for one that gets a portrait breaks.
- **No command is ever left for later.** If the game is not reporting (closed, loading) or is paused, nothing is sent. If the game stops answering half-way, the command is taken back. Leftovers of an earlier session are thrown away and listed in `bridge_status`. And every command carries the second it was written: the scripts in the game refuse one that is older than 15 seconds (30 in the game's script thread, which only runs while the game is unpaused), so even a server that is killed outright cannot leave a command for the game to run hours later, on another lot. The clock the scripts have is shown by `bridge_status` (`commandClock`).
- **`run_cheat` runs any console command.** The server does not judge; the client and its prompt do — unless safe mode is on.
- **`wait` sends nothing to the game.** It reads the report the game writes anyway, every 3 seconds; that is also its resolution.
- **A prompt is text, not a fence.** What it asks of the model — no step in a romance without a yes, no repair that can go wrong, no order that costs money — the model may still do; the fence is [safe mode](#safe-mode), and it covers only what goes through the server.

### Safe mode

For a model that is tried on a save that matters, the server can judge too: `SIMS2_SAFE_MODE=1` in its environment, or `--safe` on its command line (`node tools\mcp-config.js <client> --safe` adds the first). Then:

- `run_cheat`, `cheat`, `set_motive`, `teleport_object`, `set_sim_data`, `set_relationship`, `cheat_sim`, `age_up` and `run_game_function` are **not offered at all**: left out of the tool list, and refused if called all the same;
- `set_global` takes only `"Free Will"` and `"Speed"`, by name;
- the starred debug lines of a pie menu are neither shown (`get_object_actions` leaves them out even with `include_debug`) nor queued (`push_interaction` refuses them);
- the client is told at once — the first thing it reads from the server says so — and `bridge_status` reports `safeMode`.

Everything else is as before: reading, notifications, cancelling and the ordinary pie-menu interactions, which the game's own tests guard anyway (the test tree of a line, the flags of the stage of life). Maxis stars some ordinary lines as well, the care for toddlers among them (`*Teach To Walk`, `*Teach To Talk`, `*Toss In Air`): in safe mode those are refused too. Deleting, selling and building are not in the bridge at all, safe mode or not.

## A co-player, not an autopilot

For two reasons this server does **not** give the model full control of the Sims, and is not meant to. It does its job as a **commentator or a co-player**: it watches, comments, and now and then nudges a Sim towards something useful or funny.

**Free will fights back.** With the game's free will on, a Sim now and then drops what the model has just queued: the interaction is accepted, shows in the queue — and a few seconds later it is gone, because an urgent need sent the Sim elsewhere on its own. This was seen twice on one lot with "Have a Snack" at the fridge. It can be switched off — `set_global` with `"Free Will"` = `0`, until the lot is reloaded — but from then on the model alone has to look after every need of every Sim, all day long, and then the second reason bites.

**The model sees the game only when it looks.** It learns what is going on by calling `get_game_state`, and the state is refreshed every 3 seconds of real time, whatever the game speed is. Between two calls the game keeps running: at the top speed a game hour goes by in a handful of exchanges with the model, so a Sim can wake up, the carpool can come and go, or a fire can start before the model has reacted. What follows from this:

- the faster the game runs, the more often the state has to be read — and time between looks is passed with `wait`, not with more reads, which only show the same 3 seconds;
- before something that depends on time (work, school, a birth, a repair) it is better to slow the game down or to ask the player to pause it;
- a pause is the player's: while the game is paused the model cannot queue interactions or change globals, because they go through the game's own script thread, which stands still. Unpausing is up to the player.

So keep the game at a speed the model can keep up with, and let it read the state often. Then co-playing works well; an autopilot it is not.

## Limits and known gaps

- The structure offsets of the wants reader fit `Sims2EP9.exe` 1.18.0.189 only. With another version `get_sim_wants` says that the simulator was not found; nothing else is affected.
- `list_objects` reads a snapshot the game wrote. A snapshot older than 15 seconds is asked for again by itself; `ageSeconds` tells how old it is and `refreshed` whether that just happened. An object id that is not in a fresh snapshot makes `get_object_actions` ask once more. Things that look alike carry a `kind` (puddle, dish, weeds, phone…) and `get_object_actions` adds `hints` for them: a puddle is mopped up, a dish is cleaned up, and the entries around them are for pets.
- **A particular Sim cannot be called or invited through the bridge.** The phone's "Call" opens the menu of calls on the player's screen, and the player chooses. Leave phone calls to the player.
- **What the sessions of 2026-12-21 ran into is in the tool descriptions:** interactions dropped by free will, refusals by stage of life, polling the state; they are to be tuned in play. A biography is read once per lot from the saved neighborhood and appears in `get_game_state` a few seconds after the first call; a Sim made since the last save has none until the server is started again.
- `wait` is at most 50 seconds a call, well inside the request timeout of an MCP client, and sees the game with the 3 seconds of the state report.
- **Some commands never get an answer.** In the co-player sessions of 2026-12-21 a push now and then was not answered by the controller within 25 seconds, so it was taken back: with a pet or a visitor as the *target* (petting, "Cat Teaser"), and twice a "Repair" of a broken toilet. Six models met it; the cause is not found. Do not repeat such a push: tell the player, who can click it.
- **A package that replaces the Sim's pie menu with the table of an older game** leaves the lines of the later packs without text. The server gives such lines the game's own name, marked `unnamed`, and says so in `note`. On the installation this was written on that is so for 50 lines (`Walk to Work`, `Walk to School`, `Kiss.../Suck Face`…) — the package is `S2L_teen_woohoo_BASICAPARTMENTS.package`, and in the game's pie menu those entries are blank.
- **Memories: live where the game holds them, the last save elsewhere.** `get_sim_memories` reads the list the running game keeps for every Sim it has loaded (on the lot or visiting): what is happening right now, before any save. A live record has no date, and a Sim who has no memories yet cannot be told from one who is not loaded — for both the tool falls back to the saved neighborhood, which is as of the last save (verified: after one save the whole session — a first kiss, an engagement, a wedding — was there). Live and saved can differ in both directions: after that save the game went on, and a lost fight had been replaced by a won one in the live list. `source: "saved"` or `"live"` asks for one of them.
- `get_object_actions` resolves an object the way the game does: every package is read in load order (the game's own first, then Downloads, where the files of a folder come before its subfolders), and for one GUID the definition read last wins — so a default replacement in Downloads is found, not the stock object it replaces. Object definitions are not only in `objects.package`: the stuff packs keep theirs in `StuffPack\Objects\SPObjects.package`, later packs override single objects in `Overrides\*.package`, and the former Holiday editions live in `Catalog\Bins\H05/H06.bundle.package` of the Base game; all of them are read. A replacement that brings no pie menu of its own gets the menu of the game's package, and the answer says so (`menuSource`). An object whose definition names no table of its own (index `0xFFFF`) gets the pie menu of **its own group** (`menuGroup`, `menuInstance`): in this game every object group carries its family's menu, and one semi-global name covers dozens of groups whose tables differ — found by name, the lead tile of a two-tile tub got a menu without "Take Shower" (2026-12-23). Only a group that holds no readable table at all (windows, sinks, counters) gets the menu of the semi-global's group. That rule is proven by one object in play; the rest follows from the tables.
- Everything was tried on one installation of the game, with Russian and English game texts. Other game languages were not tried.
- The age check in the game needs the wall clock of the game's Lua (`os.time`). The scripts look for it when they load and say in `state.txt` which clock they have (`bridge_status` shows it as `commandClock`); without one they run old commands as before, and only the server's own rules remain. Verified in the running game on 2026-12-21: `commandClock.clock` is `os.time`, and a `Ping` written with a stamp ten minutes old was refused in both channels while a fresh one was answered.
- Changing an object definition in `Downloads` while the game runs can corrupt the file. Close the game first.

## For developers

- `node tools\bridge.js state | cmd "<command>" | gcmd "<command>"` talks to the game from the command line without an MCP client.
- `node tools\mcp-config.js <claude|cursor|opencode|cline> [--safe] [--json] [--env NAME=VALUE]` prints the block that registers this server with a client, with the paths of this computer filled in.
- `tools\mock\mock-test.cmd` runs the Lua bridge scripts against a pretend game on a real Lua 5.0 (exit code = number of failed checks, printed line by line): the per-frame scripts, and the script of the controller with its guards. The interpreter has to be built once: `tools\lua50\BUILD.txt`.
- `node test\mcp_smoke.js` and `node test\mcp_hazard_test.js` run the server over real stdio against a copy of the bridge folder, with a pretend game answering (`test\fakegame.js`, which also plays the game for `tools\bridge.js`) — `wait` and what safe mode refuses among what they check; the pretend game answers the cheat tools' commands the way the script of the controller does, so the hazard test also covers `cheat_sim` for a visitor, a member without a portrait and a technical NPC, every tree run as the Sim with its four parameters, and what `bridge_status` makes of an old error of the controller's thread. They need `state.txt` and `objects.txt` written once by a running game; usage is at the top of each file.
- The Lua inside the game is **5.0**: no `...`, no `#t`, no hexadecimal numbers, no `string.match`, and no method calls on strings. A script that does not compile is dropped silently, so check every change with `luac50.exe -p` and the mock test before the game loads it.
- **Never call `RunTree` from the per-frame callback.** It crashes the game with an access violation. Everything that runs game scripts belongs in the controller object.

## License and credits

MIT — see [LICENSE](LICENSE). Third-party software and sources of knowledge are listed in [THIRD_PARTY.md](THIRD_PARTY.md). This project is not affiliated with Electronic Arts.

---
