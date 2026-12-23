/* Goldenmint Deck audio engine.
 * Three cores: the tape (six looping tracks), the spinner (scratchable record) and a capture ring.
 * In browsers with AudioWorklet each core runs on the audio thread. Elsewhere the page runs the same
 * cores inside a ScriptProcessor, so there is one copy of the sound code. */
const GM = {};
const BINS = 512;
const TNL = 6;
const TLN = Array.from({ length: TNL }, (_, k) => k);

GM.Tape = class {
  constructor(post, sr) {
    this.post = post; this.sr = sr;
    this.len = 0; this.L = []; this.R = []; this.pos = 0; this.rate = 0; this.target = 0; this.slew = .0008;
    this.run = false; this.rec = false; this.resetAt = -1; this.comp = 0; this.wowPh = 0; this.undo = null; this.blk = 0;
    this.P = { speed: 1, fb: .8, wow: .2, vol: TLN.map(() => .9), mute: TLN.map(() => false), arm: 0, live: true };
    this.pk = TLN.map(() => new Float32Array(BINS)); this.dirty = TLN.map(() => 1);
  }
  peaks(k) { const L = this.L[k], n = L.length, pk = this.pk[k]; pk.fill(0); for (let i = 0; i < n; i += 4) { const v = Math.abs(L[i]), b = (i * BINS / n) | 0; if (v > pk[b]) pk[b] = v } this.dirty[k] = 1 }
  msg(d) {
    if (d.alloc) {
      const n = d.alloc;
      for (let k = 0; k < TNL; k++) {
        const l = new Float32Array(n), r = new Float32Array(n);
        if (this.L[k]) { l.set(this.L[k].subarray(0, Math.min(n, this.L[k].length))); r.set(this.R[k].subarray(0, Math.min(n, this.R[k].length))) }
        this.L[k] = l; this.R[k] = r;
      }
      this.len = n; this.pos %= n; for (let k = 0; k < TNL; k++) this.peaks(k);
    }
    if (d.set) Object.assign(this, d.set);
    if (d.P) Object.assign(this.P, d.P);
    if (d.recStart && this.len) { const a = this.P.arm; this.undo = { k: a, L: this.L[a].slice(), R: this.R[a].slice() }; this.rec = true }
    if (d.undo && this.undo) { const u = this.undo; this.L[u.k].set(u.L.subarray(0, this.len)); this.R[u.k].set(u.R.subarray(0, this.len)); this.peaks(u.k); this.undo = null }
    if (d.clear != null && this.len) { const k = d.clear; this.undo = { k, L: this.L[k].slice(), R: this.R[k].slice() }; this.L[k].fill(0); this.R[k].fill(0); this.peaks(k) }
    if (d.load && this.len) {
      d.load.forEach((ln, k) => { if (!ln || k >= TNL) return; this.L[k].fill(0); this.R[k].fill(0); this.L[k].set(ln.L.subarray(0, Math.min(this.len, ln.L.length))); this.R[k].set(ln.R.subarray(0, Math.min(this.len, ln.R.length))); this.peaks(k) });
    }
    if (d.dump) {
      const lanes = TLN.map(k => { const L = this.L[k]; if (!L) return null; let any = false; for (let i = 0; i < L.length; i += 64) if (L[i] !== 0) { any = true; break } return any ? { L: L.slice(), R: this.R[k].slice() } : null });
      this.post({ dump: { len: this.len, lanes } });
    }
  }
  process(ins, outs, t0, sr) {
    const oL = outs[0], oR = outs[1] || outs[0], iL = ins[0], iR = ins[1] || ins[0], n = this.len, P = this.P;
    if (!n) { oL.fill(0); if (oR !== oL) oR.fill(0); return }
    const rec = this.rec && this.run, a = P.arm, fb = P.fb, lc = P.live ? Math.min(n - 1, this.comp) : 0, pk = this.pk[a];
    for (let i = 0; i < oL.length; i++) {
      if (this.resetAt >= 0 && t0 + i / sr >= this.resetAt) { this.pos = 0; this.resetAt = -1 }
      this.rate += (this.target - this.rate) * this.slew;
      this.wowPh += .000085; const wob = 1 + P.wow * (.011 * Math.sin(this.wowPh) + .004 * Math.sin(this.wowPh * 7.3));
      const p = this.pos, i0 = p | 0, f = p - i0, i1 = i0 + 1 < n ? i0 + 1 : 0; let sl = 0, sr2 = 0;
      for (let k = 0; k < TNL; k++) { if (P.mute[k]) continue; const v = P.vol[k] ?? .9, L = this.L[k], R = this.R[k]; sl += (L[i0] + (L[i1] - L[i0]) * f) * v; sr2 += (R[i0] + (R[i1] - R[i0]) * f) * v }
      const fade = Math.min(1, Math.abs(this.rate) * 3); oL[i] = sl * fade; if (oR !== oL) oR[i] = sr2 * fade;
      if (rec && this.rate > .5 && iL) {
        const wi = (i0 - lc + n) % n, x = this.L[a][wi] * fb + iL[i]; this.L[a][wi] = x; this.R[a][wi] = this.R[a][wi] * fb + (iR ? iR[i] : iL[i]);
        const b = (wi * BINS / n) | 0, v = Math.abs(x); if (b !== this.lb) { pk[b] = 0; this.lb = b } if (v > pk[b]) pk[b] = v;
      }
      let np = p + this.rate * P.speed * wob; np %= n; if (np < 0) np += n; this.pos = np;
    }
    if (rec) this.dirty[a] = 1;
    if (++this.blk % 6 === 0) {
      const m = { st: { pos: this.pos, rate: this.rate, len: n } }, d = [];
      for (let k = 0; k < TNL; k++) if (this.dirty[k]) { d.push([k, this.pk[k].slice()]); this.dirty[k] = 0 }
      if (d.length) m.pk = d; this.post(m);
    }
  }
};

GM.Deck = class {
  constructor(post, sr) { this.post = post; this.sr = sr; this.L = null; this.R = null; this.bsr = sr; this.pos = 0; this.trav = 0; this.rate = 0; this.target = 0; this.slew = .0006; this.loop = true; this.blk = 0 }
  msg(d) {
    if (d.buf) { this.L = d.buf.L; this.R = d.buf.R || d.buf.L; this.bsr = d.buf.sr; this.pos = 0 }
    if (d.set) Object.assign(this, d.set);
    if (d.cue) this.pos = 0;
    if (d.rate != null) this.rate = d.rate;
  }
  process(ins, outs, t0, sr) {
    const oL = outs[0], oR = outs[1] || outs[0];
    if (!this.L) { oL.fill(0); if (oR !== oL) oR.fill(0); return }
    const l = this.L, r = this.R, n = l.length, ratio = this.bsr / sr; let ended = false;
    for (let i = 0; i < oL.length; i++) {
      this.rate += (this.target - this.rate) * this.slew;
      let p = this.pos;
      if (p < 0) p = this.loop ? p + n - 1 : 0;
      if (p >= n - 1) { if (this.loop) p -= n - 1; else { p = n - 1.001; if (this.target !== 0) ended = true; this.target = 0; this.rate = 0 } }
      const i0 = p | 0, f = p - i0, i1 = i0 + 1 < n ? i0 + 1 : 0;
      oL[i] = l[i0] + (l[i1] - l[i0]) * f; if (oR !== oL) oR[i] = r[i0] + (r[i1] - r[i0]) * f;
      const s = this.rate * ratio; this.pos = p + s; this.trav += s;
    }
    if (ended || ++this.blk % 4 === 0) this.post({ st: { trav: this.trav, pos: this.pos, rate: this.rate, ended } });
  }
};

GM.Cap = class {
  constructor(post, sr) { this.post = post; this.sr = sr; this.n = Math.round(sr * 16); this.L = new Float32Array(this.n); this.R = new Float32Array(this.n); this.w = 0; this.got = 0; this.t = 0 }
  msg(d) {
    if (!d.take) return;
    const sr = this.sr, n = this.n; let back = Math.max(0, Math.round((this.t - d.take.end) * sr)), len = Math.min(d.take.len, n - 1, this.got);
    if (back + len > this.got) back = Math.max(0, this.got - len);
    const L = new Float32Array(Math.max(0, len)), R = new Float32Array(Math.max(0, len)); let p = ((this.w - back - len) % n + n) % n;
    for (let i = 0; i < len; i++) { L[i] = this.L[p]; R[i] = this.R[p]; p = (p + 1) % n }
    this.post({ take: { id: d.take.id, L, R } });
  }
  process(ins, outs, t0, sr) {
    const a = ins[0], b = ins[1] || ins[0], o = outs[0];
    if (o) o.fill(0); if (outs[1]) outs[1].fill(0);
    const len = o ? o.length : 128;
    if (a) for (let i = 0; i < a.length; i++) { this.L[this.w] = a[i]; this.R[this.w] = b[i]; this.w = (this.w + 1) % this.n }
    else for (let i = 0; i < len; i++) { this.L[this.w] = 0; this.R[this.w] = 0; this.w = (this.w + 1) % this.n }
    this.got = Math.min(this.n, this.got + len); this.t = t0 + len / sr;
  }
};

if (typeof registerProcessor === 'function') {
  for (const [name, Core] of [['gm-tape', GM.Tape], ['gm-deck', GM.Deck], ['gm-cap', GM.Cap]]) {
    registerProcessor(name, class extends AudioWorkletProcessor {
      constructor() { super(); this.c = new Core(m => this.port.postMessage(m), sampleRate); this.port.onmessage = e => this.c.msg(e.data) }
      process(i, o) { const out = o[0] || []; if (!out.length) return true; this.c.process(i[0] || [], out, currentTime, sampleRate); return true }
    });
  }
} else if (typeof self !== 'undefined') self.GM = GM;
