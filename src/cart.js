'use strict';
// Cartridge + memory bank controllers (MBC1, MBC2, MBC3 with RTC, MBC5)

class Cart {
  constructor(rom) {
    this.rom = rom;
    const t = rom[0x147];
    this.type = t;
    this.mbc = 0;
    if (t >= 0x01 && t <= 0x03) this.mbc = 1;
    else if (t === 0x05 || t === 0x06) this.mbc = 2;
    else if (t >= 0x0F && t <= 0x13) this.mbc = 3;
    else if (t >= 0x19 && t <= 0x1E) this.mbc = 5;
    this.hasBattery = [0x03, 0x06, 0x09, 0x0D, 0x0F, 0x10, 0x13, 0x1B, 0x1E, 0x22, 0xFF].includes(t);
    this.hasRtc = t === 0x0F || t === 0x10;
    const ramSizes = [0, 0x800, 0x2000, 0x8000, 0x20000, 0x10000];
    let ramSize = ramSizes[rom[0x149]] || 0;
    if (this.mbc === 2) ramSize = 512;
    this.ram = new Uint8Array(Math.max(ramSize, 0));
    this.romBanks = Math.max(2, rom.length >> 14);
    this.ramBanks = Math.max(1, ramSize >> 13);
    this.romBank = 1;
    this.romBankHi = 0; // MBC1 upper bits / MBC5 bit 8
    this.ramBank = 0;
    this.ramEnabled = false;
    this.mode = 0;
    // RTC: live registers + latched copy
    this.rtc = new Uint8Array(5);     // s, m, h, dl, dh
    this.rtcLatch = new Uint8Array(5);
    this.rtcLatchPrev = 0xFF;
    this.rtcLast = Math.floor(Date.now() / 1000);
    this.ramDirty = false;
    this.title = '';
    for (let i = 0x134; i < 0x143; i++) {
      const c = rom[i];
      if (c === 0) break;
      if (c >= 32 && c < 127) this.title += String.fromCharCode(c);
    }
    this.title = this.title.trim();
  }

  rtcUpdate() {
    const now = Math.floor(Date.now() / 1000);
    let delta = now - this.rtcLast;
    this.rtcLast = now;
    if (delta <= 0 || (this.rtc[4] & 0x40)) return; // halted
    const r = this.rtc;
    let days = r[3] | ((r[4] & 1) << 8);
    let total = r[0] + r[1] * 60 + r[2] * 3600 + days * 86400 + delta;
    r[0] = total % 60; total = Math.floor(total / 60);
    r[1] = total % 60; total = Math.floor(total / 60);
    r[2] = total % 24; total = Math.floor(total / 24);
    days = total;
    if (days > 511) { days &= 511; r[4] |= 0x80; }
    r[3] = days & 0xFF;
    r[4] = (r[4] & 0xFE) | (days >> 8);
  }

  readRom(a) {
    const rom = this.rom;
    if (a < 0x4000) {
      if (this.mbc === 1 && this.mode === 1) {
        const bank = (this.romBankHi << 5) % this.romBanks;
        return rom[(bank << 14) | a] ?? 0xFF;
      }
      return rom[a];
    }
    let bank;
    switch (this.mbc) {
      case 0: bank = 1; break;
      case 1: bank = (this.romBankHi << 5) | this.romBank; break;
      case 5: bank = (this.romBankHi << 8) | this.romBank; break;
      default: bank = this.romBank;
    }
    bank %= this.romBanks;
    const v = rom[(bank << 14) | (a & 0x3FFF)];
    return v === undefined ? 0xFF : v;
  }

  writeRom(a, v) {
    switch (this.mbc) {
      case 1:
        if (a < 0x2000) this.ramEnabled = (v & 0x0F) === 0x0A;
        else if (a < 0x4000) { this.romBank = v & 0x1F; if (this.romBank === 0) this.romBank = 1; }
        else if (a < 0x6000) this.romBankHi = v & 3;
        else this.mode = v & 1;
        break;
      case 2:
        if (a < 0x4000) {
          if (a & 0x100) { this.romBank = v & 0x0F; if (this.romBank === 0) this.romBank = 1; }
          else this.ramEnabled = (v & 0x0F) === 0x0A;
        }
        break;
      case 3:
        if (a < 0x2000) this.ramEnabled = (v & 0x0F) === 0x0A;
        else if (a < 0x4000) { this.romBank = v & 0x7F; if (this.romBank === 0) this.romBank = 1; }
        else if (a < 0x6000) this.ramBank = v;
        else {
          if (this.rtcLatchPrev === 0 && v === 1 && this.hasRtc) {
            this.rtcUpdate();
            this.rtcLatch.set(this.rtc);
          }
          this.rtcLatchPrev = v;
        }
        break;
      case 5:
        if (a < 0x2000) this.ramEnabled = (v & 0x0F) === 0x0A;
        else if (a < 0x3000) this.romBank = v;
        else if (a < 0x4000) this.romBankHi = v & 1;
        else if (a < 0x6000) this.ramBank = v & 0x0F;
        break;
    }
  }

  ramOffset(a) {
    let bank = 0;
    if (this.mbc === 1) bank = this.mode === 1 ? this.romBankHi : 0;
    else if (this.mbc === 3 || this.mbc === 5) bank = this.ramBank;
    bank %= this.ramBanks;
    return (bank << 13) | (a & 0x1FFF);
  }

  readRam(a) {
    if (!this.ramEnabled) return 0xFF;
    if (this.mbc === 2) return this.ram[a & 0x1FF] | 0xF0;
    if (this.mbc === 3 && this.ramBank >= 0x08 && this.ramBank <= 0x0C) {
      return this.hasRtc ? this.rtcLatch[this.ramBank - 8] : 0xFF;
    }
    if (this.mbc === 3 && this.ramBank > 3) return 0xFF;
    if (this.ram.length === 0) return 0xFF;
    const v = this.ram[this.ramOffset(a) % this.ram.length];
    return v;
  }

  writeRam(a, v) {
    if (!this.ramEnabled) return;
    if (this.mbc === 2) { this.ram[a & 0x1FF] = v & 0x0F; this.ramDirty = true; return; }
    if (this.mbc === 3 && this.ramBank >= 0x08 && this.ramBank <= 0x0C) {
      if (!this.hasRtc) return;
      this.rtcUpdate();
      const i = this.ramBank - 8;
      const masks = [0x3F, 0x3F, 0x1F, 0xFF, 0xC1];
      this.rtc[i] = v & masks[i];
      this.rtcLatch[i] = this.rtc[i];
      this.ramDirty = true;
      return;
    }
    if (this.mbc === 3 && this.ramBank > 3) return;
    if (this.ram.length === 0) return;
    this.ram[this.ramOffset(a) % this.ram.length] = v;
    this.ramDirty = true;
  }

  // Battery save, compatible with the common "RAM + 48-byte RTC footer" .sav format
  exportSave() {
    if (!this.hasRtc) return this.ram.slice();
    this.rtcUpdate();
    const out = new Uint8Array(this.ram.length + 48);
    out.set(this.ram);
    const dv = new DataView(out.buffer);
    let o = this.ram.length;
    for (let i = 0; i < 5; i++) { dv.setUint32(o, this.rtc[i], true); o += 4; }
    for (let i = 0; i < 5; i++) { dv.setUint32(o, this.rtcLatch[i], true); o += 4; }
    dv.setUint32(o, this.rtcLast >>> 0, true);
    dv.setUint32(o + 4, Math.floor(this.rtcLast / 4294967296), true);
    return out;
  }

  importSave(data) {
    const n = Math.min(this.ram.length, data.length);
    this.ram.set(data.subarray(0, n));
    if (this.hasRtc && data.length >= this.ram.length + 44) {
      const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
      let o = this.ram.length;
      for (let i = 0; i < 5; i++) { this.rtc[i] = dv.getUint32(o, true) & 0xFF; o += 4; }
      for (let i = 0; i < 5; i++) { this.rtcLatch[i] = dv.getUint32(o, true) & 0xFF; o += 4; }
      let ts = dv.getUint32(o, true);
      if (data.length >= this.ram.length + 48) ts += dv.getUint32(o + 4, true) * 4294967296;
      this.rtcLast = ts || Math.floor(Date.now() / 1000);
      this.rtcUpdate(); // catch up on time passed while the game was closed
    }
    this.ramDirty = false;
  }
}

if (typeof module !== 'undefined') module.exports = { Cart };
