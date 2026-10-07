'use strict';
// Game Boy sound: 2 square channels (one with sweep), wave channel, noise channel.

const DUTY = [
  [0, 0, 0, 0, 0, 0, 0, 1],
  [1, 0, 0, 0, 0, 0, 0, 1],
  [1, 0, 0, 0, 0, 1, 1, 1],
  [0, 1, 1, 1, 1, 1, 1, 0],
];
const READ_MASK = [
  0x80, 0x3F, 0x00, 0xFF, 0xBF, 0xFF, 0x3F, 0x00, 0xFF, 0xBF, // NR10-NR24
  0x7F, 0xFF, 0x9F, 0xFF, 0xBF, 0xFF, 0xFF, 0x00, 0x00, 0xBF, // NR30-NR44
  0x00, 0x00, 0x70,                                           // NR50-NR52
];
const CLOCK = 4194304;

function makeSquare() {
  return { on: false, dac: false, len: 0, lenEn: false, duty: 0, freq: 0, timer: 0, pos: 0, vol: 0, envInit: 0, envUp: false, envPer: 0, envTimer: 0,
    swPer: 0, swNeg: false, swShift: 0, swTimer: 0, swEn: false, shadow: 0, negUsed: false };
}

class APU {
  constructor(sampleRate) {
    this.sampleRate = sampleRate;
    this.bufSize = 16384;
    this.bufL = new Float32Array(this.bufSize);
    this.bufR = new Float32Array(this.bufSize);
    this.wpos = 0; this.rpos = 0;
    this.regs = new Uint8Array(0x30);
    this.waveRam = new Uint8Array(16);
    this.reset();
  }

  reset() {
    this.power = true;
    this.regs.fill(0);
    this.regs[0x24 - 0x10] = 0x77; this.regs[0x25 - 0x10] = 0xF3;
    this.sq1 = makeSquare(); this.sq2 = makeSquare();
    this.wave = { on: false, dac: false, len: 0, lenEn: false, freq: 0, timer: 0, pos: 0, volCode: 0, sample: 0 };
    this.noise = { on: false, dac: false, len: 0, lenEn: false, vol: 0, envInit: 0, envUp: false, envPer: 0, envTimer: 0, lfsr: 0x7FFF, shift: 0, width: false, div: 0, timer: 8 };
    this.fs = 0;
    this.accL = 0; this.accR = 0; this.accN = 0; this.sampleClock = 0;
    this.capL = 0; this.capR = 0;
  }

  read(r) {
    if (r >= 0x30) return this.waveRam[r - 0x30];
    if (r === 0x26) {
      return (this.power ? 0x80 : 0) | 0x70 | (this.sq1.on ? 1 : 0) | (this.sq2.on ? 2 : 0) | (this.wave.on ? 4 : 0) | (this.noise.on ? 8 : 0);
    }
    const i = r - 0x10;
    if (i >= READ_MASK.length) return 0xFF;
    return this.regs[i] | READ_MASK[i];
  }

  write(r, v) {
    if (r >= 0x30) { this.waveRam[r - 0x30] = v; return; }
    if (r === 0x26) {
      const on = !!(v & 0x80);
      if (this.power && !on) {
        for (let i = 0; i < 0x16; i++) this.regs[i] = 0;
        const l1 = this.sq1.len, l2 = this.sq2.len; // length counters survive power-off on DMG
        this.sq1 = makeSquare(); this.sq2 = makeSquare(); this.sq1.len = l1; this.sq2.len = l2;
        const w = this.wave, n = this.noise;
        w.on = w.dac = w.lenEn = false; w.freq = w.volCode = 0;
        n.on = n.dac = n.lenEn = false; n.vol = n.envInit = n.envPer = n.shift = n.div = 0; n.envUp = n.width = false;
      }
      if (!this.power && on) this.fs = 0;
      this.power = on;
      return;
    }
    if (!this.power) {
      // While powered off only the length counters can be written (DMG behaviour)
      if (r === 0x11) this.sq1.len = 64 - (v & 63);
      else if (r === 0x16) this.sq2.len = 64 - (v & 63);
      else if (r === 0x1B) this.wave.len = 256 - v;
      else if (r === 0x20) this.noise.len = 64 - (v & 63);
      return;
    }
    this.regs[r - 0x10] = v;
    const s1 = this.sq1, s2 = this.sq2, w = this.wave, n = this.noise;
    switch (r) {
      case 0x10: s1.swPer = (v >> 4) & 7; s1.swNeg = !!(v & 8); s1.swShift = v & 7; if (s1.negUsed && !s1.swNeg) s1.on = false; break;
      case 0x11: s1.duty = v >> 6; s1.len = 64 - (v & 63); break;
      case 0x12: this.env(s1, v); break;
      case 0x13: s1.freq = (s1.freq & 0x700) | v; break;
      case 0x14: s1.freq = (s1.freq & 0xFF) | ((v & 7) << 8); this.lenEnable(s1, v, 64); if (v & 0x80) this.triggerSquare(s1, true); break;
      case 0x16: s2.duty = v >> 6; s2.len = 64 - (v & 63); break;
      case 0x17: this.env(s2, v); break;
      case 0x18: s2.freq = (s2.freq & 0x700) | v; break;
      case 0x19: s2.freq = (s2.freq & 0xFF) | ((v & 7) << 8); this.lenEnable(s2, v, 64); if (v & 0x80) this.triggerSquare(s2, false); break;
      case 0x1A: w.dac = !!(v & 0x80); if (!w.dac) w.on = false; break;
      case 0x1B: w.len = 256 - v; break;
      case 0x1C: w.volCode = (v >> 5) & 3; break;
      case 0x1D: w.freq = (w.freq & 0x700) | v; break;
      case 0x1E:
        w.freq = (w.freq & 0xFF) | ((v & 7) << 8); this.lenEnable(w, v, 256);
        if (v & 0x80) { w.on = w.dac; if (w.len === 0) w.len = 256; w.timer = (2048 - w.freq) * 2; w.pos = 0; }
        break;
      case 0x20: n.len = 64 - (v & 63); break;
      case 0x21: this.env(n, v); break;
      case 0x22: n.shift = v >> 4; n.width = !!(v & 8); n.div = v & 7; break;
      case 0x23:
        this.lenEnable(n, v, 64);
        if (v & 0x80) {
          n.on = n.dac; if (n.len === 0) n.len = 64;
          n.vol = n.envInit; n.envTimer = n.envPer || 8; n.lfsr = 0x7FFF; n.timer = this.noisePeriod();
        }
        break;
    }
  }

  env(ch, v) {
    ch.envInit = v >> 4; ch.envUp = !!(v & 8); ch.envPer = v & 7;
    ch.dac = (v & 0xF8) !== 0;
    if (!ch.dac) ch.on = false;
  }

  lenEnable(ch, v, max) {
    const was = ch.lenEn;
    ch.lenEn = !!(v & 0x40);
    // Extra length clock when enabling length during the first half of the length period
    if (!was && ch.lenEn && (this.fs & 1) && ch.len > 0) {
      ch.len--;
      if (ch.len === 0 && !(v & 0x80)) ch.on = false;
    }
    if ((v & 0x80) && ch.len === 0) ch.len = (ch.lenEn && (this.fs & 1)) ? max - 1 : max;
  }

  noisePeriod() { const n = this.noise; return (n.div ? n.div * 16 : 8) << n.shift; }

  sweepCalc(s) {
    const d = s.shadow >> s.swShift;
    const nf = s.swNeg ? s.shadow - d : s.shadow + d;
    if (s.swNeg) s.negUsed = true;
    if (nf > 2047) s.on = false;
    return nf;
  }

  triggerSquare(s, sweep) {
    s.on = s.dac;
    if (s.len === 0) s.len = 64;
    s.timer = (2048 - s.freq) * 4;
    s.vol = s.envInit; s.envTimer = s.envPer || 8;
    if (sweep) {
      s.shadow = s.freq; s.negUsed = false;
      s.swTimer = s.swPer || 8;
      s.swEn = s.swPer > 0 || s.swShift > 0;
      if (s.swShift) this.sweepCalc(s);
    }
  }

  // Frame sequencer, clocked at 512 Hz by the DIV register
  divEvent() {
    if (!this.power) return;
    const step = this.fs;
    this.fs = (this.fs + 1) & 7;
    if (!(step & 1)) {
      for (const ch of [this.sq1, this.sq2, this.wave, this.noise]) {
        if (ch.lenEn && ch.len > 0) { ch.len--; if (ch.len === 0) ch.on = false; }
      }
    }
    if (step === 2 || step === 6) {
      const s = this.sq1;
      if (--s.swTimer <= 0) {
        s.swTimer = s.swPer || 8;
        if (s.swEn && s.swPer) {
          const nf = this.sweepCalc(s);
          if (nf <= 2047 && s.swShift) { s.shadow = nf; s.freq = nf; this.sweepCalc(s); }
        }
      }
    }
    if (step === 7) {
      for (const ch of [this.sq1, this.sq2, this.noise]) {
        if (!ch.envPer) continue;
        if (--ch.envTimer <= 0) {
          ch.envTimer = ch.envPer;
          if (ch.envUp && ch.vol < 15) ch.vol++;
          else if (!ch.envUp && ch.vol > 0) ch.vol--;
        }
      }
    }
  }

  tick(cycles) {
    const s1 = this.sq1, s2 = this.sq2, w = this.wave, n = this.noise;
    s1.timer -= cycles; while (s1.timer <= 0) { s1.timer += (2048 - s1.freq) * 4; s1.pos = (s1.pos + 1) & 7; }
    s2.timer -= cycles; while (s2.timer <= 0) { s2.timer += (2048 - s2.freq) * 4; s2.pos = (s2.pos + 1) & 7; }
    w.timer -= cycles;
    while (w.timer <= 0) {
      w.timer += (2048 - w.freq) * 2; w.pos = (w.pos + 1) & 31;
      const b = this.waveRam[w.pos >> 1];
      w.sample = (w.pos & 1) ? (b & 0x0F) : (b >> 4);
    }
    n.timer -= cycles;
    while (n.timer <= 0) {
      n.timer += this.noisePeriod();
      const x = (n.lfsr & 1) ^ ((n.lfsr >> 1) & 1);
      n.lfsr = (n.lfsr >> 1) | (x << 14);
      if (n.width) n.lfsr = (n.lfsr & ~0x40) | (x << 6);
    }

    let l = 0, r = 0;
    if (this.power) {
      const nr51 = this.regs[0x15];
      const o1 = s1.on && s1.dac ? DUTY[s1.duty][s1.pos] * s1.vol : 0;
      const o2 = s2.on && s2.dac ? DUTY[s2.duty][s2.pos] * s2.vol : 0;
      const o3 = w.on && w.dac && w.volCode ? (w.sample >> (w.volCode - 1)) : 0;
      const o4 = n.on && n.dac && !(n.lfsr & 1) ? n.vol : 0;
      if (nr51 & 0x10) l += o1; if (nr51 & 0x01) r += o1;
      if (nr51 & 0x20) l += o2; if (nr51 & 0x02) r += o2;
      if (nr51 & 0x40) l += o3; if (nr51 & 0x04) r += o3;
      if (nr51 & 0x80) l += o4; if (nr51 & 0x08) r += o4;
      const nr50 = this.regs[0x14];
      l *= (((nr50 >> 4) & 7) + 1) / 8;
      r *= ((nr50 & 7) + 1) / 8;
    }
    this.accL += l * cycles; this.accR += r * cycles; this.accN += cycles;
    this.sampleClock += cycles * this.sampleRate;
    while (this.sampleClock >= CLOCK) {
      this.sampleClock -= CLOCK;
      let L = this.accN ? this.accL / this.accN / 60 : 0;
      let R = this.accN ? this.accR / this.accN / 60 : 0;
      this.accL = this.accR = this.accN = 0;
      // High-pass filter removes the DC offset, like the capacitor on real hardware
      const outL = L - this.capL; this.capL = L - outL * 0.996;
      const outR = R - this.capR; this.capR = R - outR * 0.996;
      this.bufL[this.wpos] = outL; this.bufR[this.wpos] = outR;
      this.wpos = (this.wpos + 1) % this.bufSize;
      if (this.wpos === this.rpos) this.rpos = (this.rpos + 1) % this.bufSize; // overflow: drop oldest
    }
  }

  available() { return (this.wpos - this.rpos + this.bufSize) % this.bufSize; }

  // Pull samples for the audio device; pads with the last value if we run short
  readInto(outL, outR) {
    let lastL = 0, lastR = 0;
    for (let i = 0; i < outL.length; i++) {
      if (this.rpos !== this.wpos) {
        lastL = this.bufL[this.rpos]; lastR = this.bufR[this.rpos];
        this.rpos = (this.rpos + 1) % this.bufSize;
      }
      outL[i] = lastL; outR[i] = lastR;
    }
  }

  saveState() {
    const S = (typeof GBSnap !== 'undefined') ? GBSnap : require('./gb.js');
    return S.snap(this, new Set(['bufL', 'bufR', 'wpos', 'rpos', 'sampleRate', 'bufSize']));
  }
  loadState(s) {
    const S = (typeof GBSnap !== 'undefined') ? GBSnap : require('./gb.js');
    S.restore(this, s);
  }
}

if (typeof module !== 'undefined') module.exports = { APU };
