// Replays a library show's analysis (song.json + drums.json) as live-listener frames, so live mode can be tried and
// checked without any sound. Two ways:
//   node tools/live-feed.mjs <show-id> [speed] [--port 8441] [--loop] [--lead 1] [--from 0]
//       serves the frames on ws://127.0.0.1:8441 the way `listen.py --ws` does (a stand-in: the real listener must not
//       be running), in real time or `speed` times faster, then silence (--loop: the song again). Pages from other
//       sites are refused, as listen.py does. --from S starts at song second S.
//   node tools/live-feed.mjs <show-id> [speed] --out <dir> [--title T] [--artist A] [--colors "#a,#b,#c"] [--lead 1]
//       writes <dir>/index.js + frames.json + live.json: the live show (shows/live) fed by the replay through
//       liveDrivers' injected source, on the show's own clock (show second t hears song second from + (t - lead) * speed),
//       so a headless render is the same every time:
//         SHOW_DIR=<dir> node tools/preview.mjs .run/live.png 20 45 70 95 120      (or tools/glsl-check.mjs 20 45 ...)
//       Title and colours default to the source show's (recipe.json / card.json), as the launcher would write them.
// The frames copy listen.py's format: a hello, then {t, rms, energy, flux, bands[24], vocal, onset, kick, snare, hat,
// tempo, conf, phase, beat}. Hits land on the frame of the hit; tempo and phase come from song.beats, with a confidence
// from how steady the beats are, after the ~4 s a live tracker needs to lock. Without drums.json the accents are the
// kicks (as musicDrivers does); without a vocal track the vocal is read off the middle bands.
import {readFileSync, writeFileSync, mkdirSync, existsSync} from 'node:fs'
import {createRequire} from 'node:module'
import {fileURLToPath} from 'node:url'
import path from 'node:path'
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const RATE = 60
const KEYS = ['t', 'rms', 'energy', 'flux', 'vocal', 'onset', 'kick', 'snare', 'hat', 'tempo', 'conf', 'phase', 'beat']

const r3 = x => Math.round(x * 1000) / 1000
// index of the last entry at or before x (entries [t, s] or t, sorted)
function last(list, x) {
  let lo = 0, hi = list.length
  while (lo < hi) { const m = (lo + hi) >> 1; if ((Array.isArray(list[m]) ? list[m][0] : list[m]) <= x) lo = m + 1; else hi = m }
  return lo - 1
}

// frameAt(t): the listener's frame at feed second t (song second from + (t - lead) * speed; silence outside the song)
export function feed(song, drums = {}, {speed = 1, lead = 1, loop = false, from = 0} = {}) {
  const R = song.rate ?? 20, N = song.energy.length, D = song.duration ?? N / R
  const at = (arr, x) => { const p = Math.min(Math.max(x * R, 0), N - 1.001), i = Math.floor(p), f = p - i; return arr[i] + (arr[i + 1] - arr[i]) * f }
  const kicks = drums.kicks ?? (song.accents ?? []).map(a => [a[0], Math.min(1, a[1] / 2)])
  const snares = drums.snares ?? [], hats = drums.hats ?? [], accents = song.accents ?? [], beats = song.beats ?? []
  const cols = song.bands ? Array.from({length: 24}, (_, k) => song.bands.map(b => b[k])) : null
  const first = (() => { const i = song.energy.findIndex(e => e > .02); return i < 0 ? 0 : i / R })()
  // how sure a live tracker would be of the beat: steady intervals over the last 8 beats -> high
  const conf = beats.map((b, i) => {
    const iv = []
    for (let j = Math.max(1, i - 7); j <= i; j++) iv.push(beats[j] - beats[j - 1])
    if (iv.length < 3) return 0
    const mean = iv.reduce((a, b) => a + b, 0) / iv.length, sd = Math.sqrt(iv.reduce((a, b) => a + (b - mean) ** 2, 0) / iv.length)
    return Math.max(0, Math.min(1, 1 - 4 * sd / mean)) * .9
  })
  const period = lead + (D - from) / speed + 6               // a loop: the song, then 6 s of silence
  const songTime = t => { const u = loop ? ((t % period) + period) % period : t; return u < lead ? -1 : from + (u - lead) * speed }
  const hitIn = (list, a, b) => { let s = 0; for (let i = last(list, b); i >= 0 && list[i][0] > a; i--) s = Math.max(s, list[i][1]); return s }
  return function frameAt(t) {
    const x = songTime(t), px = songTime(t - 1 / RATE)
    if (!(x >= 0 && x < D)) return {t: r3(t), rms: 0, energy: 0, flux: 0, bands: new Array(24).fill(0), vocal: 0, onset: 0, kick: 0, snare: 0, hat: 0, tempo: 0, conf: 0, phase: 0, beat: 0}
    const e = Math.max(0, at(song.energy, x)), bands = Array.from({length: 24}, (_, k) => r3(Math.min(1, Math.max(0, cols ? at(cols[k], x) : e))))
    const a = px < x && px > x - .5 ? px : x - speed / RATE   // the frame before (or just before the first one)
    const bi = last(beats, x)
    let tempo = 0, c = 0, phase = 0
    if (bi >= 0 && bi + 1 < beats.length) {
      const I = beats[bi + 1] - beats[bi]
      tempo = 60 * speed / I; phase = (x - beats[bi]) / I
      c = conf[bi] * Math.min(1, Math.max(0, (x - first - 4) / 2))
    }
    return {
      t: r3(t), rms: +(e * .2).toFixed(5), energy: r3(e), flux: r3(Math.min(1, Math.max(0, at(song.flux ?? song.energy, x)))), bands,
      vocal: r3(song.vocal ? Math.min(1, Math.max(0, at(song.vocal, x))) : Math.min(1, bands.slice(10, 18).reduce((p, q) => p + q, 0) / 8 * .9)),
      onset: r3(Math.min(1.5, hitIn(accents, a, x))), kick: r3(hitIn(kicks, a, x)), snare: r3(hitIn(snares, a, x)), hat: r3(hitIn(hats, a, x)),
      tempo: +tempo.toFixed(2), conf: r3(c), phase: r3(phase), beat: bi >= 0 && last(beats, a) < bi ? 1 : 0,
    }
  }
}

const hello = (id, start) => ({hello: {v: 1, rate: RATE, sr: null, device: 'live-feed: ' + id, fft: 2048,
  bands_hz: Array.from({length: 25}, (_, i) => Math.round(40 * (5000 / 40) ** (i / 24) * 10) / 10), t0_epoch_ms: start, delay_ms: 0, input_latency_ms: null}})

function readShow(id) {
  const dir = path.join(root, 'shows', id)
  if (!existsSync(path.join(dir, 'song.json'))) throw Error(`shows/${id} has no song.json`)
  const json = f => { try { return JSON.parse(readFileSync(path.join(dir, f), 'utf8')) } catch { return null } }
  return {song: json('song.json'), drums: json('drums.json') ?? {}, card: json('card.json') ?? {}, recipe: json('recipe.json') ?? {}, index: existsSync(path.join(dir, 'index.js')) ? readFileSync(path.join(dir, 'index.js'), 'utf8') : ''}
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2), opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args.splice(i, 2)[1] : d }
  const out = opt('--out'), port = Number(opt('--port', 8441)), lead = Number(opt('--lead', 1)), from = Number(opt('--from', 0))
  const title = opt('--title'), artist = opt('--artist'), colors = opt('--colors')
  const loop = args.includes('--loop') ? (args.splice(args.indexOf('--loop'), 1), true) : false
  const [id, speedArg] = args
  if (!id) { console.log('usage: node tools/live-feed.mjs <show-id> [speed] [--out <dir> [--title T] [--artist A] [--colors "#a,#b,#c"]] [--port N] [--loop] [--lead S]'); process.exit(1) }
  const speed = Number(speedArg ?? 1) || 1
  const {song, drums, card, recipe, index} = readShow(id)
  const D = song.duration ?? song.energy.length / (song.rate ?? 20)

  if (out) {
    // a show folder for headless checks: the live show with its music replayed on the show's own clock
    const dir = path.resolve(root, out)
    mkdirSync(dir, {recursive: true})
    const frameAt = feed(song, drums, {speed, lead, from})
    const n = Math.ceil((lead + (D - from) / speed + 6) * RATE)
    const frames = Array.from({length: n}, (_, k) => { const f = frameAt(k / RATE); return [...KEYS.map(key => f[key]), ...f.bands] })
    writeFileSync(path.join(dir, 'frames.json'), JSON.stringify({hello: hello(id, 0).hello, keys: KEYS, frames}))
    const showTitle = title ?? recipe.title ?? index.match(/export const title\s*=\s*['"]([^'"]+)/)?.[1] ?? id
    writeFileSync(path.join(dir, 'live.json'), JSON.stringify({title: showTitle, artist: artist ?? card.music?.by ?? card.subtitle ?? '',
      colors: colors ? colors.split(',').map(s => s.trim()) : card.colors ?? null}, null, 1))
    const rel = path.relative(dir, root).replaceAll('\\', '/') || '.'
    writeFileSync(path.join(dir, 'index.js'), `// Made by tools/live-feed.mjs: the live show (shows/live) fed by a replay of shows/${id} at ${speed}x, on the
// show's own clock (show second t hears song second ${from} + (t - ${lead}) * ${speed}). For headless checks only.
import feedData from './frames.json'
import meta from './live.json'
import * as F from './features.js'
import {liveDrivers} from '${rel}/effects/core.js'
import {makeLiveShow} from '${rel}/shows/live/show.js'
/* global __LAYOUT__ */
const K = feedData.keys
const music = liveDrivers({clock: t => t * 1000, source: push => {
  push({hello: feedData.hello})
  for (const r of feedData.frames) { const f = {bands: r.slice(K.length)}; K.forEach((k, i) => { f[k] = r[i] }); push(f) }
}})
const S = makeLiveShow({music, meta, features: F, layout: __LAYOUT__})
export const title = 'Live (' + ${JSON.stringify(id)} + ')'
export const duration = null
export const seed = S.seed, uniforms = S.uniforms, frame = S.frame, shader = S.shader
export const director = S.director
`)
    console.log(`${n} frames (${(n / RATE).toFixed(1)} s: song ${from ? from + '-' : ''}${D.toFixed(1)} s at ${speed}x after ${lead} s of silence) -> ${path.relative(root, dir)}`)
    console.log(`SHOW_DIR=${path.relative(root, dir).replaceAll('\\', '/')} node tools/preview.mjs .run/live.png 20 45 70 95 120`)
  } else {
    // a stand-in for `listen.py --ws`
    const require = createRequire(path.join(root, 'package.json'))
    const {WebSocketServer} = require('ws')
    const local = origin => { try { return ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(origin).hostname) } catch { return false } }
    const start = Date.now(), frameAt = feed(song, drums, {speed, lead, loop, from})
    const wss = new WebSocketServer({host: '127.0.0.1', port, verifyClient: ({origin}) => !origin || local(origin)})
    wss.on('error', e => { console.error(e.code === 'EADDRINUSE' ? `port ${port} is busy (is listen.py running?)` : e.message); process.exit(2) })
    const hi = JSON.stringify(hello(id, start))
    wss.on('connection', ws => { ws.send(hi); console.log('client connected (' + wss.clients.size + ')') })
    wss.on('listening', () => console.log(`replaying shows/${id} (${from ? 'from ' + from + ' of ' : ''}${D.toFixed(1)} s at ${speed}x${loop ? ', looping' : ''}) on ws://127.0.0.1:${port}`))
    const total = lead + (D - from) / speed + 6
    let k = 0
    const timer = setInterval(() => {
      const due = Math.floor(((Date.now() - start) / 1000 - .035) * RATE)   // a frame leaves ~35 ms after its sound, as live
      for (; k <= due; k++) {
        const line = JSON.stringify(frameAt(k / RATE))
        for (const c of wss.clients) if (c.readyState === 1 && c.bufferedAmount < 1 << 20) c.send(line)
      }
      if (!loop && k / RATE > total) { console.log('done'); clearInterval(timer); wss.close(); setTimeout(() => process.exit(0), 200) }
    }, 4)
    process.on('SIGINT', () => { wss.close(); process.exit(0) })
  }
}
