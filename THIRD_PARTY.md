# Third-party software and credits

This repository contains no third-party code. It depends on, reads about, or was helped by the following:

## Required at run time

**TS2-Extender** by LazyDuchess — https://github.com/LazyDuchess/TS2-Extender
The bridge is loaded by it. It is not bundled here: install it separately as its README describes.
Licensed by its author; see the repository.

## The game's own files

The Sims 2 Legacy Collection (Electronic Arts). The tools read the game's packages to find pie-menu
interactions, and `tools\build-controller.js` builds the controller object from a stock object definition
found in the installed game. Nothing from the game is stored in this repository.
"The Sims" and "The Sims 2" are trademarks or registered trademarks of Electronic Arts Inc.
This project is not affiliated with or endorsed by Electronic Arts.

## Knowledge

**NeoTS2** by Asli-s and contributors — https://github.com/Asli-s/NeoTS2
An open-source reimplementation of the engine. Its sources were read to confirm several file formats and
the meaning of script primitives (object definitions, the interaction table TTAB, Push Interaction, the
LUA primitive, simulator globals). No code was copied.

**SimPE** by Peter L Jones, Quaxi and contributors — https://github.com/frankwilco/SimPE (the `pjse` core:
https://github.com/FranklinDM/PJSE)
An editor for the game's files. Its sources were read to learn how the game reads the pie-menu table: what the
32 flag bits of a line mean (above all which Sims may use an interaction), that three of those bits are the other
way round in the tables made before Pets, which of the game's own label tables names which data, and the layout
of some script primitives. The list of the flag names in `mcp\catalog.js` is taken from SimPE; no code was
copied, and none of SimPE's code is part of this repository. SimPE and pjse are free software under the GNU
General Public License, version 2 or later (one file of pjse, `BhavWizPrim.cs`, is declared public domain by its
licence file).

## Developer tools only

**Lua 5.0.3** — Copyright (C) 1994-2003 Tecgraf, PUC-Rio. https://www.lua.org
The bridge scripts must run on the Lua 5.0 embedded in the game. `tools\lua50\BUILD.txt` explains how to build
the original interpreter from the official sources for testing; the sources are not part of this repository.

## Further reading

- Story Progression by LazyDuchess: a mod that uses the same mechanisms (a global controller object and the
  LUA primitive) and showed that they work. It is not needed by this project.

## Live memory reader

`tools\read_wants.cs` reads the memory of a running `Sims2EP9.exe` with read-only rights
(`PROCESS_VM_READ | PROCESS_QUERY_INFORMATION`): the live wants and fears, and with `--memories` the live
memory lists of Sims. The structure offsets in it are specific to the executable version 1.18.0.189 of
The Sims 2 Legacy Collection.
