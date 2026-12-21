# How it works

A short technical description for people who want to change something. Everything below was read from the game's files and scripts or tried in the running game (The Sims 2 Legacy Collection, executable 1.18.0.189, TS2-Extender 1.0.0).

## 1. Two channels into the game

The game embeds **Lua 5.0**. TS2-Extender loads every `*.lua` from `<Documents>\EA Games\The Sims 2 Legacy\Lua\` and adds file functions, a cheat command function and per-frame callbacks. `bridge\zz_runner.lua` uses this to load the scripts from `llm_bridge\scripts\` and to reload them when `reload.txt` is not empty.

**Per frame.** `bridge\scripts\zz_llm_probe.lua` is called on every frame update. Every 0.4 s it reads `llm_bridge\command.txt`; every 3 s it writes `state.txt` (clock, family, Sims, relationships, lot health, and one `bridge:` line that says which clock the script has); when a lot is loaded, and whenever the `Objects` command comes, it writes `objects.txt`. It handles commands that are simple calls: `Note`, `Cheat`, `Motive`, `Cancel`, `Teleport`, `Loc`, `Objects`, `DumpObj`, `Ping`.

**Game thread.** Running a game script from the frame callback (`RunTree`) crashes the game with an access violation (a null call inside `Sims2EP9.exe`), so anything that touches the simulation goes another way. A small global object, **`Controller - LLM Bridge`**, is created on every lot. Its script loops: it waits about a second of game time, then calls a Lua text through the **LUA primitive**. That Lua (`bridge\game_thread\zz_game_thread.lua`, read anew at every call) reads `llm_bridge\queue.txt` and answers in `queue_result.txt`. To queue an interaction it puts the parameters into temporaries and returns *true*; the script then runs **Push Interaction** itself and reports the result. This way the game's own script does the work at a moment when it is safe.

The Lua text in the package is only a stub that loads the real script from the file, so the logic can be changed while the game runs.

Commands of the game thread: `Push|sim|object|number[|p0|p1|p2|p3]`, `RunTree|name|objectId|p0|p1|p2`, `Cheat`, `Motive`, `SetPData|sim|field|value`, `SetGlob|name|value`, `GetGlob|name`, `Ping`.

### No command for later

The ids in a command mean something only on the lot they were read on. A command that lies in `command.txt` or `queue.txt` with nobody waiting for it would be run by the game at its next opportunity — hours later, on another lot. So there are rules on both sides:

- **The server** (`mcp\bridge_client.js`, and `tools\bridge.js` from the command line) sends nothing while the game does not report (its `state.txt` is older than 15 s) or, for the game thread, while the game is paused. It waits at most 10 s (25 s for the game thread); after that the command is taken back, and so is everything still waiting when the server goes away. A command file older than 30 s that still holds text has nobody waiting: it is thrown away and listed in `bridge_status`.
- **The scripts in the game.** Every command the server writes starts with the second it was written: `@<seconds>|<command>`. The per-frame script refuses one older than 15 s, the game-thread script one older than 30 s; the answer says how old it was, and the server turns that into an error. That covers the one case the server cannot: its process killed outright while it waits. The scripts need the wall clock of the game's Lua (`os.time`); they look for it when they load, and without it they do not check the age — `state.txt` then says `bridge: clock none`. A command without a stamp is run as before.

The age rule was tried on the real scripts in the mock test (a controlled clock) and in the running game on 2026-12-21: the game's Lua has `os.time`, and a `Ping` with a stamp ten minutes old was refused in both channels while a fresh one was answered.

## 2. The controller object

`tools\build-controller.js` builds `llm_bridge_controller.package` (9 resources, 2326 bytes). Its object definition is taken from the stock **`Accessory - Food - Utensil - Spatula - BBQ`** of the installed game. That accessory is already a *global* object (created on every lot), which is why it makes a good base. The builder writes a fixed list of fields to turn it into a controller and then checks that the result has the SHA-256 of the layout that is known to work, so a different revision of the game files cannot silently change the object.

| Resource | Content |
|---|---|
| OBJD | Name, GUID, the fields above; no interaction table. |
| OBJf | Function table with three slots: init → `0x1000`, main → `0x1001`, load → `0x1002`. |
| BHAV `0x1000`, `0x1002` | Init and load: set the object's category to 914, as controllers do. |
| BHAV `0x1001` | The loop: `Lot - Is CAS?` → in Create-A-Sim sleep long; otherwise `Idle 30 ticks` → LUA poll → on *true* call `Sub - Push With Params` → count → LUA report. |
| BHAV `0x1003` | `Sub - Push With Params`: Stack Object := the Sim, Local 0 := the object, Push Interaction with the caller's four parameters. |
| STR# `0x130` | "Lua Scripts", one entry `LLM` holding the stub. |

Attributes of the object can be read from outside and show what it does: 0 = loop counter, 1 = last poll (1 = a command was waiting, 2 = none), 2 = interactions pushed.

## 3. Push Interaction

The primitive **0x0D** queues an interaction of an object for a Sim exactly as a click on the pie menu does: the line's test tree is run, priorities and the queue limit apply.

- Operand `[0]`: the interaction number; `[3]` bit `0x10`: take it from the owner named in `[5]` and `[6..7]` instead.
- Operand `[1]`: the parameter holding the object; `[3]` bit `0x02`: the object is in the local named by `[1]`.
- Operand `[2]`: priority — 0 the Sim's own, 1 high (100), 2 low (20), 3 medium (50).
- Operand `[3]` bit `0x08`: autonomous.
- Operand `[14]` bit `0x01`: **the caller's parameters 0..3 become the arguments of the queued interaction.** Without it the arguments are zero, and many interactions refuse to start: the fridge's "Have a Snack", for one, begins with a check of parameter 0.
- The Sim is the Stack Object. On refusal the caller's object data `0x34` says why: 1 no priority, 2 the test tree said no, 3 queue full, 4 sub-queue full, 6 not allowed now.

**The interaction number is the string index of the line** in the object's pie-menu table (TTAB) — the index of its English name in the text table (TTAs) — not the position of the line. `get_object_actions` reads both tables from the packages.

Not every line of a table is a pie-menu entry. A line whose test function is the global **"Hide Menu"** (`0x109`: it sets the Sim's "hide interaction" flag and returns true) never appears in a pie menu: it is a choice of a menu, an internal state, or the target Sim's part of an interaction, which the game runs with parameters once the parent was chosen. `get_object_actions` marks such lines `hidden: true`; when one of them was pushed in play on 2026-12-21, the game refused it (reason 2). A number below `0x1000` in the test column is taken for a global function only when the table's own group has no script of that number. A crib shows the pattern: `0` "Put To Bed" is the pie-menu line and the chosen child is its `p0`; `3` "Put In Crib", `1` "Be Put To Bed" and `4` "In Crib" are its hidden parts — and there is no "Sleep" among them, which is what a co-player went looking for.

### The stage of life

`Person Age` in `state.txt` is not a number of days but the game's code for the stage of life, the value the global functions "Age - Am I a Baby?" … "Age - Am I an Elder?" compare it with (the table "Person Ages" `0x0110`): `1` baby, `2` toddler, `3` child, `16` teen, `19` adult, `51` elder. The server gives it as `lifeStage` next to `age`. "Age Days Left" is passed on as `ageDaysLeft`, but what it means is not established: on 2026-12-21 it read 2, and an hour and a half of game time later 1, for four Sims of three different stages at once.

### Who may use a line

The flags of a pie-menu line say which Sims it is offered to — the reading is SimPE's (the TTAB editor of pjse, `TtabForm.resx`, and its help). The flags are two 16-bit words. In the tables of format `0x54` and later (Pets) the bits of the first word mean: `0x1` visitor, `0x2` joinable, `0x4` immediately, `0x8` consecutive, `0x10` children, `0x20` "demo child" (SimPE: not sure), `0x40` adults, `0x80` debug menu, `0x100` auto first, `0x200` toddlers, `0x400` elders, `0x800` teens, `0x1000` dogs, `0x2000` cats, `0x4000` allow nested, `0x8000` nest; the second word: `0x1` babies, `0x100` puppies, `0x200` kittens, and the other ages of the animals. In the older tables "children", "demo child" and "adults" are the other way round (SimPE flips bits 4 to 6 when a table changes between the formats; 312 of the game's 2 329 tables are still in format `0x3F`). So "Have Meal" of a fridge is flagged for teens and older and "Have a Snack" for children and older, "Jump On Bed" for children only, the crib's "Put To Bed" for teens and older and the child's own "Be Put To Bed" for babies and toddlers. The game refuses a pushed interaction for a Sim outside them (that was the cause of every refusal a co-player met on 2026-12-21), which is why `get_object_actions` gives `ages` with every line and the error of a refused push names the flags. Apart from the flags, the Autonomy field of a line matters for free will: Sims choose by themselves only lines whose autonomy is 50 or lower; 100 means a player's order only.

Where a definition lives is decided the way the game does it (`mcp\catalog.js`): every package is read once in load order and the result is kept in an index — the game's own packages first (oldest pack first; inside a pack `Objects`, then `Catalog\Bins`, `StuffPack\Objects` and `Overrides`), then Downloads, where the files of a folder are read before its subfolders, each read the same way. For one GUID the definition read last is the one the game uses: custom content comes before the game's own object with that id, so a default replacement is found. The pie menu is looked up by its key (group, instance) in the same index, so a replacement that brings only a definition gets the menu of the game's package (`menuSource` in the answer). The definitions are not only in `objects.package` of each pack: the stuff packs keep theirs in `StuffPack\Objects\SPObjects.package`, the later packs re-group single objects in `Overrides\*.package` ("Dishwasher - Romantic" is defined by SP7 in one group and once more by EP7–EP9 in another, same GUID), and the former Holiday editions are in `Catalog\Bins\H05.bundle.package` and `H06.bundle.package` of the Base game (206 definitions, found nowhere else).

### The list of objects

`objects.txt` is a snapshot. The server asks the game for a new one whenever the snapshot is older than 15 s before it uses it (`list_objects`, `get_object_actions`, `get_sim_memories`), so that whatever was bought, born or arrived since the last dump is in it; `refresh: false` reads the snapshot as it is. When the game does not report, the old snapshot is given with its age. Seen in the running game on 2026-12-21: a snapshot 148 s old was replaced by one 0.1 s old, and within a few minutes the lot went from 628 to 583 to 597 objects as visitors came and went — which is why a guest was not found by an older session.

## 4. Simulator globals

`GetSimulatorGlobal(index)` and `SetSimulatorGlobal(index, value)` are the game's own Lua functions (indexes 0 to 59). `30` is "Free Will": set to 0 the Sims do nothing on their own until the lot is reloaded. `16` "Speed" and `17` "Paused" tell whether the game runs.

## 5. Who may be directed

A Sim is controllable when their family is the active family and `Person Type`, `NPC Type`, `Unselectable Sim` and `Motives Static?` are all 0. This is checked by the server and once more by the controller's script, so a visitor or a technical NPC can never be given a command by mistake. They can be the *target* of a command.

## 6. Lot health

Read from object data in the per-frame script, after the game's own tests: broken = repair level above 0 on the lead tile of the object; dirty = dirty level of 100 or more; food left in a fridge = attribute 0 of the fridge.

## 7. Live wants

`tools\read_wants.cs` opens the running `Sims2EP9.exe` with `PROCESS_VM_READ | PROCESS_QUERY_INFORMATION` only. It finds the wants simulator object by three table pointers whose offsets do not move with ASLR (`0x00F79D98`, `0x00F79E9C`, `0x00F79EB0` in version 1.18.0.189) and walks its maps of wants, fears and lifetime wants. The texts come from `TSData\Res\Text\Wants.package`. With `--memories` the same program reads the live memory lists of Sims (next section); both are tied to version 1.18.0.189.

## 8. Memories of a Sim

`tools\memories.js` reads them two ways.

From the saved neighborhood, `Neighborhoods\<Nxxx>\<Nxxx>_Neighborhood.package`:

- All memories are a flat list in the record NGBH (`0x4E474248`). One item is `[u32 type GUID][u32 3][u32 0][u32 n][n x u16 fields]`.
- The type GUID is the GUID of an invisible object of the game named `Memory - …` (372 of them). Its catalog strings, CTSS `0x7D0` for a male owner and `0x7D1` for a female one, hold the name and the flavor text of the memory in every language of the game, with `$Subject` standing for the other Sim (language 1 is English, 13 is Russian).
- The fields (16-bit each): `[0]` 4 marks a bad memory; `[1..3]` the date, year, month and day (0 0 0 in old items) — in one neighborhood all 1214 dated items have the year 1997, months 6 and 7, days 1 to 30, and a Sim's list of June 29 goes on with July 1; `[4]` the neighbor id of the subject where the phrase of the memory names one (`$Subject`) — in old items of memories without a subject it holds an unrelated number; `[5..6]` the owner's GUID; `[7..11]` values such as relationship scores; `[12]`, only in the newer items with 13 fields, the owner's neighbor id. Items with 12 fields are older: their owner is known by the GUID alone.
- A Sim's record `0xAACE2EFB` (instance = neighbor id) holds the Sim's GUID at offset 476. The character package in `Characters\` with that GUID holds in its CTSS `0x7D0`, for each language, three strings: first name, biography, last name.
- Neighbor ids are not unique: two neighborhoods can both have a Sim number 392. The tool opens the neighborhood of the lot through the GUID of one of its Sims and stays in it; by id alone it would pick the wrong one.
- The game rewrites the package while it saves. The reader compares the file before and after reading it and reads again when it changed.
- What happens on the lot is written into this record when the player saves the game. Verified on 2026-12-21: after one save the memories of the whole session (a first kiss, an engagement, a wedding) were in the file, where before it there had been none of them. The files the game writes on its own while the player goes on playing (when visitors leave, for example) do not add them.

From the memory of the running game, through `read_wants.exe --memories`:

- The game keeps the description of every Sim it has loaded (on the lot or visiting). At `+0x228` after the Sim's neighbor id in that description lies a `std::vector` (first, last, end) of 28-byte records `[u32 type GUID][u32 subject GUID][u32 flags: 4 = a bad memory][4 x i32 values]`.
- Verified on 2026-12-21 on a lot: among 46,625 places in memory that hold the number 392, exactly one is followed by such a vector of known memory types (29 records), and exactly one for 358 (21 records). Sims who were not on the lot had none.
- The subject is the Sim the memory is about, the owner when there is none, and the GUID of an object for a few (a career, a recipe). `0x6DD33865` marks internal records ("has had a first kiss" and the like) that the game neither shows nor saves: the tool hides them and gives their number as `internal`.
- A live record has no date. The first of the four values changes while the game runs (it followed the relationship between two Sims from 10 to 75); the tool does not interpret them.
- Live and saved are not one list: after the save the game went on, the live list had 11 records more, and a lost fight had been replaced by a won one.

## 9. Rules learned the hard way

- **Never run game scripts from the per-frame callback.** Two crashes, same null call.
- The game's Lua is **5.0**: no `...`, no `#t`, no hexadecimal numbers, no `string.match`, no method calls on strings. A script that does not compile is dropped without a word.
- The LUA primitive needs flag `0x02` to look for the string table **in the object's own group**; without it the table is taken from the global group and someone else's function runs silently.
- `WriteFile` throws a C++ exception when it cannot open the file, and Lua cannot catch that: the folder has to exist first.
- Numbers printed by the game's Lua use the system's decimal separator (a comma in some languages): replace it before parsing.
- The 32-bit game process can only be inspected with 32-bit tools or with functions that cross the bitness (as `read_wants.exe` does).
- Never replace a package in `Downloads` while the game runs.
- Convert ids with a tool. A decimal object id read from a report was turned into hex by hand on 2026-12-20, wrongly, and a definition that was there all along was searched for under a GUID that exists nowhere. A later pass over every definition of the game and of Downloads found it in a second.
- A server that has just been started answers its first request only after about a second. A test that writes a command and looks at the files 400 ms later sees nothing; it has to wait for an answer first.
