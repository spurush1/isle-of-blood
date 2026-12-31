# Isle of Blood

A pirate treasure hunt in the browser. Read a riddle, find the landmark, count your paces, dig. Mind the skeletons.

**[Play it now](https://spurush1.github.io/isle-of-blood/)** (needs a keyboard; nothing to install)

![Fighting skeletons over a cursed chest by lantern light](docs/fight.png)

Six riddles lead to three keys and one captain's hoard. Every seed draws a different archipelago, and `?seed=9` in the address shares one with a friend.

| Key | Does |
|---|---|
| `W` `A` `S` `D` or arrows | walk or sail |
| `Space` | dig where you stand |
| `J`, `X` or click | swing your cutlass |
| `E` | board the ship, go ashore, open a chest |
| `L` | lantern on or off: skeletons see less in the dark |
| `M` / `U` | treasure map / mute |

![The treasure map](docs/map.png)

## How it works

The rules are written in [Blood](https://blood-lang.org) and compiled to a 58 KB WebAssembly file. JavaScript draws the picture, makes the sound and reads the keys. There are no image or audio files: the art is drawn in code and the sound is synthesized.

| File | Holds |
|---|---|
| `src/world.blood` | islands from seeded noise, and what can be reached |
| `src/hunt.blood` | landmarks, riddles, chests and keys |
| `src/fog.blood` | lantern light |
| `src/game.blood` | movement, digging, the metal detector, skeletons |
| `src/exports.blood` | the typed arrays JavaScript reads each frame |
| `web/main.js` | drawing, sound and input |

## Build it

You need [Blood](https://blood-lang.org) 0.0.28 and `wasm-ld` (on a Mac, `brew install llvm lld`).

```sh
./build.sh                    # build, then serve http://localhost:8080
blood test                    # the rules, and that every hunt can be won
node tests/playthrough.mjs    # a bot plays whole games using only the riddles
```

Built with [Claude Code](https://claude.com/claude-code).
