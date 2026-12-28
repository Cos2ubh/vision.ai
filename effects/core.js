// Shared pieces of the effects library: music drivers (from song.json / drums.json), the room's
// appearance texture (features.js), and the GLSL prelude every effect can use.
import * as T from 'three'

const clamp01 = x => Math.min(1, Math.max(0, x))
const smooth = x => { x = clamp01(x); return x * x * (3 - 2 * x) }
export {clamp01, smooth}

// 95th percentile, so one loud moment doesn't flatten the rest
function p95(values) {
  const v = values.filter(Number.isFinite).slice().sort((a, b) => a - b)
  return v.length ? Math.max(1e-6, v[Math.floor(v.length * .95)]) : 1
}

// Music at time t, all roughly 0..1, seek-safe (pure functions of t).
export function musicDrivers(song, drums = {}) {
  const R = song.rate ?? 20, N = song.energy.length
  const eScale = p95(song.energy), fScale = p95(song.flux ?? song.energy)
  const nb = song.bands?.[0]?.length ?? 0
  const bScale = Array.from({length: nb}, (_, k) => p95(song.bands.map(b => b[k])))
  const at = (arr, t) => {
    const x = Math.min(Math.max(t * R, 0), N - 1.001), i = Math.floor(x), f = x - i
    return arr[i] + (arr[i + 1] - arr[i]) * f
  }
  const bandsAt = t => {
    const x = Math.min(Math.max(t * R, 0), N - 1.001), i = Math.floor(x), f = x - i
    return song.bands ? song.bands[i].map((a, k) => clamp01((a + (song.bands[i + 1][k] - a) * f) / bScale[k])) : []
  }
  const last = (list, t) => {                  // index of the last entry at or before t (list sorted by time)
    let lo = 0, hi = list.length
    while (lo < hi) { const m = (lo + hi) >> 1; if ((Array.isArray(list[m]) ? list[m][0] : list[m]) <= t) lo = m + 1; else hi = m }
    return lo - 1
  }
  const hitEnv = (list = [], t, k, minS = 0) => {
    let best = 0
    for (let i = last(list, t); i >= 0 && t - list[i][0] < 1; i--) if (list[i][1] >= minS) best = Math.max(best, Math.exp(-(t - list[i][0]) * k) * list[i][1])
    return best
  }
  const kicks = drums.kicks ?? (song.accents ?? []).map(a => [a[0], Math.min(1, a[1] / 2)])
  const beats = song.beats ?? []
  return {
    duration: song.duration,
    sections: song.sections ?? [],
    kicks, snares: drums.snares ?? [], hats: drums.hats ?? [],
    energyAt: t => clamp01(at(song.energy, t) / eScale),
    at(t) {
      const band = bandsAt(t), avg = (a, b) => band.length ? band.slice(a, b).reduce((s, x) => s + x, 0) / (b - a) : 0
      const bi = last(beats, t)
      const period = beats.length > 1 ? beats[Math.min(Math.max(bi, 0) + 1, beats.length - 1)] - beats[Math.max(bi, 0)] || .6 : .6
      const frac = bi >= 0 ? clamp01((t - beats[bi]) / period) : 0
      const ki = last(kicks, t)
      return {
        energy: clamp01(at(song.energy, t) / eScale), flux: clamp01(at(song.flux ?? song.energy, t) / fScale),
        low: avg(0, Math.max(1, Math.round(nb * .2))), mid: avg(Math.round(nb * .25), Math.round(nb * .6)), high: avg(Math.round(nb * .65), nb),
        bands: band,
        beat: bi >= 0 ? Math.exp(-frac * 5) : 0, phase: frac, beatN: Math.max(0, bi) + frac,
        kick: hitEnv(kicks, t, 9), snare: hitEnv(drums.snares, t, 10), hat: hitEnv(drums.hats, t, 20), big: hitEnv(kicks, t, 6, .65),
        kickAge: ki >= 0 ? t - kicks[ki][0] : 99, kickS: ki >= 0 ? kicks[ki][1] : 0,
        vocal: song.vocal ? clamp01(at(song.vocal, t)) : .5,
      }
    },
  }
}

// A quantile of the recent past that forgets slowly: a histogram whose newer entries weigh more (time constant tau s),
// so it follows a song like musicDrivers' whole-song p95 does, without keeping the frames.
function fading(bins, lo, hi, tau) {
  const h = new Float64Array(bins)
  let total = 0, w = 1, last = null
  return {
    add(v, sec) {
      if (last !== null) w *= Math.exp(Math.min(50, Math.max(0, sec - last) / tau))
      last = sec
      if (w > 1e200) { for (let i = 0; i < bins; i++) h[i] /= w; total /= w; w = 1 }
      h[Math.min(bins - 1, Math.max(0, Math.floor((v - lo) / (hi - lo) * bins)))] += w
      total += w
    },
    q(p) {
      let acc = 0
      for (let i = 0; i < bins; i++) if ((acc += h[i]) >= total * p) return lo + (i + 1) / bins * (hi - lo)
      return hi
    },
    count: () => total / w,                    // how many frames it holds, the old ones counting less
    clear() { h.fill(0); total = 0; w = 1; last = null },
  }
}

// Live mode: the same drivers as musicDrivers(), from whatever the laptop is playing, read from tools/listen.py
// (its WebSocket, `listen.py --ws`). Each frame is stamped with the moment its sound left the audio engine
// (hello.t0_epoch_ms + 1000 * t) and read at clock() - delayMs: the speaker plays that much later (Bluetooth ~150-300
// ms), so the light lands with the sound. Values are interpolated between frames, scaled like musicDrivers (energy
// from the loudness over its p95 of the last minute or two, flux and bands over their p95), and the hits get the same
// envelopes. The beat only counts while the listener's tempo confidence is high; below that, `beat` follows the kicks.
// Not seek-safe: at(t) is always "now" (t only places the hits on the show's clock). Without frames (no listener,
// the listener restarting, the end of the music) everything decays to 0, and the socket quietly reconnects.
//   url      the listener's WebSocket
//   delayMs  how long after the engine the sound is heard (0: draw the newest frame)
//   source   for tests: (push) => stop?, pushes the listener's messages (objects or JSON lines) instead of a socket
//   clock    for tests: (t) => ms on the frames' clock; default Date.now(); a replay tied to the show: t => t * 1000
// Extras next to musicDrivers' fields: rms (raw loudness), onset, tempo, conf, kickN (kicks so far), fresh (1 while
// frames arrive), and status() / setDelay(ms) / close().
export function liveDrivers({url = 'ws://127.0.0.1:8441', delayMs = 0, source, clock} = {}) {
  const now = clock ?? (() => Date.now())
  const wall = !clock                                   // frames on this machine's clock: stamps can be sanity-checked
  const NB = 24, TAU = 90
  let delay = Number(delayMs) || 0
  let t0 = null, corr = 0, hold = 0, hello = null       // the listener's clock start, a re-keying, its own --delay-ms
  let queue = [], qi = 0, last = -Infinity, frames = 0  // frames not yet due, oldest first: {ms, f}
  let cur = null                                        // the newest frame that is due
  const hits = {kick: [], snare: [], hat: [], onset: []}   // [seconds on the frames' clock, strength], the last 2 s
  let kickN = 0
  const qRms = fading(160, -4, 0, TAU), qFlux = fading(50, 0, 1, TAU), qBands = Array.from({length: NB}, () => fading(50, 0, 1, TAU))
  const ref = {rms: 1, flux: 1, bands: new Array(NB).fill(1)}
  let refAt = -Infinity, beatN = 0, readLast = null, tLast = 0, cached = null

  function consume(e) {
    const f = e.f, sec = e.ms / 1000
    for (const k of ['kick', 'snare', 'hat', 'onset']) {
      const list = hits[k]
      if (f[k] > 0) { list.push([sec, Math.min(1, f[k])]); if (k === 'kick') kickN++ }
      while (list.length && sec - list[0][0] > 2) list.shift()
    }
    if (f.rms > 1e-4) {                                 // sound (silence would pull the references down)
      qRms.add(Math.log10(f.rms), sec)
      qFlux.add(f.flux ?? 0, sec)
      for (let i = 0; i < NB; i++) qBands[i].add(f.bands?.[i] ?? 0, sec)
      if (sec - refAt > .25 && qRms.count() > 30) {
        refAt = sec
        ref.rms = Math.max(2e-4, 10 ** qRms.q(.95))
        ref.flux = Math.max(.25, qFlux.q(.95))
        for (let i = 0; i < NB; i++) ref.bands[i] = Math.max(.25, qBands[i].q(.95))
      }
    }
    cur = e
  }
  function reset() {
    for (const k in hits) hits[k] = []
    cur = null; cached = null; refAt = -Infinity
  }
  function receive(msg) {
    if (typeof msg === 'string') {
      for (const line of msg.split('\n')) {
        if (!line.trim()) continue
        let o
        try { o = JSON.parse(line) } catch { continue }
        receive(o)
      }
      return
    }
    if (!msg || typeof msg !== 'object') return
    if (msg.hello) {
      hello = msg.hello; t0 = Number(hello.t0_epoch_ms); hold = Number(hello.delay_ms) || 0; corr = 0
      return
    }
    if (t0 === null || !Number.isFinite(t0) || !Number.isFinite(msg.t)) return
    let ms = t0 + 1000 * msg.t + corr
    if (wall) {                                         // the clocks disagree (a time change): stamp it on arrival
      const lag = Date.now() - ms
      if (lag < -250 || lag > 5000 + hold) { corr += lag - 40 - hold; ms = t0 + 1000 * msg.t + corr }
    }
    if (ms <= last) {
      if (ms > last - 2000) return                      // a repeat
      queue = []; qi = 0                                // far back: a new listener on a new clock; start over
    }
    last = ms
    queue.push({ms, f: msg})
    frames++
    if (wall && queue.length - qi > 1800) consume(queue[qi++])   // nobody drawing (a hidden page): keep 30 s at most
    if (qi > 512) { queue = queue.slice(qi); qi = 0 }
  }

  // the WebSocket, or the injected source
  let socket = null, retry = 0, timer = null, stopped = false, stop = null
  const later = () => { if (!stopped && !timer) timer = setTimeout(() => { timer = null; connect() }, Math.min(3000, 400 * 2 ** retry++)) }
  function connect() {
    if (stopped || typeof WebSocket === 'undefined') return
    let ws
    try { ws = new WebSocket(url) } catch { return later() }
    socket = ws
    ws.onopen = () => { retry = 0 }
    ws.onmessage = e => receive(typeof e.data === 'string' ? e.data : '')
    ws.onerror = () => {}                               // a close follows
    ws.onclose = () => { if (socket === ws) socket = null; later() }
  }
  if (source) stop = source(receive) ?? null
  else connect()

  const lastOf = list => list.length ? list[list.length - 1] : null
  const hitEnv = (list, s, k, minS = 0) => {
    let best = 0
    for (let i = list.length - 1; i >= 0 && s - list[i][0] < 1; i--) if (list[i][1] >= minS && list[i][0] <= s) best = Math.max(best, Math.exp(-(s - list[i][0]) * k) * list[i][1])
    return best
  }
  const zero = {energy: 0, flux: 0, low: 0, mid: 0, high: 0, bands: new Array(NB).fill(0), beat: 0, phase: 0, beatN: 0, kick: 0, snare: 0,
    hat: 0, big: 0, kickAge: 99, kickS: 0, vocal: 0, rms: 0, onset: 0, tempo: 0, conf: 0, kickN: 0, fresh: 0}

  function at(t) {
    const read = now(t) - delay
    if (cached && cached.read === read) return cached.m
    if (readLast !== null && read < readLast - 2000) reset()   // the clock went back (a replay seeked back)
    while (qi < queue.length && queue[qi].ms <= read) consume(queue[qi++])
    const dt = readLast === null ? 0 : Math.min(.25, Math.max(0, (read - readLast) / 1000))
    readLast = read; tLast = t
    if (!cur) { cached = {read, m: {...zero, beatN}}; return cached.m }
    const a = cur.f, next = queue[qi], b = next?.f
    const x = b ? clamp01((read - cur.ms) / Math.max(1, next.ms - cur.ms)) : 0
    const lerp = k => b ? (a[k] ?? 0) + ((b[k] ?? 0) - (a[k] ?? 0)) * x : (a[k] ?? 0)
    const age = read - cur.ms
    const fresh = b || age <= 250 + hold ? 1 : Math.exp(-(age - 250 - hold) / 350)
    const s = read / 1000
    const rms = lerp('rms') * fresh
    const energy = clamp01(qRms.count() > 30 ? rms / ref.rms : lerp('energy') * fresh)
    const flux = clamp01(lerp('flux') / ref.flux) * fresh
    const bands = Array.from({length: NB}, (_, i) => {
      const v = b ? (a.bands?.[i] ?? 0) + ((b.bands?.[i] ?? 0) - (a.bands?.[i] ?? 0)) * x : (a.bands?.[i] ?? 0)
      return clamp01(v / ref.bands[i]) * fresh
    })
    const avg = (i, j) => bands.slice(i, j).reduce((p, q) => p + q, 0) / (j - i)
    // the beat: a running count at the listener's tempo (2 a second until there is one), pulled onto its phase
    const conf = clamp01(a.conf ?? 0) * fresh, g = smooth((conf - .3) / .3), tempo = a.tempo > 30 ? a.tempo : 0
    let ph = a.phase ?? 0
    if (b) { let pb = b.phase ?? 0; if (pb < ph - .5) pb += 1; ph = (ph + (pb - ph) * x) % 1 }
    const bps = tempo ? tempo / 60 : 2
    beatN += dt * bps
    if (g > 0 && tempo) {
      let err = ph - (beatN - Math.floor(beatN))
      err -= Math.round(err)
      beatN += Math.max(-dt * bps * .8, err * Math.min(1, dt * 6) * g)
    }
    const frac = beatN - Math.floor(beatN)
    const kick = hitEnv(hits.kick, s, 9), lk = lastOf(hits.kick)
    const m = {
      energy, flux, low: avg(0, 5), mid: avg(6, 14), high: avg(16, NB), bands,
      beat: g * Math.exp(-frac * 5) * fresh + (1 - g) * kick, phase: frac, beatN,
      kick, snare: hitEnv(hits.snare, s, 10), hat: hitEnv(hits.hat, s, 20), big: hitEnv(hits.kick, s, 6, .65),
      kickAge: lk ? s - lk[0] : 99, kickS: lk ? lk[1] : 0,
      vocal: clamp01(lerp('vocal')) * fresh,
      rms, onset: hitEnv(hits.onset, s, 8), tempo, conf, kickN, fresh,
    }
    cached = {read, m}
    return m
  }

  return {
    live: true, duration: null, sections: [],
    // the last hits on the show's clock, as musicDrivers lists them (only the last 2 s are known)
    get kicks() { const off = tLast - (readLast ?? 0) / 1000; return hits.kick.map(([s, v]) => [s + off, v]) },
    get snares() { const off = tLast - (readLast ?? 0) / 1000; return hits.snare.map(([s, v]) => [s + off, v]) },
    get hats() { const off = tLast - (readLast ?? 0) / 1000; return hits.hat.map(([s, v]) => [s + off, v]) },
    energyAt: t => at(t).energy,
    at,
    setDelay(ms) { delay = Number(ms) || 0 },
    status: () => ({connected: source ? true : socket?.readyState === 1, frames, delayMs: delay, device: hello?.device ?? null,
      age: cur && readLast !== null ? readLast - cur.ms : null}),
    close() { stopped = true; clearTimeout(timer); try { socket?.close() } catch {} ; stop?.() },
  }
}

// The room's appearance texture from tools/features.py (per scan; kept local in show/features.js).
export function roomTexture(F) {
  const tex = new T.DataTexture(new Uint8Array(F.width * F.height * 4), F.width, F.height, T.RGBAFormat)
  tex.magFilter = tex.minFilter = T.NearestFilter
  tex.needsUpdate = true
  ;(async () => {
    const bin = Uint8Array.from(atob(F.data), c => c.charCodeAt(0))
    const raw = await new Response(new Blob([bin]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer()
    tex.image.data.set(new Uint8Array(raw))
    tex.needsUpdate = true
  })()
  return tex
}

// Bounding box (centre x, centre y, half width, half height) of each surface, in projector pixels
export function boxes(layout) {
  const out = {}
  for (const s of layout.surfaces) {
    const xs = s.outline.map(p => p[0]), ys = s.outline.map(p => p[1])
    const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)]
    out[s.name] = {id: s.id, box: [(x0 + x1) / 2, (y0 + y1) / 2, (x1 - x0) / 2, (y1 - y0) / 2]}
  }
  return out
}

// GLSL shared by every effect. NC = number of cues, NB = surface ids + 1, W/H = projector size.
export const prelude = ({NC, NB, W, H}) => /* glsl */`
uniform float mEnergy, mFlux, mLow, mMid, mHigh, mBeat, mPhase, mBeatN, mKick, mSnare, mHat, mBig, mKickAge, mKickS, mVocal;
uniform float mBands[12];
uniform vec4 cA[${NC}];        // per cue: weight, seconds since the cue started, source point x, y
uniform vec4 cp[${NC}];        // per cue: four effect parameters
uniform vec3 cc[${NC * 3}];    // per cue: three colours
uniform vec4 boxes[${NB}];     // per surface id: centre x, centre y, half width, half height
uniform vec4 fw[4];            // fireworks shells: x, y, age (negative while rising), hue
uniform sampler2D feat;        // the room's appearance: r detail, g relief, a brightness

struct Px { int id; vec2 uv; float edge; vec2 P; vec2 bp; float t; vec4 box; float detail; float relief; float app; };

float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p), u = f * f * (3. - 2. * f);
  return mix(mix(hash(i), hash(i + vec2(1., 0.)), u.x), mix(hash(i + vec2(0., 1.)), hash(i + vec2(1., 1.)), u.x), u.y);
}
float fbm(vec2 p) { float v = 0., a = .5; for (int i = 0; i < 5; i++) { v += a * noise(p); p = p * 2.03 + 17.1; a *= .5; } return v; }
vec4 F(vec2 P) { return texture(feat, clamp(P, vec2(0.), vec2(${W - 1}., ${H - 1}.)) / vec2(${W}., ${H}.)); }
// the surface id at a projector pixel (the engine's map), and whether a pixel sits on a surface's real
// outline rather than at a little scan gap inside it (8 probes 16 px out, as the hand-made shows do)
int surfAt(vec2 P) { ivec2 s = textureSize(surfaceMap, 0); return int(texelFetch(surfaceMap, clamp(ivec2(P), ivec2(0), s - 1), 0).r); }
float realEdge(int id, float edge, vec2 P) {
  if (edge > 26.) return 0.;
  float n = 0.;
  for (int i = 0; i < 8; i++) { float a = float(i) * .7853982; if (surfAt(P + round(vec2(cos(a), sin(a)) * 16.)) != id) n += 1.; }
  return step(.5, n);
}
vec3 C0(int k) { return cc[k * 3]; }
vec3 C1(int k) { return cc[k * 3 + 1]; }
vec3 C2(int k) { return cc[k * 3 + 2]; }
// a smooth loop through the cue's three colours
vec3 pal(int k, float x) {
  x = fract(x) * 3.;
  return x < 1. ? mix(C0(k), C1(k), x) : x < 2. ? mix(C1(k), C2(k), x - 1.) : mix(C2(k), C0(k), x - 2.);
}
Px pxAt(int id, vec2 uv, float edge, float t) {   // (the engine owns the name "pixel")
  Px p;
  p.id = id; p.uv = uv; p.edge = edge; p.t = t;
  p.P = vec2(gl_FragCoord.x, ${H}. - gl_FragCoord.y);
  p.box = boxes[id];
  p.bp = (p.P - (p.box.xy - p.box.zw)) / max(2. * p.box.zw, vec2(1.));   // 0..1 across the surface, y down
  vec4 f = F(p.P);
  p.detail = f.r; p.relief = f.g - .5; p.app = f.a;
  return p;
}
`
