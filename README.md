# sims2-mcp

A live **Model Context Protocol** server for **The Sims 2 Legacy Collection**.

It lets a language model in any MCP client (Claude Desktop, Cursor, OpenCode, Antigravity, …) watch a loaded lot in real time — every Sim's needs, mood, skills, hobbies, wants and fears, and the state of the house — and gently direct the Sims of the active household through their normal pie-menu interactions.

The model plays like a co-player: it sees what you see, starts sensible or funny actions, comments through in-game notifications, and never touches visitors, shopkeepers or technical NPCs. It is a co-player or a commentator, not an autopilot: it will not take the Sims off your hands entirely — [why, below](#a-co-player-not-an-autopilot).

- No npm dependencies: Node.js built-ins only.
- Nothing is injected into the game process and nothing in the game's install folder is changed. The bridge talks through files and through the game's own scripting.
- The one game object it adds is built on your machine from a stock object of your own game files.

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

   It copies three Lua scripts into `<Documents>\EA Games\The Sims 2 Legacy\`, builds `Downloads\llm_bridge_controller.package` from a stock object of your game and makes sure the object's id is not used by any of your packages.
   - `--dry-run` shows the plan and writes nothing.
   - `--uninstall` removes exactly the files it added.
   - It never writes into Downloads while the game is running.

   The game is looked up in the usual install locations. If it is elsewhere, set `SIMS2_GAME_ROOT` to its folder (the one that holds `Base`, `EP1`…`EP9`).
3. Optional, for live wants and fears and for live memories: run `tools\build-read-wants.cmd` (needs only the C# compiler that ships with Windows). Without it everything works except `get_sim_wants`, and `get_sim_memories` reads the saved neighborhood only. Run it again after updating the repository.
4. Register the server with your MCP client. All paths may be absolute:

   **Claude Desktop, Cursor** (`claude_desktop_config.json`):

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

   **OpenCode** (`opencode.json`):

   ```json
   {
     "mcp": {
       "sims2": {
         "type": "local",
         "command": ["node", "C:\\path\\to\\sims2-mcp\\mcp\\server.js"],
         "enabled": true
       }
     }
   }
   ```

   Environment variables (all optional): `SIMS2_GAME_ROOT`, `SIMS2_USER_DIR` (defaults to `<Documents>\EA Games\The Sims 2 Legacy`), `SIMS2_BRIDGE_DIR`, `SIMS2_DOWNLOADS_DIR`.

## First run

Start the game and load a household. Ask the client to call `bridge_status`: `gameRunning: true` and a growing `controllerAttributes` loop counter mean that both channels are alive. If the state is stale, the scripts are not loaded: check that `TS2Extender.asi` is in the game's `EP9\TSBin`, then call `bridge_status` with `reload_scripts`.

A prompt to start a co-player session:

> *You are my co-player in The Sims 2 through the `sims2` MCP server. Call `get_game_state` and `get_sim_wants` every couple of minutes. Nudge my Sims towards what they want and need — a proper meal rather than snacks, sleep before they collapse, a little fun — by queuing interactions, and tell me what you think in short notifications (`show_notification`). Do not interrupt what I am doing, never control visitors, and ask me in chat when in doubt.*

## Tools

| Tool | What it does |
|---|---|
| `get_game_state` | Clock, speed, pause, free will, family funds, lot type, `lotHealth` (fires, broken objects, dirty plumbing, dirty dishes and spoiled food, puddles, weeds, roaches, bills, clutter, food in fridges, vehicles), every Sim (role, `lifeStage` — baby, toddler, child, teen, adult or elder; `age` is the game's code for it, not a number of days —, needs, skills, personality, aspiration, 10 hobbies, 18 interests, current interaction, queue) and relationships. |
| `get_sim_wants` | Live wants, fears, locked wants and the lifetime want of each household Sim, in English and in the game's language. Needs `read_wants.exe` (step 3 of the install). |
| `get_sim_memories` | The memories of Sims: what happened, with whom, whether it was good or bad, and when — in English and in the game's language. By default live from the running game for the Sims it has loaded (with the moment they were read), and the last save with dates for the others. The live part needs `read_wants.exe` (step 3 of the install). |
| `list_objects` | Objects of the lot with condition fields; filters by name, room, category, broken or dirty. The list is a snapshot; one older than 15 seconds is asked for again from the game by itself (`refreshed: true`), `refresh: false` reads it as it is. |
| `get_object_actions` | Pie-menu interactions of an object or a Sim: the `action_id` to queue, its name, and `ages` — the stages of life the line is flagged for (the game refuses a Sim outside them) —, read from the game's files and from Downloads, custom content first, as the game does. Lines with `hidden: true` are not pie-menu entries but the internal parts of an interaction (a menu's choice, a state): their parent is queued instead, usually with `p0` = the chosen Sim. Comes with hints for what is easy to misread: a crib, a fridge and a bed where a baby or toddler is concerned, a puddle, a phone. |
| `push_interaction` | Queues an interaction for a Sim. Works while the game runs unpaused; when the game refuses it because the Sim's stage of life is not among the line's `ages`, the error says so. For a baby or toddler the older Sim is the one who acts, with `p0` = the child's Sim id: on a crib `0` Put To Bed, on a fridge `10` Baby Bottle (a toddler) or `4` Feed Baby (a baby). |
| `cancel_interaction` | Cancels a waiting interaction of a Sim's queue. |
| `cancel_current_interaction` | Stops an endless current interaction (sleeping, reading, swinging). |
| `set_motive` | Sets one need from −100 to 100. |
| `get_global` / `set_global` | Reads or writes a simulator global, for example `"Free Will"` or `"Speed"`. |
| `show_notification` | Shows a text banner in the corner of the game screen. |
| `run_cheat` | Runs a console command, as typed into the cheat bar. |
| `teleport_object` | Moves a Sim or an object to a tile. |
| `bridge_status` | Health of the bridge, loop counters of the controller, the stale-command protection of both sides, the state of the action catalog; can hot-reload the Lua scripts. |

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

The crib and fridge lines for a child were read from the game's own tables and scripts and are to be tried in play at the first toddler; the rest were tried in the game.

Ids of objects and Sims change when another lot is loaded; read them again with `list_objects` and `get_game_state`.

## Behaviour and safety

- **Only members of the active household can be directed.** Visitors, unselectable Sims and technical NPCs are refused both by the server and by the controller in the game; they can still be the *target* of an interaction.
- **No command is ever left for later.** If the game is not reporting (closed, loading) or is paused, nothing is sent. If the game stops answering half-way, the command is taken back. Leftovers of an earlier session are thrown away and listed in `bridge_status`. And every command carries the second it was written: the scripts in the game refuse one that is older than 15 seconds (30 in the game's script thread, which only runs while the game is unpaused), so even a server that is killed outright cannot leave a command for the game to run hours later, on another lot. The clock the scripts have is shown by `bridge_status` (`commandClock`).
- **`run_cheat` runs any console command.** The server does not judge; the client and its prompt do.
## A co-player, not an autopilot

For two reasons this server does **not** give the model full control of the Sims, and is not meant to. It does its job as a **commentator or a co-player**: it watches, comments, and now and then nudges a Sim towards something useful or funny.

**Free will fights back.** With the game's free will on, a Sim now and then drops what the model has just queued: the interaction is accepted, shows in the queue — and a few seconds later it is gone, because an urgent need sent the Sim elsewhere on its own. This was seen twice on one lot with "Have a Snack" at the fridge. It can be switched off — `set_global` with `"Free Will"` = `0`, until the lot is reloaded — but from then on the model alone has to look after every need of every Sim, all day long, and then the second reason bites.

**The model sees the game only when it looks.** It learns what is going on by calling `get_game_state`, and the state is refreshed every 3 seconds of real time, whatever the game speed is. Between two calls the game keeps running: at the top speed a game hour goes by in a handful of exchanges with the model, so a Sim can wake up, the carpool can come and go, or a fire can start before the model has reacted. What follows from this:

- the faster the game runs, the more often the state has to be read;
- before something that depends on time (work, school, a birth, a repair) it is better to slow the game down or to ask the player to pause it;
- a pause is the player's: while the game is paused the model cannot queue interactions or change globals, because they go through the game's own script thread, which stands still. Unpausing is up to the player.

So keep the game at a speed the model can keep up with, and let it read the state often. Then co-playing works well; an autopilot it is not.

## Limits and known gaps

- The structure offsets of the wants reader fit `Sims2EP9.exe` 1.18.0.189 only. With another version `get_sim_wants` says that the simulator was not found; nothing else is affected.
- `list_objects` reads a snapshot the game wrote. A snapshot older than 15 seconds is asked for again by itself; `ageSeconds` tells how old it is and `refreshed` whether that just happened. An object id that is not in a fresh snapshot makes `get_object_actions` ask once more. Things that look alike carry a `kind` (puddle, dish, weeds, phone…) and `get_object_actions` adds `hints` for them: a puddle is mopped up, a dish is cleaned up, and the entries around them are for pets.
- **A particular Sim cannot be called or invited through the bridge.** The phone's "Call" opens the menu of calls on the player's screen, and the player chooses. Leave phone calls to the player.
- **Memories: live where the game holds them, the last save elsewhere.** `get_sim_memories` reads the list the running game keeps for every Sim it has loaded (on the lot or visiting): what is happening right now, before any save. A live record has no date, and a Sim who has no memories yet cannot be told from one who is not loaded — for both the tool falls back to the saved neighborhood, which is as of the last save (verified: after one save the whole session — a first kiss, an engagement, a wedding — was there). Live and saved can differ in both directions: after that save the game went on, and a lost fight had been replaced by a won one in the live list. `source: "saved"` or `"live"` asks for one of them.
- `get_object_actions` resolves an object the way the game does: every package is read in load order (the game's own first, then Downloads, where the files of a folder come before its subfolders), and for one GUID the definition read last wins — so a default replacement in Downloads is found, not the stock object it replaces. Object definitions are not only in `objects.package`: the stuff packs keep theirs in `StuffPack\Objects\SPObjects.package`, later packs override single objects in `Overrides\*.package`, and the former Holiday editions live in `Catalog\Bins\H05/H06.bundle.package` of the Base game; all of them are read. A replacement that brings no pie menu of its own gets the menu of the game's package, and the answer says so (`menuSource`).
- Everything was tried on one installation of the game, with Russian and English game texts. Other game languages were not tried.
- The age check in the game needs the wall clock of the game's Lua (`os.time`). The scripts look for it when they load and say in `state.txt` which clock they have (`bridge_status` shows it as `commandClock`); without one they run old commands as before, and only the server's own rules remain. Verified in the running game on 2026-12-21: `commandClock.clock` is `os.time`, and a `Ping` written with a stamp ten minutes old was refused in both channels while a fresh one was answered.
- Changing an object definition in `Downloads` while the game runs can corrupt the file. Close the game first.

## For developers

- `node tools\bridge.js state | cmd "<command>" | gcmd "<command>"` talks to the game from the command line without an MCP client.
- `tools\mock\mock-test.cmd` runs the Lua bridge scripts against a pretend game on a real Lua 5.0 (exit code = number of failed checks, printed line by line). The interpreter has to be built once: `tools\lua50\BUILD.txt`.
- `node test\mcp_smoke.js` and `node test\mcp_hazard_test.js` run the server over real stdio against a copy of the bridge folder, with a pretend game answering (`test\fakegame.js`, which also plays the game for `tools\bridge.js`). They need `state.txt` and `objects.txt` written once by a running game; usage is at the top of each file.
- The Lua inside the game is **5.0**: no `...`, no `#t`, no hexadecimal numbers, no `string.match`, and no method calls on strings. A script that does not compile is dropped silently, so check every change with `luac50.exe -p` and the mock test before the game loads it.
- **Never call `RunTree` from the per-frame callback.** It crashes the game with an access violation. Everything that runs game scripts belongs in the controller object.

## License and credits

MIT — see [LICENSE](LICENSE). Third-party software and sources of knowledge are listed in [THIRD_PARTY.md](THIRD_PARTY.md). This project is not affiliated with Electronic Arts.

---

## Кратко по-русски

**sims2-mcp** — MCP-сервер для The Sims 2 Legacy Collection: языковая модель в любом MCP-клиенте видит участок в реальном времени (нужды, настроение, навыки, желания и страхи симов, состояние дома) и аккуратно управляет симами активной семьи через обычные взаимодействия пи-меню. Гостей и NPC она не трогает.

1. Установите [TS2-Extender](https://github.com/LazyDuchess/TS2-Extender) от LazyDuchess (в репозиторий он не входит).
2. Нужны Windows 10/11 и Node.js 18+.
3. Выполните `node tools\install-bridge.js`: он скопирует три Lua-скрипта в папку `Documents\EA Games\The Sims 2 Legacy\` и соберёт `Downloads\llm_bridge_controller.package` из штатного объекта вашей игры. `--dry-run` только показывает план, `--uninstall` убирает ровно то, что добавлено. Если игра установлена в нестандартенное место, задайте `SIMS2_GAME_ROOT`.
4. Необязательно, для живых желаний: `tools\build-read-wants.cmd`.
5. Подключите `mcp\server.js` в клиенте (примеры выше), запустите игру, загрузите семью и вызовите `bridge_status`.

Безопасность: командами управляются только симы активной семьи; при закрытой игре или на паузе ничего не отправляется; команда, на которую игра не ответила, забирается обратно, и каждая команда несёт секунду, в которую записана, — старую игра сама не выполнит. `run_cheat` выполняет любую команду консоли — это на совести клиента и его промпта.

Проверено на одной установке игры (версия exe 1.18.0.189) с русскими и английскими текстами. Лицензия MIT.
