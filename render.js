// 영상 내보내기 — 줄마다 마지막 테이크를 골라 다듬어 이어 붙인 영상 하나로 만든다.
// 녹화 원본은 건드리지 않는다. 외부 라이브러리 없이 브라우저 안(WebCodecs)에서만 돈다.
'use strict';

// ======================= MP4 읽기 (MediaRecorder 의 조각 MP4 / 일반 MP4) =======================
function parseMP4(buf) {
  const dv = new DataView(buf), u8 = new Uint8Array(buf);
  const typ = o => String.fromCharCode(u8[o + 4], u8[o + 5], u8[o + 6], u8[o + 7]);
  function* boxes(s, e) {
    let o = s;
    while (o + 8 <= e) {
      let size = dv.getUint32(o), hdr = 8;
      if (size === 1) { size = Number(dv.getBigUint64(o + 8)); hdr = 16; } else if (size === 0) size = e - o;
      if (size < hdr) break;
      yield { type: typ(o), start: o, body: o + hdr, end: Math.min(o + size, e) };
      o += size;
    }
  }
  const kids = (b, skip = 0) => [...boxes(b.body + skip, b.end)];
  const find = (list, t) => list.find(b => b.type === t);
  const tracks = {}, trex = {};

  function parseTrak(trak) {
    const tk = kids(trak), tkhd = find(tk, 'tkhd'), mdia = find(tk, 'mdia');
    const id = dv.getUint32(tkhd.body + (u8[tkhd.body] ? 20 : 12));
    const md = kids(mdia), mdhd = find(md, 'mdhd'), hdlr = find(md, 'hdlr');
    const ts = dv.getUint32(mdhd.body + (u8[mdhd.body] ? 20 : 12));
    const kind = typ(hdlr.body + 4);
    const stbl = find(kids(find(md, 'minf')), 'stbl'), st = kids(stbl);
    const stsd = find(st, 'stsd'), entry = [...boxes(stsd.body + 8, stsd.end)][0];
    const t = { id, kind, ts, codec: entry.type, samples: [], lastDts: 0 };
    if (kind === 'vide') {
      t.width = dv.getUint16(entry.start + 32); t.height = dv.getUint16(entry.start + 34);
      const avcC = [...boxes(entry.start + 86, entry.end)].find(b => b.type === 'avcC');
      if (avcC) {
        t.description = u8.slice(avcC.body, avcC.end);
        t.codecStr = 'avc1.' + [1, 2, 3].map(i => t.description[i].toString(16).padStart(2, '0')).join('');
      }
    }
    // 일반 MP4 (조각이 아닐 때)
    const stsz = find(st, 'stsz');
    if (stsz && dv.getUint32(stsz.body + 8) > 0) {
      const n = dv.getUint32(stsz.body + 8), fixed = dv.getUint32(stsz.body + 4);
      const sizes = Array.from({ length: n }, (_, i) => fixed || dv.getUint32(stsz.body + 12 + i * 4));
      const stts = find(st, 'stts'), durs = [];
      for (let i = 0, c = dv.getUint32(stts.body + 4); i < c; i++) { const k = dv.getUint32(stts.body + 8 + i * 8), d = dv.getUint32(stts.body + 12 + i * 8); for (let j = 0; j < k; j++) durs.push(d); }
      const ctts = find(st, 'ctts'), ctos = [];
      if (ctts) for (let i = 0, c = dv.getUint32(ctts.body + 4); i < c; i++) { const k = dv.getUint32(ctts.body + 8 + i * 8), o = dv.getInt32(ctts.body + 12 + i * 8); for (let j = 0; j < k; j++) ctos.push(o); }
      const stss = find(st, 'stss'), keys = stss ? new Set(Array.from({ length: dv.getUint32(stss.body + 4) }, (_, i) => dv.getUint32(stss.body + 8 + i * 4))) : null;
      const co = find(st, 'stco') || find(st, 'co64'), big = co.type === 'co64', cn = dv.getUint32(co.body + 4);
      const chunkOff = Array.from({ length: cn }, (_, i) => big ? Number(dv.getBigUint64(co.body + 8 + i * 8)) : dv.getUint32(co.body + 8 + i * 4));
      const stsc = find(st, 'stsc'), sc = Array.from({ length: dv.getUint32(stsc.body + 4) }, (_, i) => [dv.getUint32(stsc.body + 8 + i * 12), dv.getUint32(stsc.body + 12 + i * 12)]);
      let si = 0, dts = 0;
      for (let c = 1; c <= cn && si < n; c++) {
        let per = sc[0][1]; for (const [first, k] of sc) if (first <= c) per = k;
        let off = chunkOff[c - 1];
        for (let j = 0; j < per && si < n; j++, si++) {
          t.samples.push({ offset: off, size: sizes[si], dts, cts: dts + (ctos[si] || 0), dur: durs[si] || 0, key: keys ? keys.has(si + 1) : true });
          off += sizes[si]; dts += durs[si] || 0;
        }
      }
      t.lastDts = dts;
    }
    tracks[id] = t;
  }
  function parseMoof(moof) {
    for (const traf of kids(moof).filter(b => b.type === 'traf')) {
      const tb = kids(traf), tfhd = find(tb, 'tfhd');
      const fl = dv.getUint32(tfhd.body) & 0xffffff, id = dv.getUint32(tfhd.body + 4), t = tracks[id]; if (!t) continue;
      const tx = trex[id] || { dur: 0, size: 0, flags: 0 };
      let p = tfhd.body + 8, base = moof.start, dDur = tx.dur, dSize = tx.size, dFlags = tx.flags;
      if (fl & 1) { base = Number(dv.getBigUint64(p)); p += 8; }
      if (fl & 2) p += 4;
      if (fl & 8) { dDur = dv.getUint32(p); p += 4; }
      if (fl & 0x10) { dSize = dv.getUint32(p); p += 4; }
      if (fl & 0x20) { dFlags = dv.getUint32(p); p += 4; }
      const tfdt = find(tb, 'tfdt');
      let dts = tfdt ? (u8[tfdt.body] ? Number(dv.getBigUint64(tfdt.body + 4)) : dv.getUint32(tfdt.body + 4)) : t.lastDts;
      let off = base;
      for (const trun of tb.filter(b => b.type === 'trun')) {
        const ver = u8[trun.body], f = dv.getUint32(trun.body) & 0xffffff, n = dv.getUint32(trun.body + 4);
        let q = trun.body + 8, firstFlags = null;
        if (f & 1) { off = base + dv.getInt32(q); q += 4; }
        if (f & 4) { firstFlags = dv.getUint32(q); q += 4; }
        for (let i = 0; i < n; i++) {
          let dur = dDur, size = dSize, sf = (i === 0 && firstFlags !== null) ? firstFlags : dFlags, cto = 0;
          if (f & 0x100) { dur = dv.getUint32(q); q += 4; }
          if (f & 0x200) { size = dv.getUint32(q); q += 4; }
          if (f & 0x400) { sf = dv.getUint32(q); q += 4; }
          if (f & 0x800) { cto = ver ? dv.getInt32(q) : dv.getUint32(q); q += 4; }
          t.samples.push({ offset: off, size, dts, cts: dts + cto, dur, key: !(sf & 0x10000) });
          off += size; dts += dur;
        }
      }
      t.lastDts = dts;
    }
  }
  for (const top of boxes(0, buf.byteLength)) {
    if (top.type === 'moov') {
      for (const b of kids(top)) {
        if (b.type === 'mvex') for (const x of kids(b)) if (x.type === 'trex') trex[dv.getUint32(x.body + 4)] = { dur: dv.getUint32(x.body + 12), size: dv.getUint32(x.body + 16), flags: dv.getUint32(x.body + 20) };
      }
      for (const b of kids(top)) if (b.type === 'trak') parseTrak(b);
    } else if (top.type === 'moof') parseMoof(top);
  }
  const list = Object.values(tracks);
  const v = list.find(t => t.kind === 'vide'), a = list.find(t => t.kind === 'soun');
  if (v) {
    v.samples = v.samples.filter(s => s.size > 0 && s.offset + s.size <= buf.byteLength);
    v.t0 = v.samples.length ? Math.min(...v.samples.map(s => s.cts)) : 0;
    const last = v.samples[v.samples.length - 1];
    v.duration = last ? (Math.max(...v.samples.map(s => s.cts + (s.dur || 0))) - v.t0) / v.ts : 0;
  }
  if (a && a.samples.length) a.t0 = a.samples[0].dts;
  return { v, a };
}

// ======================= 소리 분석 =======================
const RD = { win: 0.01 };
function frameDb(x, sr) {
  const w = Math.round(sr * RD.win), n = Math.floor(x.length / w), out = new Float32Array(n);
  for (let i = 0; i < n; i++) { let s = 0; for (let j = i * w, e = j + w; j < e; j++) s += x[j] * x[j]; out[i] = 10 * Math.log10(s / w + 1e-12); }
  return out;
}
function percentile(arr, p) { const a = Array.from(arr).sort((x, y) => x - y); return a.length ? a[Math.min(a.length - 1, Math.floor(a.length * p))] : -120; }
// 한 줄 녹화의 말소리 구간을 찾는다. press = Space 누른 시각(초, 녹화 시작 기준)
function analyzeLine(x, sr, press, opt) {
  const db = frameDb(x, sr), W = RD.win, n = db.length;
  const floor = percentile(db, 0.1), peak = percentile(db, 0.995);
  const thr = Math.max(floor + 12, peak - 42);
  // 켜진 프레임 → 구간
  let runs = [];
  for (let i = 0; i < n;) { if (db[i] > thr) { let j = i; while (j < n && db[j] > thr) j++; runs.push([i * W, j * W]); i = j; } else i++; }
  // 짧은 틈 메우기
  const merged = [];
  for (const r of runs) { const L = merged[merged.length - 1]; if (L && r[0] - L[1] <= 0.12) L[1] = r[1]; else merged.push([...r]); }
  const headMin = 0.3, tailMax = Math.max(headMin + 0.2, (press || x.length / sr) - 0.04);
  const inside = merged.filter(r => r[1] > headMin && r[0] < tailMax).map(r => [Math.max(r[0], headMin), Math.min(r[1], tailMax)]);
  // 말소리 = 0.15초 이상. 짧은 것은 말소리 곁(0.25초 안)이면 말소리로, 아니면 잡음(키 소리·입소리)
  const speech = inside.filter(r => r[1] - r[0] >= 0.15);
  if (!speech.length) return null;
  const near = r => speech.some(s => r[0] < s[1] + 0.25 && r[1] > s[0] - 0.25);
  const clicks = inside.filter(r => r[1] - r[0] < 0.15 && !near(r));
  const sp = inside.filter(r => r[1] - r[0] >= 0.15 || near(r)).sort((a, b) => a[0] - b[0]);
  const s0 = sp[0][0], s1 = sp[sp.length - 1][1];
  // 줄 안의 긴 멈춤 → 줄임
  const pieces = []; let a = s0;
  if (opt.trimPause) {
    for (let i = 1; i < sp.length; i++) {
      const g0 = sp[i - 1][1], g1 = sp[i][0];
      if (g1 - g0 > opt.pauseMax) { const keep = opt.pauseKeep / 2; pieces.push([a, g0 + keep]); a = g1 - keep; }
    }
  }
  pieces.push([a, s1]);
  return { s0, s1, pieces, clicks: opt.declick ? clicks : [], headMin, tailMax, floor, peak };
}

// K 가중 소리 크기(LUFS) — ITU-R BS.1770 (48kHz 계수)
function lufs(x) {
  const bq = (x, b, a) => { const y = new Float32Array(x.length); let x1 = 0, x2 = 0, y1 = 0, y2 = 0; for (let i = 0; i < x.length; i++) { const v = b[0] * x[i] + b[1] * x1 + b[2] * x2 - a[1] * y1 - a[2] * y2; x2 = x1; x1 = x[i]; y2 = y1; y1 = v; y[i] = v; } return y; };
  const y = bq(bq(x, [1.53512485958697, -2.69169618940638, 1.19839281085285], [1, -1.69065929318241, 0.73248077421585]), [1, -2, 1], [1, -1.99004745483398, 0.99007225036621]);
  const blk = 19200, hop = 4800, ms = [];
  for (let s = 0; s + blk <= y.length; s += hop) { let e = 0; for (let i = s; i < s + blk; i++) e += y[i] * y[i]; ms.push(e / blk); }
  const L = m => -0.691 + 10 * Math.log10(m + 1e-12);
  let g = ms.filter(m => L(m) > -70); if (!g.length) return -70;
  const rel = L(g.reduce((a, b) => a + b, 0) / g.length) - 10;
  g = g.filter(m => L(m) > rel); return g.length ? L(g.reduce((a, b) => a + b, 0) / g.length) : -70;
}
// 앞을 내다보는 제한기 — 봉우리가 ceil 을 넘지 않게
function limit(x, sr, ceil) {
  const la = Math.round(sr * 0.005), rel = 1 / (sr * 0.08), n = x.length, req = new Float32Array(n);
  for (let i = 0; i < n; i++) { const a = Math.abs(x[i]); req[i] = a > ceil ? ceil / a : 1; }
  // 앞으로 la 만큼의 최솟값 (단조 큐)
  const g = new Float32Array(n), dq = new Int32Array(n + la + 1); let h = 0, t = 0;
  for (let i = 0; i < n + la; i++) {
    if (i < n) { while (t > h && req[dq[t - 1]] >= req[i]) t--; dq[t++] = i; }
    const j = i - la; if (j < 0) continue;
    while (dq[h] < j) h++;
    g[j] = req[dq[h]];
  }
  let cur = 1;
  for (let i = 0; i < n; i++) { cur = Math.min(g[i], cur + rel); x[i] *= cur; }
}

// ======================= 영상 읽기 (한 클립) =======================
class ClipVideo {
  constructor(buf, v) {
    this.buf = buf; this.v = v; this.i = 0; this.q = []; this.cur = null; this.done = false; this.err = null; this.wake = null;
    this.dec = new VideoDecoder({ output: f => { this.q.push(f); this.wake && this.wake(); }, error: e => { this.err = e; this.wake && this.wake(); } });
    this.dec.configure({ codec: v.codecStr, description: v.description, codedWidth: v.width, codedHeight: v.height });
  }
  feed(k) {
    const S = this.v.samples;
    while (k-- > 0 && this.i < S.length) {
      const s = S[this.i++];
      this.dec.decode(new EncodedVideoChunk({ type: s.key ? 'key' : 'delta', timestamp: Math.round((s.cts - this.v.t0) * 1e6 / this.v.ts), duration: Math.round(s.dur * 1e6 / this.v.ts), data: new Uint8Array(this.buf, s.offset, s.size) }));
    }
    if (this.i >= S.length && !this.flushing) { this.flushing = true; this.dec.flush().then(() => { this.done = true; this.wake && this.wake(); }, e => { this.err = e; this.wake && this.wake(); }); }
  }
  sleep(ms) { return new Promise(r => { this.wake = r; setTimeout(r, ms); }); }
  // t초에 보이는 화면 (t 는 늘어나기만 함). 돌려준 화면은 다음 호출 전까지만 씀
  async frameAt(t) {
    const tus = t * 1e6;
    for (;;) {
      if (this.err) throw this.err;
      while (this.q.length && this.q[0].timestamp <= tus) { if (this.cur) this.cur.close(); this.cur = this.q.shift(); }
      if (this.q.length || this.done) return this.cur || this.q[0] || null;
      if (this.i < this.v.samples.length && this.dec.decodeQueueSize < 6) this.feed(3);
      await this.sleep(this.i < this.v.samples.length && this.dec.decodeQueueSize < 6 ? 0 : 15);
    }
  }
  close() { try { this.cur && this.cur.close(); this.q.forEach(f => f.close()); if (this.dec.state !== 'closed') this.dec.close(); } catch (e) {} }
}

// ======================= MP4 쓰기 =======================
const MX = {
  u8: a => new Uint8Array(a),
  u16: n => new Uint8Array([n >> 8 & 255, n & 255]),
  u32: n => new Uint8Array([n >>> 24 & 255, n >> 16 & 255, n >> 8 & 255, n & 255]),
  u64: n => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(n)); return b; },
  str: s => new Uint8Array([...s].map(c => c.charCodeAt(0))),
  cat(parts) { const n = parts.reduce((a, p) => a + p.length, 0), o = new Uint8Array(n); let k = 0; for (const p of parts) { o.set(p, k); k += p.length; } return o; },
  box(type, ...parts) { const body = MX.cat(parts); return MX.cat([MX.u32(body.length + 8), MX.str(type), body]); },
  full(type, ver, flags, ...parts) { return MX.box(type, MX.u8([ver, flags >> 16 & 255, flags >> 8 & 255, flags & 255]), ...parts); },
  matrix() { return MX.cat([0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000].map(MX.u32)); },
  desc(tag, body) { return MX.cat([MX.u8([tag, 0x80, 0x80, 0x80, body.length]), body]); },
};
class Mp4Writer {
  constructor(w) { this.w = w; this.pos = 0; this.chain = Promise.resolve(); this.tr = { v: { s: [] }, a: { s: [] } }; }
  put(data) { const at = this.pos; this.pos += data.length; this.chain = this.chain.then(() => this.w.write(data)); return at; }
  begin() {
    this.put(MX.box('ftyp', MX.str('isom'), MX.u32(0x200), MX.str('isomiso2avc1mp41')));
    this.mdatAt = this.pos; this.put(MX.cat([MX.u32(1), MX.str('mdat'), MX.u64(0)]));
  }
  sample(k, data, info) { const off = this.put(data); this.tr[k].s.push(Object.assign({ off, size: data.length }, info)); }
  stbl(t, entry, kind) {
    const s = t.s, parts = [MX.full('stsd', 0, 0, MX.u32(1), entry)];
    const stts = []; for (const x of s) { const L = stts[stts.length - 1]; if (L && L[1] === x.dur) L[0]++; else stts.push([1, x.dur]); }
    parts.push(MX.full('stts', 0, 0, MX.u32(stts.length), ...stts.flatMap(([c, d]) => [MX.u32(c), MX.u32(d)])));
    if (kind === 'v') {
      const ks = s.map((x, i) => x.key ? i + 1 : 0).filter(Boolean);
      if (ks.length < s.length) parts.push(MX.full('stss', 0, 0, MX.u32(ks.length), ...ks.map(MX.u32)));
      if (s.some(x => x.cto)) parts.push(MX.full('ctts', 1, 0, MX.u32(s.length), ...s.flatMap(x => [MX.u32(1), MX.u32(x.cto | 0)])));
    }
    parts.push(MX.full('stsc', 0, 0, MX.u32(1), MX.u32(1), MX.u32(1), MX.u32(1)));
    parts.push(MX.full('stsz', 0, 0, MX.u32(0), MX.u32(s.length), ...s.map(x => MX.u32(x.size))));
    const big = s.some(x => x.off > 0xffffffff);
    parts.push(big ? MX.full('co64', 0, 0, MX.u32(s.length), ...s.map(x => MX.u64(x.off))) : MX.full('stco', 0, 0, MX.u32(s.length), ...s.map(x => MX.u32(x.off))));
    return MX.box('stbl', ...parts);
  }
  trak(id, kind, ts, entry, W, H) {
    const t = this.tr[kind], dur = t.s.reduce((a, x) => a + x.dur, 0), ms = Math.round(dur / ts * 1000);
    const tkhd = MX.full('tkhd', 0, 3, MX.u32(0), MX.u32(0), MX.u32(id), MX.u32(0), MX.u32(ms), MX.u32(0), MX.u32(0), MX.u16(0), MX.u16(0), MX.u16(kind === 'a' ? 0x0100 : 0), MX.u16(0), MX.matrix(), MX.u32((W || 0) * 65536), MX.u32((H || 0) * 65536));
    const mdhd = MX.full('mdhd', 0, 0, MX.u32(0), MX.u32(0), MX.u32(ts), MX.u32(dur), MX.u16(0x55c4), MX.u16(0));
    const hdlr = MX.full('hdlr', 0, 0, MX.u32(0), MX.str(kind === 'v' ? 'vide' : 'soun'), MX.u32(0), MX.u32(0), MX.u32(0), MX.str(kind === 'v' ? 'Video\0' : 'Sound\0'));
    const xmhd = kind === 'v' ? MX.full('vmhd', 0, 1, MX.u16(0), MX.u16(0), MX.u16(0), MX.u16(0)) : MX.full('smhd', 0, 0, MX.u16(0), MX.u16(0));
    const dinf = MX.box('dinf', MX.full('dref', 0, 0, MX.u32(1), MX.full('url ', 0, 1)));
    return { box: MX.box('trak', tkhd, MX.box('mdia', mdhd, hdlr, MX.box('minf', xmhd, dinf, this.stbl(t, entry, kind)))), ms };
  }
  async finish(v, a) {
    await this.chain;
    const mdatSize = this.pos - this.mdatAt;
    const avc1 = MX.box('avc1', MX.u8(new Array(6).fill(0)), MX.u16(1), MX.u16(0), MX.u16(0), MX.u8(new Array(12).fill(0)), MX.u16(v.W), MX.u16(v.H), MX.u32(0x00480000), MX.u32(0x00480000), MX.u32(0), MX.u16(1), MX.u8(new Array(32).fill(0)), MX.u16(0x18), MX.u16(0xffff), MX.box('avcC', v.desc));
    let aent;
    if (a.codec === 'opus') {
      aent = MX.box('Opus', MX.u8(new Array(6).fill(0)), MX.u16(1), MX.u32(0), MX.u32(0), MX.u16(a.ch), MX.u16(16), MX.u16(0), MX.u16(0), MX.u32(a.sr * 65536),
        MX.box('dOps', MX.u8([0, a.ch]), MX.u16(312), MX.u32(a.sr), MX.u16(0), MX.u8([0])));
    } else {
      const asc = a.desc;
      const dcd = MX.desc(4, MX.cat([MX.u8([0x40, 0x15, 0, 0, 0]), MX.u32(a.bitrate), MX.u32(a.bitrate), MX.desc(5, asc)]));
      const esd = MX.desc(3, MX.cat([MX.u16(1), MX.u8([0]), dcd, MX.desc(6, MX.u8([2]))]));
      aent = MX.box('mp4a', MX.u8(new Array(6).fill(0)), MX.u16(1), MX.u32(0), MX.u32(0), MX.u16(a.ch), MX.u16(16), MX.u16(0), MX.u16(0), MX.u32(a.sr * 65536), MX.full('esds', 0, 0, esd));
    }
    const tv = this.trak(1, 'v', v.ts, avc1, v.W, v.H), ta = this.tr.a.s.length ? this.trak(2, 'a', a.sr, aent) : null;
    const ms = Math.max(tv.ms, ta ? ta.ms : 0);
    const mvhd = MX.full('mvhd', 0, 0, MX.u32(0), MX.u32(0), MX.u32(1000), MX.u32(ms), MX.u32(0x00010000), MX.u16(0x0100), MX.u8(new Array(10).fill(0)), MX.matrix(), MX.u8(new Array(24).fill(0)), MX.u32(3));
    this.put(MX.box('moov', mvhd, tv.box, ...(ta ? [ta.box] : [])));
    await this.chain;
    await this.w.write({ type: 'write', position: this.mdatAt + 8, data: MX.u64(mdatSize) });
    await this.w.close();
  }
}

// ======================= 만들기 =======================
const MK = { busy: false, cancel: false, out: null, last: null };
// ---- 저장할 곳: 기본은 작업 폴더의 완성/, 다른 폴더를 고르면 기억해 두고 거기에 씀 ----
function mkShowDest() { $('mkDestName').textContent = MK.out ? '📁 ' + MK.out.name + ' (내가 고른 폴더)' : '📁 ' + ((FS.root && FS.root.name) || '작업 폴더') + ' › 완성 (기본)'; $('mkDestReset').style.display = MK.out ? '' : 'none'; }
async function mkPickDest() {
  if (MK.busy) return;
  if (!window.showDirectoryPicker) return toast('이 브라우저는 폴더를 고를 수 없어요', true);
  try {
    const h = WIN ? await WIN.pick('out') : await window.showDirectoryPicker({ id: 'hanjul-out', mode: 'readwrite', startIn: 'videos' });
    MK.out = h; if (!WIN) idb.set('outDir', h); mkShowDest(); toast('다음부터 「' + h.name + '」 폴더에 저장해요');
  } catch (e) { if (e.name !== 'AbortError') toast('폴더를 고를 수 없어요 (' + e.name + '): ' + e.message, true); }
}
function mkForget() { MK.out = null; if (WIN) WIN.forget('out'); else idb.set('outDir', null); }
function mkOpenDir() { if (MK.last) WIN.open(MK.last.out || FS.root, MK.last.out ? '' : '완성', MK.last.name).catch(e => toast(e.message, true)); }
function mkResetDest() { if (MK.busy) return; mkForget(); mkShowDest(); toast('작업 폴더의 완성 폴더에 저장해요'); }
function mkVidClear() { const v = $('mkVid'); if (!v) return; v.pause(); if (v.src.startsWith('blob:')) URL.revokeObjectURL(v.src); v.removeAttribute('src'); v.load(); v.classList.remove('on'); $('mkView').textContent = '▶ 바로 보기'; }
async function mkViewLast() {
  if (!MK.last) return;
  const v = $('mkVid');
  if (v.classList.contains('on')) { v.pause(); v.classList.remove('on'); $('mkView').textContent = '▶ 바로 보기'; return; }
  try { const f = await (await MK.last.dir.getFileHandle(MK.last.name)).getFile(); mkVidClear(); v.src = URL.createObjectURL(f); v.classList.add('on'); $('mkView').textContent = '■ 닫기'; v.play().catch(() => {}); }
  catch (e) { toast('영상을 열 수 없어요: ' + e.message, true); }
}
// 고른 폴더를 쓸 수 있는지(허락·폴더가 아직 있는지) 확인. 안 되면 null → 완성/에 씀
async function mkCheckDest() {
  const h = MK.out; if (!h || OPFS) return null;
  try {
    let p = await h.queryPermission({ mode: 'readwrite' });
    if (p !== 'granted') p = await h.requestPermission({ mode: 'readwrite' });
    if (p !== 'granted') throw new Error('폴더 쓰기를 허락하지 않았어요');
    for await (const k of h.keys()) break;   // 폴더가 지워졌으면 여기서 오류
    return h;
  } catch (e) { toast('고른 폴더 「' + h.name + '」에 저장할 수 없어서 작업 폴더의 완성/에 저장해요 (' + e.message + ')', true); return null; }
}
const MK_DEF = { gap: 0.4, secGap: 0.9, trimPause: true, pauseMax: 1.2, pauseKeep: 0.7, declick: true, join: 'fade', fade: 0.2, loud: true, target: -14, srt: true };
function mkOpts() { try { return Object.assign({}, MK_DEF, JSON.parse(LS('make') || '{}')); } catch (e) { return Object.assign({}, MK_DEF); } }
function mkLog(msg) { const l = $('mkLog'); l.textContent += msg + '\n'; l.scrollTop = l.scrollHeight; }
function mkProg(p, msg) { $('mkBar').style.width = (p * 100).toFixed(1) + '%'; if (msg) $('mkStat').textContent = msg; }
const fmtT = s => { const ms = Math.round(s * 1000), h = Math.floor(ms / 3600000), m = Math.floor(ms / 60000) % 60, ss = Math.floor(ms / 1000) % 60; return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(ss).padStart(2, '0')},${String(ms % 1000).padStart(3, '0')}`; };
function wrapSub(t) {
  if (t.length <= 22) return t;
  const mid = t.length / 2; let best = -1, bd = 1e9;
  for (let i = 0; i < t.length; i++) if (t[i] === ' ') { const d = Math.abs(i - mid) - (/[,.?!]/.test(t[i - 1]) ? 4 : 0); if (d < bd) { bd = d; best = i; } }
  return best > 0 ? t.slice(0, best) + '\n' + t.slice(best + 1) : t;
}

async function pickCodecs(W, H) {
  const vlist = ['avc1.640028', 'avc1.4d0028', 'avc1.42e028', 'avc1.640032'];
  let vcfg = null;
  for (const codec of vlist) {
    for (const hw of ['prefer-hardware', 'no-preference']) {
      const c = { codec, width: W, height: H, bitrate: Math.min(H >= 1080 ? 8_000_000 : 5_000_000, typeof vbr === 'function' ? vbr() : 1e9), framerate: 30, avc: { format: 'avc' }, hardwareAcceleration: hw };
      try { if ((await VideoEncoder.isConfigSupported(c)).supported) { vcfg = c; break; } } catch (e) {}
    }
    if (vcfg) break;
  }
  let acfg = null;
  for (const c of [{ codec: 'mp4a.40.2', sampleRate: 48000, numberOfChannels: 1, bitrate: 160000 }, { codec: 'opus', sampleRate: 48000, numberOfChannels: 1, bitrate: 128000 }]) {
    try { if ((await AudioEncoder.isConfigSupported(c)).supported) { acfg = c; break; } } catch (e) {}
  }
  return { vcfg, acfg };
}

async function makeVideo() {
  if (MK.busy) return;
  const o = Object.assign(mkOpts(), {
    gap: +$('mkGap').value, secGap: +$('mkSecGap').value, trimPause: $('mkTrim').checked, pauseMax: +$('mkPauseMax').value,
    declick: $('mkClick').checked, join: $('mkJoin').value, loud: $('mkLoud').checked, srt: $('mkSrt').checked,
  });
  LSset('make', JSON.stringify(o));
  const from = Math.max(1, +$('mkFrom').value || 1), to = Math.min(S.lines.length, +$('mkTo').value || S.lines.length);
  const lines = exportPlan(S.lines.slice(from - 1, to));   // 다른 묶는 방식으로 녹화한 문장도 순서대로 이어 씀
  if (!lines.length) return toast('만들 줄이 없어요', true);
  const warned = lines.filter(L => L.take && S.warn[L.id + '_t' + L.take]).map(L => L.id);
  if (warned.length && !confirm(`⚠ 말하는 중에 넘어간 것 같은 줄이 ${warned.length}개 있어요: ${warned.slice(0, 8).join(', ')}${warned.length > 8 ? ' …' : ''}\n목록의 ⚠ 를 눌러 들어 볼 수 있어요. 그대로 만들까요?`)) return;
  if (!window.VideoEncoder || !window.AudioEncoder || !window.VideoDecoder) return toast('이 브라우저는 영상 내보내기를 못 해요. 크롬이나 엣지 최신판으로 열어 주세요', true);
  const outH = await mkCheckDest();   // 버튼 누른 직후에 물어야 크롬이 허락 창을 띄워 줌
  mkVidClear(); $('mkDone').classList.remove('on'); MK.last = null;
  MK.busy = true; MK.cancel = false; $('mkGo').disabled = true; $('mkStop').disabled = false; $('mkLog').textContent = ''; mkProg(0, '준비 중');
  const ep = S.ep, dir = '녹화/' + ep + '/';
  const clips = [];
  let w = null;
  try {
    // ---- 기록 읽기: 줄마다 마지막 테이크와 Space 누른 시각 ----
    const press = {};
    for (const ln of ((await FS.text(dir + '녹화기록.jsonl')) || '').split('\n')) { try { const r = JSON.parse(ln); press[r.id + '_' + r.take] = r.sec; } catch (e) {} }
    const takes = await takesOf(ep), files = new Set(await FS.list('녹화/' + ep).catch(() => []));
    const miss = [];
    // ---- 1단계: 소리 분석 ----
    const actxOff = new OfflineAudioContext(1, 1, 48000), SR = 48000;
    let lastSec = null;
    for (let i = 0; i < lines.length; i++) {
      if (MK.cancel) throw new Error('취소');
      const L = lines[i], tk = L.take !== undefined ? L.take : takes[L.id];
      const name = tk && [`${L.id}_t${tk}.mp4`, `${L.id}_t${tk}.webm`].find(n => files.has(n));
      mkProg(i / lines.length * 0.25, `소리 살피는 중 ${i + 1}/${lines.length}`);
      if (!name) { miss.push(L.id); continue; }
      if (name.endsWith('.webm')) { mkLog(`${L.id}: webm 파일은 아직 못 이어요 — 건너뜀`); miss.push(L.id); continue; }
      const buf = await (await FS.file(dir + name)).arrayBuffer();
      const mp = parseMP4(buf);
      if (!mp.v || !mp.v.samples.length || !mp.v.description) { mkLog(`${L.id}: 영상을 못 읽었어요 — 건너뜀`); miss.push(L.id); continue; }
      let mono;
      try { const ab = await actxOff.decodeAudioData(buf.slice(0)); mono = ab.getChannelData(0).slice(); }
      catch (e) { mkLog(`${L.id}: 소리를 못 읽었어요 — 건너뜀`); miss.push(L.id); continue; }
      const aOff = mp.a && mp.a.samples.length ? (mp.a.t0 / mp.a.ts - mp.v.t0 / mp.v.ts) : 0;   // 소리 0 이 영상의 몇 초인가
      const pr = press[L.id + '_' + tk];
      const an = analyzeLine(mono, SR, pr != null ? pr - aOff : null, o);
      if (!an) { mkLog(`${L.id}: 말소리를 못 찾았어요 — 건너뜀`); miss.push(L.id); continue; }
      // 앞뒤 여유 (줄 사이 쉼을 앞뒤로 나눔)
      const newSec = lastSec !== null && L.sec !== lastSec; lastSec = L.sec;
      const G = (newSec ? o.secGap : o.gap);
      const pre = Math.min(an.s0 - an.headMin, Math.max(0.06, G * 0.45));
      const post = Math.min(an.tailMax - an.s1, Math.max(0.12, G - pre));
      const pieces = an.pieces.map(p => [...p]);
      pieces[0][0] = Math.max(an.headMin, an.s0 - pre);
      pieces[pieces.length - 1][1] = Math.min(an.tailMax, an.s1 + Math.max(0.12, post));
      // 잡음 지우기 (소리 기준 시각)
      for (const [c0, c1] of an.clicks) {
        const a0 = Math.max(0, Math.floor((c0 - 0.01) * SR)), a1 = Math.min(mono.length, Math.ceil((c1 + 0.02) * SR)), f = Math.round(0.004 * SR);
        for (let j = a0; j < a1; j++) { const e = Math.min(1, (j - a0) / f, (a1 - j) / f); mono[j] *= 1 - 0.97 * e; }
      }
      const name2 = name;
      clips.push({ L, take: tk, name: name2, aOff, pieces, an, mono, v: { W: mp.v.width, H: mp.v.height, dur: mp.v.duration } });
      if (an.clicks.length) mkLog(`${L.id}: 잡음 ${an.clicks.length}곳 지움`);
      if (an.pieces.length > 1) mkLog(`${L.id}: 긴 멈춤 ${an.pieces.length - 1}곳 줄임`);
    }
    if (miss.length) mkLog(`녹화가 없거나 못 쓴 줄 ${miss.length}개: ${miss.slice(0, 30).join(', ')}${miss.length > 30 ? ' …' : ''}`);
    if (!clips.length) throw new Error('이을 녹화가 없어요');

    // ---- 2단계: 이을 조각 목록과 소리 ----
    const segs = []; let outT = 0;
    for (const c of clips) {
      c.pieces.forEach((p, k) => {
        const a = p[0] + c.aOff, b = p[1] + c.aOff;   // 영상 시각
        const len = Math.round((b - a) * 30) / 30;
        segs.push({ c, a, b: a + len, out: outT, len, first: k === 0, last: k === c.pieces.length - 1, pa: p[0] });
        outT += len;
      });
    }
    const total = outT, NS = Math.round(total * SR), audio = new Float32Array(NS);
    for (const s of segs) {
      const o0 = Math.round(s.out * SR), a0 = Math.round(s.pa * SR), n = Math.round(s.len * SR), f = Math.round(0.006 * SR);
      for (let j = 0; j < n && o0 + j < NS; j++) { const src = s.c.mono[a0 + j] || 0; const e = Math.min(1, j / f, (n - 1 - j) / f); audio[o0 + j] = src * e; }
    }
    clips.forEach(c => c.mono = null);
    if (o.loud) {
      const L0 = lufs(audio); let Lc = L0;
      for (let pass = 0; pass < 3 && Math.abs(o.target - Lc) > 0.3; pass++) {   // 제한기가 깎은 만큼 다시 올림
        const gain = Math.pow(10, (o.target - Lc) / 20);
        for (let i = 0; i < NS; i++) audio[i] *= gain;
        limit(audio, SR, Math.pow(10, -1.5 / 20)); Lc = lufs(audio);
      }
      mkLog(`소리 크기: ${L0.toFixed(1)} → ${Lc.toFixed(1)} LUFS (목표 ${o.target})`);
    }
    mkLog(`이은 길이 ${Math.floor(total / 60)}분 ${(total % 60).toFixed(1)}초, ${clips.length}줄`);

    // ---- 3단계: 인코딩 ----
    const W = clips[0].v.W, H = clips[0].v.H;
    const { vcfg, acfg } = await pickCodecs(W, H);
    if (!vcfg) throw new Error('이 컴퓨터에서 H.264 영상 인코딩을 쓸 수 없어요');
    if (!acfg) throw new Error('이 컴퓨터에서 소리 인코딩을 쓸 수 없어요');
    const outName = safe(ep) + '.mp4';
    const outDir = outH || await FS.dir(['완성']), outLabel = outH ? outH.name + '/' : '완성/';
    w = outH ? await (await outH.getFileHandle(outName, { create: true })).createWritable({ keepExistingData: false })
             : await FS.writable(['완성'], outName);   // 아이폰은 메모리에 모았다가 닫을 때 씀
    const mux = new Mp4Writer(w); mux.begin();
    const VTS = 90000, FD = 3000;
    // 소리
    let aDesc = null, aErr = null;
    const aenc = new AudioEncoder({
      output: (ch, meta) => { if (meta && meta.decoderConfig && meta.decoderConfig.description) aDesc = new Uint8Array(meta.decoderConfig.description); const b = new Uint8Array(ch.byteLength); ch.copyTo(b); mux.sample('a', b, { dur: Math.round((ch.duration || 0) * SR / 1e6) || 1024, key: true }); },
      error: e => aErr = e,
    });
    aenc.configure(acfg);
    for (let i = 0; i < NS; i += 4800) {
      const n = Math.min(4800, NS - i);
      const ad = new AudioData({ format: 'f32-planar', sampleRate: SR, numberOfFrames: n, numberOfChannels: 1, timestamp: Math.round(i / SR * 1e6), data: audio.subarray(i, i + n) });
      aenc.encode(ad); ad.close();
      if (aenc.encodeQueueSize > 20) await new Promise(r => setTimeout(r, 1));
    }
    await aenc.flush(); aenc.close(); if (aErr) throw aErr;
    if (acfg.codec !== 'opus' && !aDesc) aDesc = new Uint8Array([0x11, 0x88]);
    // 영상
    let vDesc = null, vErr = null, nOut = 0;
    const venc = new VideoEncoder({
      output: (ch, meta) => { if (meta && meta.decoderConfig && meta.decoderConfig.description) vDesc = new Uint8Array(meta.decoderConfig.description); const b = new Uint8Array(ch.byteLength); ch.copyTo(b); const dts = nOut++ * FD, cts = Math.round(ch.timestamp * 30 / 1e6) * FD; mux.sample('v', b, { dur: FD, key: ch.type === 'key', cto: cts - dts }); },
      error: e => vErr = e,
    });
    venc.configure(vcfg);
    const cv = new OffscreenCanvas(W, H), ctx = cv.getContext('2d'), hold = new OffscreenCanvas(W, H), hctx = hold.getContext('2d');
    const nFrames = Math.round(total * 30); let k = 0, zoomOn = false, haveHold = false;
    let cur = null, curClip = null;
    for (let si = 0; si < segs.length; si++) {
      const s = segs[si];
      if (s.c !== curClip) {
        if (cur) cur.close();
        const buf = await (await FS.file(dir + s.c.name)).arrayBuffer();
        const mp = parseMP4(buf); cur = new ClipVideo(buf, mp.v); curClip = s.c;
      }
      if (si > 0 && o.join === 'zoom') zoomOn = !zoomOn;
      const f0 = Math.round(s.out * 30), f1 = Math.round((s.out + s.len) * 30);
      for (let f = f0; f < f1 && k < nFrames; f++, k++) {
        if (MK.cancel) throw new Error('취소');
        if (vErr) throw vErr;
        const t = s.a + (f - f0) / 30;
        const fr = await cur.frameAt(t);
        ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.globalAlpha = 1;
        if (fr) {
          const z = zoomOn ? 1.06 : 1;
          ctx.setTransform(z, 0, 0, z, (1 - z) * W / 2, (1 - z) * H * 0.42);
          ctx.drawImage(fr, 0, 0, W, H);
          ctx.setTransform(1, 0, 0, 1, 0, 0);
        }
        const p = (f - f0) / 30;
        if (o.join === 'fade' && si > 0 && haveHold && p < o.fade) { ctx.globalAlpha = 1 - p / o.fade; ctx.drawImage(hold, 0, 0); ctx.globalAlpha = 1; }
        if (f === f1 - 1) { hctx.drawImage(cv, 0, 0); haveHold = true; }
        const vf = new VideoFrame(cv, { timestamp: Math.round(k * 1e6 / 30), duration: Math.round(1e6 / 30) });
        venc.encode(vf, { keyFrame: k % 60 === 0 }); vf.close();
        while (venc.encodeQueueSize > 6) await new Promise(r => setTimeout(r, 2));
        if (k % 15 === 0) { mkProg(0.25 + 0.75 * k / nFrames, `영상 만드는 중 ${Math.floor(k / 30 / 60)}:${String(Math.floor(k / 30) % 60).padStart(2, '0')} / ${Math.floor(total / 60)}:${String(Math.floor(total) % 60).padStart(2, '0')}`); await mux.chain; }
      }
    }
    if (cur) cur.close();
    await venc.flush(); venc.close(); if (vErr) throw vErr;
    await mux.finish({ W, H, ts: VTS, desc: vDesc }, { codec: acfg.codec === 'opus' ? 'opus' : 'aac', sr: SR, ch: 1, bitrate: acfg.bitrate, desc: aDesc });
    w = null;
    // ---- 자막·기록 ----
    if (o.srt) {
      let n = 0; const out = [];
      for (const c of clips) {
        const sg = segs.filter(s => s.c === c), f = sg[0], l = sg[sg.length - 1];
        const st = f.out + (c.an.s0 + c.aOff - f.a), en = l.out + (c.an.s1 + c.aOff - l.a);
        const parts = (c.L.cleanParts && c.L.cleanParts.length > 1) ? c.L.cleanParts : [c.L.clean];
        const tot = parts.reduce((a, x) => a + x.length, 0); let acc = 0;
        for (const x of parts) {   // 묶음 안 문장마다 글자 수 비율로 시간 나눔
          const a0 = st + (en - st) * acc / tot; acc += x.length; const a1 = st + (en - st) * acc / tot;
          out.push(`${++n}\n${fmtT(Math.max(0, a0))} --> ${fmtT(a1)}\n${wrapSub(x)}\n`);
        }
      }
      if (outH) { const sw = await (await outH.getFileHandle(safe(ep) + '.srt', { create: true })).createWritable(); await sw.write(out.join('\n')); await sw.close(); }
      else await FS.write('완성/' + safe(ep) + '.srt', out.join('\n'));
    }
    await FS.write('완성/' + safe(ep) + '_편집기록.json', JSON.stringify({ 만든때: new Date().toLocaleString('sv-SE'), 설정: o, 길이초: +total.toFixed(2), 빠진줄: miss,
      줄: clips.map(c => ({ id: c.L.id, 테이크: c.take, 파일: c.name, 쓴구간: c.pieces.map(p => p.map(x => +x.toFixed(2))), 지운잡음: c.an.clicks.map(p => p.map(x => +x.toFixed(2))) })) }, null, 1));
    mkProg(1, `다 됐어요 → ${outLabel}${outName}  (${Math.floor(total / 60)}분 ${Math.round(total % 60)}초)`);
    mkLog('완성: ' + (outH ? '고른 폴더 ' : '작업 폴더의 ') + outLabel + outName + (o.srt ? ' + 자막 .srt' : ''));
    MK.last = { dir: outDir, name: outName, out: outH };
    $('mkDoneTxt').innerHTML = '✅ 저장된 곳: <b>' + (outH ? '📁 ' + outH.name : '📁 ' + (FS.root.name || '작업 폴더') + ' › 완성') + ' › ' + outName.replace(/</g, '&lt;') + '</b>';
    $('mkDone').classList.add('on');
    toast('영상 다 만들었어요: ' + outLabel + outName);
  } catch (e) {
    if (w) { try { await w.abort(); } catch (x) {} }
    mkProg(0, e.message === '취소' ? '취소했어요' : '실패: ' + e.message);
    if (e.message !== '취소') { mkLog('오류: ' + (e.stack || e.message)); console.error(e); }
  } finally {
    MK.busy = false; $('mkGo').disabled = false; $('mkStop').disabled = true;
  }
}

function openMake() {
  if (S.state === 'rec') return;
  if (needRoot()) return;
  if (!S.lines.length) return toast('먼저 대본을 고르세요', true);
  const o = mkOpts();
  $('mkEp').textContent = S.ep + ` (${S.lines.length}줄, 녹화한 줄 ${S.lines.filter(isDone).length})`;
  $('mkFrom').value = 1; $('mkTo').value = S.lines.length; $('mkFrom').max = $('mkTo').max = S.lines.length;
  $('mkGap').value = o.gap; $('mkSecGap').value = o.secGap; $('mkTrim').checked = o.trimPause; $('mkPauseMax').value = o.pauseMax;
  $('mkClick').checked = o.declick; $('mkJoin').value = o.join; $('mkLoud').checked = o.loud; $('mkSrt').checked = o.srt;
  ['mkGap', 'mkSecGap', 'mkPauseMax'].forEach(id => $(id + 'v').textContent = (+$(id).value).toFixed(2) + '초');
  if (!MK.busy) { mkProg(0, ''); $('mkLog').textContent = ''; mkVidClear(); $('mkDone').classList.remove('on'); }
  mkShowDest(); openModal('make');
  if (!OPFS) (WIN ? WIN.saved('out') : idb.get('outDir')).then(h => { if (!MK.busy) { MK.out = h || null; mkShowDest(); } });
}
