# Pallet Player

A Game Boy and Game Boy Color emulator written from scratch in plain JavaScript. It runs in any modern browser on a Mac, PC, iPhone, iPad or Android phone, with nothing to install.

**Play it:** https://p-sehrawat.github.io/pallet-player/

Games are not included. Load your own `.gb` or `.gbc` files, ideally dumped from cartridges you own.

## Features

- Game Boy and Game Boy Color: CPU, graphics, sound, timers and the MBC1, MBC2, MBC3 and MBC5 cartridge chips
- Real-time clock for Pokémon Gold, Silver and Crystal
- In-game saves are stored automatically in your browser. You can export and import them as `.sav` files.
- 4 save states per game, fast-forward, pause
- Keyboard, game controllers, and touch buttons on phones
- Works offline, and you can add it to your home screen like an app

## Controls

| Key | Button |
|---|---|
| Arrow keys | D-pad |
| X | A |
| Z | B |
| Enter | Start |
| Shift | Select |
| Space (hold) | Fast-forward |
| P | Pause |

## Saves on more than one device

Saves stay in the browser where you made them. To move a save to another device, click **Export .sav** there and **Import .sav** on the other device.

## How it's built

| File | What it does |
|---|---|
| `src/gb.js` | Sharp SM83 CPU, memory map, timers, interrupts, graphics (PPU), DMA, save states |
| `src/apu.js` | Sound: two square channels, the wave channel and the noise channel |
| `src/cart.js` | Cartridge bank switching, battery saves, real-time clock |
| `index.html` | The app: screen, input, audio, storage |

### Test results

| Test | Result |
|---|---|
| Blargg `cpu_instrs` | All 11 pass |
| Blargg `instr_timing`, `halt_bug`, `interrupt_time` | Pass |
| `dmg-acid2`, `cgb-acid2` (graphics) | Pass |
| Blargg `dmg_sound` | 9 of 12 pass |

## Roadmap

- [x] Game Boy (Gen 1: Red, Blue, Yellow)
- [x] Game Boy Color (Gen 2: Gold, Silver, Crystal)
- [ ] Game Boy Advance (Gen 3: Ruby, Sapphire, Emerald, FireRed, LeafGreen)
