'use strict';
// Game Boy / Game Boy Color core: CPU (SM83), memory bus, timer, PPU, DMA.

const FZ = 0x80, FN = 0x40, FH = 0x20, FC = 0x10;

// RGB555 -> canvas pixel (ABGR little-endian), with mild color correction toward real GBC screen
const CGB_LUT = new Uint32Array(32768);
(function buildLut() {
  for (let c = 0; c < 32768; c++) {
    const r = c & 31, g = (c >> 5) & 31, b = (c >> 10) & 31;
    let R = (r * 26 + g * 4 + b * 2), G = (g * 24 + b * 8), B = (r * 6 + g * 4 + b * 22);
    R = Math.min(960, R) >> 2; G = Math.min(960, G) >> 2; B = Math.min(960, B) >> 2;
    CGB_LUT[c] = 0xFF000000 | (B << 16) | (G << 8) | R;
  }
})();

function rgb(hex) { // 0xRRGGBB -> ABGR
  return (0xFF000000 | ((hex & 0xFF) << 16) | (hex & 0xFF00) | ((hex >> 16) & 0xFF)) >>> 0;
}

const DMG_PALETTES = {
  classic: [[0xE0F8D0, 0x88C070, 0x346856, 0x081820], [0xE0F8D0, 0x88C070, 0x346856, 0x081820], [0xE0F8D0, 0x88C070, 0x346856, 0x081820]],
  gray: [[0xFFFFFF, 0xAAAAAA, 0x555555, 0x000000], [0xFFFFFF, 0xAAAAAA, 0x555555, 0x000000], [0xFFFFFF, 0xAAAAAA, 0x555555, 0x000000]],
  // Palettes the Game Boy Color boot ROM picks for these titles
  red: [[0xFFFFFF, 0xFF8484, 0x943A3A, 0x000000], [0xFFFFFF, 0x7BFF31, 0x008400, 0x000000], [0xFFFFFF, 0xFF8484, 0x943A3A, 0x000000]],
  blue: [[0xFFFFFF, 0x63A5FF, 0x0000FF, 0x000000], [0xFFFFFF, 0xFF8484, 0x943A3A, 0x000000], [0xFFFFFF, 0x63A5FF, 0x0000FF, 0x000000]],
  green: [[0xFFFFFF, 0x7BFF31, 0x0063C5, 0x000000], [0xFFFFFF, 0xFF8484, 0x943A3A, 0x000000], [0xFFFFFF, 0xFF8484, 0x943A3A, 0x000000]],
};

class GameBoy {
  constructor(romBytes, opts = {}) {
    const CartC = typeof Cart !== 'undefined' ? Cart : require('./cart.js').Cart;
    const APUC = typeof APU !== 'undefined' ? APU : require('./apu.js').APU;
    this.cart = new CartC(romBytes);
    this.cgb = !!(romBytes[0x143] & 0x80) && !opts.forceDmg;
    this.apu = new APUC(opts.sampleRate || 48000);

    this.vram = new Uint8Array(0x4000);
    this.wram = new Uint8Array(0x8000);
    this.oam = new Uint8Array(0xA0);
    this.hram = new Uint8Array(0x7F);
    this.io = new Uint8Array(0x80);
    this.bgPalRam = new Uint8Array(64);
    this.objPalRam = new Uint8Array(64);
    this.bgColors = new Uint32Array(32);
    this.objColors = new Uint32Array(32);
    this.dmgColors = new Uint32Array(12);
    this.framebuffer = new Uint32Array(160 * 144);
    this.bgIdx = new Uint8Array(160);
    this.bgPri = new Uint8Array(160);
    this.objDrawn = new Uint8Array(160);
    this.serialOut = '';
    this.buttons = 0; // bit set = pressed. 0 R,1 L,2 U,3 D,4 A,5 B,6 Select,7 Start

    this.setDmgPalette(opts.palette || this.autoPalette());
    this.reset();
  }

  autoPalette() {
    const t = this.cart.title;
    if (/^POKEMON RED/.test(t)) return 'red';
    if (/^POKEMON BLUE/.test(t)) return 'blue';
    if (/^POKEMON GREEN/.test(t)) return 'green';
    return 'classic';
  }

  setDmgPalette(name) {
    const p = DMG_PALETTES[name] || DMG_PALETTES.classic;
    this.paletteName = name;
    for (let i = 0; i < 3; i++) for (let j = 0; j < 4; j++) this.dmgColors[i * 4 + j] = rgb(p[i][j]);
  }

  reset() {
    // Registers after the boot ROM finishes
    if (this.cgb) { this.a = 0x11; this.f = 0x80; this.b = 0; this.c = 0; this.d = 0xFF; this.e = 0x56; this.h = 0; this.l = 0x0D; }
    else { this.a = 0x01; this.f = 0xB0; this.b = 0; this.c = 0x13; this.d = 0; this.e = 0xD8; this.h = 0x01; this.l = 0x4D; }
    this.sp = 0xFFFE; this.pc = 0x100;
    this.ime = 0; this.eiPending = false; this.halted = false; this.haltBug = false;
    this.ie = 0; this.if_ = 0xE1 & 0x1F;
    this.div = 0xABCC; this.tima = 0; this.tma = 0; this.tac = 0;
    this.p1 = 0x30; this.sb = 0; this.sc = 0;
    this.lcdc = 0x91; this.stat = 0; this.scy = 0; this.scx = 0; this.ly = 0; this.lyc = 0;
    this.bgp = 0xFC; this.obp0 = 0xFF; this.obp1 = 0xFF; this.wy = 0; this.wx = 0;
    this.mode = 2; this.dot = 0; this.statLine = false; this.windowLine = 0; this.windowDrawn = false;
    this.vbank = 0; this.wbank = 1; this.doubleSpeed = false; this.key1 = 0;
    this.bgpi = 0; this.obpi = 0;
    this.hdmaSrc = 0; this.hdmaDst = 0; this.hdmaActive = false; this.hdmaLeft = 0;
    this.frameCycles = 0;
    this.frameDone = false;
    for (let i = 0; i < 64; i += 2) { this.bgPalRam[i] = 0xFF; this.bgPalRam[i + 1] = 0x7F; this.objPalRam[i] = 0xFF; this.objPalRam[i + 1] = 0x7F; }
    for (let i = 0; i < 32; i++) { this.bgColors[i] = CGB_LUT[0x7FFF]; this.objColors[i] = CGB_LUT[0x7FFF]; }
    this.apu.reset();
  }

  // ---------------- Memory bus ----------------
  read(a) {
    switch (a >> 12) {
      case 0: case 1: case 2: case 3: return this.cart.rom[a] ?? 0xFF;
      case 4: case 5: case 6: case 7: return this.cart.readRom(a);
      case 8: case 9: return this.vram[(this.vbank << 13) | (a & 0x1FFF)];
      case 0xA: case 0xB: return this.cart.readRam(a);
      case 0xC: return this.wram[a & 0xFFF];
      case 0xD: return this.wram[(this.wbank << 12) | (a & 0xFFF)];
      case 0xE: return this.wram[a & 0xFFF];
      default:
        if (a < 0xFE00) return this.wram[(this.wbank << 12) | (a & 0xFFF)];
        if (a < 0xFEA0) return this.oam[a - 0xFE00];
        if (a < 0xFF00) return 0xFF;
        if (a < 0xFF80) return this.readIO(a & 0xFF);
        if (a < 0xFFFF) return this.hram[a - 0xFF80];
        return this.ie;
    }
  }

  write(a, v) {
    switch (a >> 12) {
      case 0: case 1: case 2: case 3: case 4: case 5: case 6: case 7: this.cart.writeRom(a, v); return;
      case 8: case 9: this.vram[(this.vbank << 13) | (a & 0x1FFF)] = v; return;
      case 0xA: case 0xB: this.cart.writeRam(a, v); return;
      case 0xC: this.wram[a & 0xFFF] = v; return;
      case 0xD: this.wram[(this.wbank << 12) | (a & 0xFFF)] = v; return;
      case 0xE: this.wram[a & 0xFFF] = v; return;
      default:
        if (a < 0xFE00) { this.wram[(this.wbank << 12) | (a & 0xFFF)] = v; return; }
        if (a < 0xFEA0) { this.oam[a - 0xFE00] = v; return; }
        if (a < 0xFF00) return;
        if (a < 0xFF80) { this.writeIO(a & 0xFF, v); return; }
        if (a < 0xFFFF) { this.hram[a - 0xFF80] = v; return; }
        this.ie = v;
    }
  }

  readIO(r) {
    switch (r) {
      case 0x00: {
        let low = 0x0F;
        if (!(this.p1 & 0x10)) low &= ~(this.buttons & 0x0F) & 0x0F;
        if (!(this.p1 & 0x20)) low &= ~((this.buttons >> 4) & 0x0F) & 0x0F;
        return 0xC0 | this.p1 | low;
      }
      case 0x01: return this.sb;
      case 0x02: return this.sc | 0x7E;
      case 0x04: return this.div >> 8;
      case 0x05: return this.tima;
      case 0x06: return this.tma;
      case 0x07: return this.tac | 0xF8;
      case 0x0F: return this.if_ | 0xE0;
      case 0x40: return this.lcdc;
      case 0x41: return 0x80 | this.stat | (this.ly === this.lyc ? 4 : 0) | ((this.lcdc & 0x80) ? this.mode : 0);
      case 0x42: return this.scy;
      case 0x43: return this.scx;
      case 0x44: return this.ly;
      case 0x45: return this.lyc;
      case 0x46: return this.io[0x46];
      case 0x47: return this.bgp;
      case 0x48: return this.obp0;
      case 0x49: return this.obp1;
      case 0x4A: return this.wy;
      case 0x4B: return this.wx;
    }
    if (r >= 0x10 && r < 0x40) return this.apu.read(r);
    if (this.cgb) {
      switch (r) {
        case 0x4D: return (this.doubleSpeed ? 0x80 : 0) | 0x7E | this.key1;
        case 0x4F: return 0xFE | this.vbank;
        case 0x55: return this.hdmaActive ? ((this.hdmaLeft - 1) & 0x7F) : 0xFF;
        case 0x68: return this.bgpi | 0x40;
        case 0x69: return this.bgPalRam[this.bgpi & 0x3F];
        case 0x6A: return this.obpi | 0x40;
        case 0x6B: return this.objPalRam[this.obpi & 0x3F];
        case 0x70: return 0xF8 | this.wbank;
      }
    }
    return 0xFF;
  }

  writeIO(r, v) {
    switch (r) {
      case 0x00: this.p1 = v & 0x30; return;
      case 0x01: this.sb = v; return;
      case 0x02:
        this.sc = v & 0x83;
        if ((v & 0x81) === 0x81) { // no link cable: transfer completes immediately
          this.serialOut += String.fromCharCode(this.sb);
          if (this.serialOut.length > 4096) this.serialOut = this.serialOut.slice(-2048);
          this.sb = 0xFF; this.sc &= 0x7F; this.if_ |= 0x08;
        }
        return;
      case 0x04: {
        const bit = [9, 3, 5, 7][this.tac & 3];
        if ((this.tac & 4) && ((this.div >> bit) & 1)) this.incTima();
        if ((this.div >> 12) & 1) this.apu.divEvent();
        this.div = 0;
        return;
      }
      case 0x05: this.tima = v; return;
      case 0x06: this.tma = v; return;
      case 0x07: this.tac = v & 7; return;
      case 0x0F: this.if_ = v & 0x1F; return;
      case 0x40: {
        const wasOn = this.lcdc & 0x80;
        this.lcdc = v;
        if (wasOn && !(v & 0x80)) { this.ly = 0; this.dot = 0; this.mode = 0; this.windowLine = 0; }
        else if (!wasOn && (v & 0x80)) { this.ly = 0; this.dot = 0; this.mode = 2; this.windowLine = 0; this.updateStat(); }
        return;
      }
      case 0x41: this.stat = v & 0x78; this.updateStat(); return;
      case 0x42: this.scy = v; return;
      case 0x43: this.scx = v; return;
      case 0x44: return;
      case 0x45: this.lyc = v; this.updateStat(); return;
      case 0x46: {
        this.io[0x46] = v;
        const base = v << 8;
        for (let i = 0; i < 0xA0; i++) this.oam[i] = this.read(base + i);
        return;
      }
      case 0x47: this.bgp = v; return;
      case 0x48: this.obp0 = v; return;
      case 0x49: this.obp1 = v; return;
      case 0x4A: this.wy = v; return;
      case 0x4B: this.wx = v; return;
    }
    if (r >= 0x10 && r < 0x40) { this.apu.write(r, v); return; }
    if (!this.cgb) return;
    switch (r) {
      case 0x4D: this.key1 = v & 1; return;
      case 0x4F: this.vbank = v & 1; return;
      case 0x51: this.hdmaSrc = (this.hdmaSrc & 0xFF) | (v << 8); return;
      case 0x52: this.hdmaSrc = (this.hdmaSrc & 0xFF00) | (v & 0xF0); return;
      case 0x53: this.hdmaDst = (this.hdmaDst & 0xFF) | ((v & 0x1F) << 8); return;
      case 0x54: this.hdmaDst = (this.hdmaDst & 0x1F00) | (v & 0xF0); return;
      case 0x55:
        if (this.hdmaActive && !(v & 0x80)) { this.hdmaActive = false; return; }
        this.hdmaLeft = (v & 0x7F) + 1;
        if (v & 0x80) {
          this.hdmaActive = true;
          if ((this.lcdc & 0x80) && this.mode === 0) this.hdmaBlock();
        } else {
          while (this.hdmaLeft > 0) this.hdmaBlock();
        }
        return;
      case 0x68: this.bgpi = v & 0xBF; return;
      case 0x69: {
        const i = this.bgpi & 0x3F;
        this.bgPalRam[i] = v;
        const p = i >> 1;
        this.bgColors[p] = CGB_LUT[(this.bgPalRam[p * 2] | (this.bgPalRam[p * 2 + 1] << 8)) & 0x7FFF];
        if (this.bgpi & 0x80) this.bgpi = 0x80 | ((i + 1) & 0x3F);
        return;
      }
      case 0x6A: this.obpi = v & 0xBF; return;
      case 0x6B: {
        const i = this.obpi & 0x3F;
        this.objPalRam[i] = v;
        const p = i >> 1;
        this.objColors[p] = CGB_LUT[(this.objPalRam[p * 2] | (this.objPalRam[p * 2 + 1] << 8)) & 0x7FFF];
        if (this.obpi & 0x80) this.obpi = 0x80 | ((i + 1) & 0x3F);
        return;
      }
      case 0x70: this.wbank = (v & 7) || 1; return;
    }
  }

  hdmaBlock() {
    for (let i = 0; i < 16; i++) {
      this.vram[(this.vbank << 13) | ((this.hdmaDst + i) & 0x1FFF)] = this.read((this.hdmaSrc + i) & 0xFFFF);
    }
    this.hdmaSrc = (this.hdmaSrc + 16) & 0xFFFF;
    this.hdmaDst = (this.hdmaDst + 16) & 0x1FFF;
    this.hdmaLeft--;
    if (this.hdmaLeft <= 0) { this.hdmaLeft = 0; this.hdmaActive = false; }
  }

  // ---------------- Timer ----------------
  incTima() {
    if (this.tima === 0xFF) { this.tima = this.tma; this.if_ |= 0x04; }
    else this.tima++;
  }

  tickTimer(cycles) {
    const bit = [9, 3, 5, 7][this.tac & 3];
    const en = this.tac & 4;
    const apuBit = this.doubleSpeed ? 13 : 12;
    for (let i = 0; i < cycles; i += 4) {
      const old = this.div;
      this.div = (old + 4) & 0xFFFF;
      if (en && ((old >> bit) & 1) && !((this.div >> bit) & 1)) this.incTima();
      if (((old >> apuBit) & 1) && !((this.div >> apuBit) & 1)) this.apu.divEvent();
    }
  }

  // ---------------- PPU ----------------
  updateStat() {
    let line = false;
    if (this.lcdc & 0x80) {
      line = ((this.stat & 0x40) && this.ly === this.lyc) ||
        ((this.stat & 0x08) && this.mode === 0) ||
        ((this.stat & 0x10) && this.mode === 1) ||
        ((this.stat & 0x20) && this.mode === 2);
    }
    if (line && !this.statLine) this.if_ |= 0x02;
    this.statLine = !!line;
  }

  tickPpu(cycles) {
    if (!(this.lcdc & 0x80)) return;
    this.dot += cycles;
    for (;;) {
      if (this.mode === 2) {
        if (this.dot < 80) break;
        this.dot -= 80; this.mode = 3;
      } else if (this.mode === 3) {
        if (this.dot < 172) break;
        this.dot -= 172; this.mode = 0;
        this.renderLine();
        if (this.hdmaActive) this.hdmaBlock();
        this.updateStat();
      } else if (this.mode === 0) {
        if (this.dot < 204) break;
        this.dot -= 204; this.ly++;
        if (this.ly === 144) {
          this.mode = 1; this.if_ |= 0x01; this.frameDone = true;
        } else this.mode = 2;
        this.updateStat();
      } else {
        if (this.dot < 456) break;
        this.dot -= 456; this.ly++;
        if (this.ly > 153) { this.ly = 0; this.mode = 2; this.windowLine = 0; }
        this.updateStat();
      }
    }
  }

  renderLine() {
    const ly = this.ly, vram = this.vram, fb = this.framebuffer, cgb = this.cgb, lcdc = this.lcdc;
    const base = ly * 160;
    const bgIdx = this.bgIdx, bgPri = this.bgPri;
    const dmg = this.dmgColors, bgp = this.bgp;
    const signedTiles = !(lcdc & 0x10);

    if (cgb || (lcdc & 1)) {
      const mapBase = (lcdc & 0x08) ? 0x1C00 : 0x1800;
      const y = (ly + this.scy) & 0xFF;
      const rowBase = mapBase + ((y >> 3) << 5);
      const scx = this.scx;
      let x = 0;
      while (x < 160) {
        const px = (x + scx) & 0xFF;
        const idx = rowBase + (px >> 3);
        const tile = vram[idx];
        const attr = cgb ? vram[0x2000 + idx] : 0;
        let addr = signedTiles ? 0x1000 + (((tile << 24) >> 24) << 4) : (tile << 4);
        if (attr & 0x08) addr += 0x2000;
        let row = y & 7;
        if (attr & 0x40) row = 7 - row;
        const lo = vram[addr + row * 2], hi = vram[addr + row * 2 + 1];
        const pal = (attr & 7) << 2;
        for (let p = px & 7; p < 8 && x < 160; p++, x++) {
          const bit = (attr & 0x20) ? p : 7 - p;
          const ci = ((lo >> bit) & 1) | (((hi >> bit) & 1) << 1);
          bgIdx[x] = ci; bgPri[x] = attr & 0x80;
          fb[base + x] = cgb ? this.bgColors[pal + ci] : dmg[(bgp >> (ci << 1)) & 3];
        }
      }
      // Window
      const wx = this.wx - 7;
      if ((lcdc & 0x20) && ly >= this.wy && this.wx <= 166) {
        const wmap = (lcdc & 0x40) ? 0x1C00 : 0x1800;
        const wyl = this.windowLine;
        const wrow = wmap + ((wyl >> 3) << 5);
        for (let x2 = Math.max(0, wx); x2 < 160; x2++) {
          const wpx = x2 - wx;
          const idx = wrow + (wpx >> 3);
          const tile = vram[idx];
          const attr = cgb ? vram[0x2000 + idx] : 0;
          let addr = signedTiles ? 0x1000 + (((tile << 24) >> 24) << 4) : (tile << 4);
          if (attr & 0x08) addr += 0x2000;
          let row = wyl & 7;
          if (attr & 0x40) row = 7 - row;
          const lo = vram[addr + row * 2], hi = vram[addr + row * 2 + 1];
          const p = wpx & 7;
          const bit = (attr & 0x20) ? p : 7 - p;
          const ci = ((lo >> bit) & 1) | (((hi >> bit) & 1) << 1);
          bgIdx[x2] = ci; bgPri[x2] = attr & 0x80;
          fb[base + x2] = cgb ? this.bgColors[((attr & 7) << 2) + ci] : dmg[(bgp >> (ci << 1)) & 3];
        }
        this.windowLine++;
      }
    } else {
      for (let x = 0; x < 160; x++) { bgIdx[x] = 0; bgPri[x] = 0; fb[base + x] = dmg[0]; }
    }

    // Sprites
    if (lcdc & 0x02) {
      const h = (lcdc & 0x04) ? 16 : 8;
      const oam = this.oam;
      const list = [];
      for (let i = 0; i < 40 && list.length < 10; i++) {
        const sy = oam[i * 4] - 16;
        if (ly >= sy && ly < sy + h) list.push(i);
      }
      if (!cgb) list.sort((a, b) => (oam[a * 4 + 1] - oam[b * 4 + 1]) || (a - b));
      const drawn = this.objDrawn;
      drawn.fill(0);
      const masterPri = cgb && !(lcdc & 1);
      for (const i of list) {
        const o = i * 4;
        const sy = oam[o] - 16, sx = oam[o + 1] - 8, attr = oam[o + 3];
        let tile = oam[o + 2];
        if (h === 16) tile &= 0xFE;
        let row = ly - sy;
        if (attr & 0x40) row = h - 1 - row;
        let addr = (tile << 4) + row * 2;
        if (cgb && (attr & 0x08)) addr += 0x2000;
        const lo = vram[addr], hi = vram[addr + 1];
        for (let p = 0; p < 8; p++) {
          const x = sx + p;
          if (x < 0 || x >= 160 || drawn[x]) continue;
          const bit = (attr & 0x20) ? p : 7 - p;
          const ci = ((lo >> bit) & 1) | (((hi >> bit) & 1) << 1);
          if (ci === 0) continue;
          drawn[x] = 1;
          if (!masterPri && bgIdx[x] !== 0 && ((attr & 0x80) || (cgb && bgPri[x]))) continue;
          if (cgb) fb[base + x] = this.objColors[((attr & 7) << 2) + ci];
          else {
            const obp = (attr & 0x10) ? this.obp1 : this.obp0;
            fb[base + x] = dmg[((attr & 0x10) ? 8 : 4) + ((obp >> (ci << 1)) & 3)];
          }
        }
      }
    }
  }

  // ---------------- CPU ----------------
  fetch() {
    const v = this.read(this.pc);
    if (this.haltBug) this.haltBug = false;
    else this.pc = (this.pc + 1) & 0xFFFF;
    return v;
  }
  fetch16() { const lo = this.fetch(); return lo | (this.fetch() << 8); }
  push(v) { this.sp = (this.sp - 1) & 0xFFFF; this.write(this.sp, v >> 8); this.sp = (this.sp - 1) & 0xFFFF; this.write(this.sp, v & 0xFF); }
  pop() { const lo = this.read(this.sp); this.sp = (this.sp + 1) & 0xFFFF; const hi = this.read(this.sp); this.sp = (this.sp + 1) & 0xFFFF; return lo | (hi << 8); }

  getR(i) {
    switch (i) {
      case 0: return this.b; case 1: return this.c; case 2: return this.d; case 3: return this.e;
      case 4: return this.h; case 5: return this.l; case 6: return this.read((this.h << 8) | this.l); default: return this.a;
    }
  }
  setR(i, v) {
    switch (i) {
      case 0: this.b = v; break; case 1: this.c = v; break; case 2: this.d = v; break; case 3: this.e = v; break;
      case 4: this.h = v; break; case 5: this.l = v; break; case 6: this.write((this.h << 8) | this.l, v); break; default: this.a = v;
    }
  }
  get hl() { return (this.h << 8) | this.l; }
  set hl(v) { this.h = (v >> 8) & 0xFF; this.l = v & 0xFF; }
  get bc() { return (this.b << 8) | this.c; }
  set bc(v) { this.b = (v >> 8) & 0xFF; this.c = v & 0xFF; }
  get de() { return (this.d << 8) | this.e; }
  set de(v) { this.d = (v >> 8) & 0xFF; this.e = v & 0xFF; }

  inc8(v) { const r = (v + 1) & 0xFF; this.f = (this.f & FC) | (r ? 0 : FZ) | ((v & 0xF) === 0xF ? FH : 0); return r; }
  dec8(v) { const r = (v - 1) & 0xFF; this.f = (this.f & FC) | FN | (r ? 0 : FZ) | ((v & 0xF) === 0 ? FH : 0); return r; }
  addHL(v) {
    const hl = this.hl, r = hl + v;
    this.f = (this.f & FZ) | (((hl & 0xFFF) + (v & 0xFFF)) > 0xFFF ? FH : 0) | (r > 0xFFFF ? FC : 0);
    this.hl = r & 0xFFFF;
  }
  spPlus(n) { // n unsigned byte
    const e = (n << 24) >> 24, sp = this.sp;
    this.f = (((sp & 0xF) + (n & 0xF)) > 0xF ? FH : 0) | (((sp & 0xFF) + n) > 0xFF ? FC : 0);
    return (sp + e) & 0xFFFF;
  }
  alu(op, v) {
    const a = this.a;
    switch (op) {
      case 0: case 1: { // ADD / ADC
        const c = (op === 1 && (this.f & FC)) ? 1 : 0, r = a + v + c;
        this.f = ((r & 0xFF) ? 0 : FZ) | (((a & 0xF) + (v & 0xF) + c) > 0xF ? FH : 0) | (r > 0xFF ? FC : 0);
        this.a = r & 0xFF; return;
      }
      case 2: case 3: case 7: { // SUB / SBC / CP
        const c = (op === 3 && (this.f & FC)) ? 1 : 0, r = a - v - c;
        this.f = FN | ((r & 0xFF) ? 0 : FZ) | (((a & 0xF) - (v & 0xF) - c) < 0 ? FH : 0) | (r < 0 ? FC : 0);
        if (op !== 7) this.a = r & 0xFF; return;
      }
      case 4: this.a = a & v; this.f = (this.a ? 0 : FZ) | FH; return;
      case 5: this.a = a ^ v; this.f = this.a ? 0 : FZ; return;
      case 6: this.a = a | v; this.f = this.a ? 0 : FZ; return;
    }
  }

  // Executes one instruction (or interrupt dispatch); returns T-cycles at CPU clock
  step() {
    const pending = this.ie & this.if_ & 0x1F;
    if (this.halted) {
      if (!pending) return 4;
      this.halted = false;
    }
    if (this.ime && pending) {
      this.ime = 0; this.eiPending = false;
      let n = 0; while (!((pending >> n) & 1)) n++;
      this.if_ &= ~(1 << n);
      this.push(this.pc);
      this.pc = 0x40 + n * 8;
      return 20;
    }
    const enableAfter = this.eiPending;
    this.eiPending = false;
    const op = this.fetch();
    const cyc = this.exec(op);
    if (enableAfter && op !== 0xF3) this.ime = 1;
    return cyc;
  }

  exec(op) {
    if (op >= 0x40 && op < 0x80) {
      if (op === 0x76) { // HALT
        if (!this.ime && (this.ie & this.if_ & 0x1F)) this.haltBug = true;
        else this.halted = true;
        return 4;
      }
      const src = op & 7, dst = (op >> 3) & 7;
      this.setR(dst, this.getR(src));
      return (src === 6 || dst === 6) ? 8 : 4;
    }
    if (op >= 0x80 && op < 0xC0) {
      const src = op & 7;
      this.alu((op >> 3) & 7, this.getR(src));
      return src === 6 ? 8 : 4;
    }
    let t, n;
    switch (op) {
      case 0x00: return 4;
      case 0x01: this.c = this.fetch(); this.b = this.fetch(); return 12;
      case 0x02: this.write(this.bc, this.a); return 8;
      case 0x03: this.bc = (this.bc + 1) & 0xFFFF; return 8;
      case 0x04: this.b = this.inc8(this.b); return 4;
      case 0x05: this.b = this.dec8(this.b); return 4;
      case 0x06: this.b = this.fetch(); return 8;
      case 0x07: t = this.a >> 7; this.a = ((this.a << 1) | t) & 0xFF; this.f = t ? FC : 0; return 4;
      case 0x08: n = this.fetch16(); this.write(n, this.sp & 0xFF); this.write((n + 1) & 0xFFFF, this.sp >> 8); return 20;
      case 0x09: this.addHL(this.bc); return 8;
      case 0x0A: this.a = this.read(this.bc); return 8;
      case 0x0B: this.bc = (this.bc - 1) & 0xFFFF; return 8;
      case 0x0C: this.c = this.inc8(this.c); return 4;
      case 0x0D: this.c = this.dec8(this.c); return 4;
      case 0x0E: this.c = this.fetch(); return 8;
      case 0x0F: t = this.a & 1; this.a = (this.a >> 1) | (t << 7); this.f = t ? FC : 0; return 4;
      case 0x10: // STOP (used for CGB speed switch)
        this.fetch();
        if (this.cgb && (this.key1 & 1)) { this.doubleSpeed = !this.doubleSpeed; this.key1 = 0; }
        this.div = 0;
        return 4;
      case 0x11: this.e = this.fetch(); this.d = this.fetch(); return 12;
      case 0x12: this.write(this.de, this.a); return 8;
      case 0x13: this.de = (this.de + 1) & 0xFFFF; return 8;
      case 0x14: this.d = this.inc8(this.d); return 4;
      case 0x15: this.d = this.dec8(this.d); return 4;
      case 0x16: this.d = this.fetch(); return 8;
      case 0x17: t = this.a >> 7; this.a = ((this.a << 1) | ((this.f & FC) ? 1 : 0)) & 0xFF; this.f = t ? FC : 0; return 4;
      case 0x18: n = this.fetch(); this.pc = (this.pc + ((n << 24) >> 24)) & 0xFFFF; return 12;
      case 0x19: this.addHL(this.de); return 8;
      case 0x1A: this.a = this.read(this.de); return 8;
      case 0x1B: this.de = (this.de - 1) & 0xFFFF; return 8;
      case 0x1C: this.e = this.inc8(this.e); return 4;
      case 0x1D: this.e = this.dec8(this.e); return 4;
      case 0x1E: this.e = this.fetch(); return 8;
      case 0x1F: t = this.a & 1; this.a = (this.a >> 1) | ((this.f & FC) ? 0x80 : 0); this.f = t ? FC : 0; return 4;
      case 0x20: n = this.fetch(); if (!(this.f & FZ)) { this.pc = (this.pc + ((n << 24) >> 24)) & 0xFFFF; return 12; } return 8;
      case 0x21: this.l = this.fetch(); this.h = this.fetch(); return 12;
      case 0x22: t = this.hl; this.write(t, this.a); this.hl = (t + 1) & 0xFFFF; return 8;
      case 0x23: this.hl = (this.hl + 1) & 0xFFFF; return 8;
      case 0x24: this.h = this.inc8(this.h); return 4;
      case 0x25: this.h = this.dec8(this.h); return 4;
      case 0x26: this.h = this.fetch(); return 8;
      case 0x27: { // DAA
        let a = this.a, f = this.f;
        if (!(f & FN)) {
          if ((f & FC) || a > 0x99) { a += 0x60; f |= FC; }
          if ((f & FH) || (a & 0x0F) > 0x09) a += 0x06;
        } else {
          if (f & FC) a -= 0x60;
          if (f & FH) a -= 0x06;
        }
        a &= 0xFF;
        this.a = a; this.f = (f & (FN | FC)) | (a ? 0 : FZ);
        return 4;
      }
      case 0x28: n = this.fetch(); if (this.f & FZ) { this.pc = (this.pc + ((n << 24) >> 24)) & 0xFFFF; return 12; } return 8;
      case 0x29: this.addHL(this.hl); return 8;
      case 0x2A: t = this.hl; this.a = this.read(t); this.hl = (t + 1) & 0xFFFF; return 8;
      case 0x2B: this.hl = (this.hl - 1) & 0xFFFF; return 8;
      case 0x2C: this.l = this.inc8(this.l); return 4;
      case 0x2D: this.l = this.dec8(this.l); return 4;
      case 0x2E: this.l = this.fetch(); return 8;
      case 0x2F: this.a ^= 0xFF; this.f |= FN | FH; return 4;
      case 0x30: n = this.fetch(); if (!(this.f & FC)) { this.pc = (this.pc + ((n << 24) >> 24)) & 0xFFFF; return 12; } return 8;
      case 0x31: this.sp = this.fetch16(); return 12;
      case 0x32: t = this.hl; this.write(t, this.a); this.hl = (t - 1) & 0xFFFF; return 8;
      case 0x33: this.sp = (this.sp + 1) & 0xFFFF; return 8;
      case 0x34: t = this.hl; this.write(t, this.inc8(this.read(t))); return 12;
      case 0x35: t = this.hl; this.write(t, this.dec8(this.read(t))); return 12;
      case 0x36: this.write(this.hl, this.fetch()); return 12;
      case 0x37: this.f = (this.f & FZ) | FC; return 4;
      case 0x38: n = this.fetch(); if (this.f & FC) { this.pc = (this.pc + ((n << 24) >> 24)) & 0xFFFF; return 12; } return 8;
      case 0x39: this.addHL(this.sp); return 8;
      case 0x3A: t = this.hl; this.a = this.read(t); this.hl = (t - 1) & 0xFFFF; return 8;
      case 0x3B: this.sp = (this.sp - 1) & 0xFFFF; return 8;
      case 0x3C: this.a = this.inc8(this.a); return 4;
      case 0x3D: this.a = this.dec8(this.a); return 4;
      case 0x3E: this.a = this.fetch(); return 8;
      case 0x3F: this.f = (this.f & FZ) | ((this.f & FC) ^ FC); return 4;

      case 0xC0: if (!(this.f & FZ)) { this.pc = this.pop(); return 20; } return 8;
      case 0xC1: this.bc = this.pop(); return 12;
      case 0xC2: n = this.fetch16(); if (!(this.f & FZ)) { this.pc = n; return 16; } return 12;
      case 0xC3: this.pc = this.fetch16(); return 16;
      case 0xC4: n = this.fetch16(); if (!(this.f & FZ)) { this.push(this.pc); this.pc = n; return 24; } return 12;
      case 0xC5: this.push(this.bc); return 16;
      case 0xC6: this.alu(0, this.fetch()); return 8;
      case 0xC7: this.push(this.pc); this.pc = 0x00; return 16;
      case 0xC8: if (this.f & FZ) { this.pc = this.pop(); return 20; } return 8;
      case 0xC9: this.pc = this.pop(); return 16;
      case 0xCA: n = this.fetch16(); if (this.f & FZ) { this.pc = n; return 16; } return 12;
      case 0xCB: return this.execCB();
      case 0xCC: n = this.fetch16(); if (this.f & FZ) { this.push(this.pc); this.pc = n; return 24; } return 12;
      case 0xCD: n = this.fetch16(); this.push(this.pc); this.pc = n; return 24;
      case 0xCE: this.alu(1, this.fetch()); return 8;
      case 0xCF: this.push(this.pc); this.pc = 0x08; return 16;
      case 0xD0: if (!(this.f & FC)) { this.pc = this.pop(); return 20; } return 8;
      case 0xD1: this.de = this.pop(); return 12;
      case 0xD2: n = this.fetch16(); if (!(this.f & FC)) { this.pc = n; return 16; } return 12;
      case 0xD4: n = this.fetch16(); if (!(this.f & FC)) { this.push(this.pc); this.pc = n; return 24; } return 12;
      case 0xD5: this.push(this.de); return 16;
      case 0xD6: this.alu(2, this.fetch()); return 8;
      case 0xD7: this.push(this.pc); this.pc = 0x10; return 16;
      case 0xD8: if (this.f & FC) { this.pc = this.pop(); return 20; } return 8;
      case 0xD9: this.pc = this.pop(); this.ime = 1; return 16;
      case 0xDA: n = this.fetch16(); if (this.f & FC) { this.pc = n; return 16; } return 12;
      case 0xDC: n = this.fetch16(); if (this.f & FC) { this.push(this.pc); this.pc = n; return 24; } return 12;
      case 0xDE: this.alu(3, this.fetch()); return 8;
      case 0xDF: this.push(this.pc); this.pc = 0x18; return 16;
      case 0xE0: this.write(0xFF00 | this.fetch(), this.a); return 12;
      case 0xE1: this.hl = this.pop(); return 12;
      case 0xE2: this.write(0xFF00 | this.c, this.a); return 8;
      case 0xE5: this.push(this.hl); return 16;
      case 0xE6: this.alu(4, this.fetch()); return 8;
      case 0xE7: this.push(this.pc); this.pc = 0x20; return 16;
      case 0xE8: this.sp = this.spPlus(this.fetch()); return 16;
      case 0xE9: this.pc = this.hl; return 4;
      case 0xEA: this.write(this.fetch16(), this.a); return 16;
      case 0xEE: this.alu(5, this.fetch()); return 8;
      case 0xEF: this.push(this.pc); this.pc = 0x28; return 16;
      case 0xF0: this.a = this.read(0xFF00 | this.fetch()); return 12;
      case 0xF1: t = this.pop(); this.a = t >> 8; this.f = t & 0xF0; return 12;
      case 0xF2: this.a = this.read(0xFF00 | this.c); return 8;
      case 0xF3: this.ime = 0; this.eiPending = false; return 4;
      case 0xF5: this.push((this.a << 8) | this.f); return 16;
      case 0xF6: this.alu(6, this.fetch()); return 8;
      case 0xF7: this.push(this.pc); this.pc = 0x30; return 16;
      case 0xF8: this.hl = this.spPlus(this.fetch()); return 12;
      case 0xF9: this.sp = this.hl; return 8;
      case 0xFA: this.a = this.read(this.fetch16()); return 16;
      case 0xFB: this.eiPending = true; return 4;
      case 0xFE: this.alu(7, this.fetch()); return 8;
      case 0xFF: this.push(this.pc); this.pc = 0x38; return 16;
      default: return 4; // illegal opcode: treat as NOP
    }
  }

  execCB() {
    const op = this.fetch();
    const r = op & 7, b = (op >> 3) & 7, g = op >> 6;
    let v = this.getR(r);
    if (g === 1) { // BIT
      this.f = (this.f & FC) | FH | (((v >> b) & 1) ? 0 : FZ);
      return r === 6 ? 12 : 8;
    }
    if (g === 2) v &= ~(1 << b);
    else if (g === 3) v |= (1 << b);
    else {
      let c;
      switch (b) {
        case 0: c = v >> 7; v = ((v << 1) | c) & 0xFF; break;
        case 1: c = v & 1; v = (v >> 1) | (c << 7); break;
        case 2: c = v >> 7; v = ((v << 1) | ((this.f & FC) ? 1 : 0)) & 0xFF; break;
        case 3: c = v & 1; v = (v >> 1) | ((this.f & FC) ? 0x80 : 0); break;
        case 4: c = v >> 7; v = (v << 1) & 0xFF; break;
        case 5: c = v & 1; v = (v >> 1) | (v & 0x80); break;
        case 6: c = 0; v = ((v & 0x0F) << 4) | (v >> 4); break;
        default: c = v & 1; v >>= 1;
      }
      this.f = (v ? 0 : FZ) | (c ? FC : 0);
    }
    this.setR(r, v & 0xFF);
    return r === 6 ? 16 : 8;
  }

  // ---------------- Main loop ----------------
  // Runs one video frame worth of time (70224 dots)
  runFrame() {
    this.frameDone = false;
    while (this.frameCycles < 70224) {
      const c = this.step();
      this.tickTimer(c);
      const dots = this.doubleSpeed ? c >> 1 : c;
      this.tickPpu(dots);
      this.apu.tick(dots);
      this.frameCycles += dots;
    }
    this.frameCycles -= 70224;
  }

  setButton(bit, down) {
    if (down) { if (!(this.buttons & (1 << bit))) this.if_ |= 0x10; this.buttons |= (1 << bit); }
    else this.buttons &= ~(1 << bit);
  }

  // ---------------- Save states ----------------
  static SKIP = new Set(['cart', 'apu', 'framebuffer', 'bgIdx', 'bgPri', 'objDrawn', 'serialOut', 'dmgColors', 'buttons', 'paletteName']);

  saveState() {
    const s = { v: 1, title: this.cart.title, gb: snap(this, GameBoy.SKIP), cart: snap(this.cart, new Set(['rom', 'title'])), apu: this.apu.saveState() };
    return JSON.stringify(s);
  }

  loadState(json) {
    const s = JSON.parse(json);
    if (s.title !== this.cart.title) throw new Error('This save state is for a different game.');
    restore(this, s.gb);
    restore(this.cart, s.cart);
    this.apu.loadState(s.apu);
  }
}

function b64(u8) {
  if (typeof Buffer !== 'undefined') return Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength).toString('base64');
  let s = ''; const CH = 0x8000;
  for (let i = 0; i < u8.length; i += CH) s += String.fromCharCode.apply(null, u8.subarray(i, i + CH));
  return btoa(s);
}
function unb64(str) {
  if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(str, 'base64'));
  const s = atob(str); const u = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i);
  return u;
}
function snap(obj, skip) {
  const out = {};
  for (const k of Object.keys(obj)) {
    if (skip && skip.has(k)) continue;
    const v = obj[k];
    if (typeof v === 'number' || typeof v === 'boolean') out[k] = v;
    else if (ArrayBuffer.isView(v)) out[k] = { t: v.constructor.name, d: b64(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)) };
    else if (v && typeof v === 'object' && !Array.isArray(v)) out[k] = { o: snap(v) };
  }
  return out;
}
function restore(obj, data) {
  for (const k of Object.keys(data)) {
    const v = data[k];
    if (v && typeof v === 'object' && v.t) {
      const bytes = unb64(v.d);
      const target = obj[k];
      if (target && ArrayBuffer.isView(target)) new Uint8Array(target.buffer, target.byteOffset, target.byteLength).set(bytes.subarray(0, target.byteLength));
    } else if (v && typeof v === 'object' && v.o) {
      if (obj[k]) restore(obj[k], v.o);
    } else obj[k] = v;
  }
}

if (typeof module !== 'undefined') module.exports = { GameBoy, DMG_PALETTES, snap, restore };
else { globalThis.GameBoy = GameBoy; globalThis.GBSnap = { snap, restore }; }
