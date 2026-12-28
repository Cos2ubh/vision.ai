// "Live": a show for whatever song the laptop is playing, made while it plays. It listens through tools/listen.py
// (liveDrivers in effects/core.js) and a director (director.js) runs the room in real time: the song's title as a
// neon sign in the song's colours, looks that change with the music (calm, build, drop), a blackout on every stop,
// a shockwave or the room shattering on every drop, a 20 s hero solo and 5 s object solos.
// The looks are modern on purpose: a key light that sculpts the room, water light, silk, aurora over LED strips,
// a riser under moving heads, a warp tunnel, particle streams, concert beams, liquid chrome, an LED wall, stadium
// blinders with lasers out of the hero. Every look gives the hero its own part.
// Everything that changes per song (title, colours, sign size, which looks come in which order) is a uniform or
// a cue time, never shader code, so one compiled shader serves every song.
import {compose} from '../effects/compose.js'
import {useKits} from '../effects/kit/index.js'
import {LASER_GLYPHS} from '../effects/kit/laser-type.js'
import {makeDirector, hashText} from './director.js'

export const DEFAULTS = {title: '', artist: '', colors: ['#7b61ff', '#19c3ff', '#ff4f9a']}   // violet, cyan, pink

// ---- colour helpers ----
const rgb = h => { const n = parseInt(h.slice(1), 16); return [n >> 16 & 255, n >> 8 & 255, n & 255] }
const hex = c => '#' + c.map(v => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, '0')).join('')
const mix = (a, b, f) => { const x = rgb(a), y = rgb(b); return hex(x.map((v, i) => v + (y[i] - v) * f)) }
const dim = (a, f) => hex(rgb(a).map(v => v * f))
const lift = (a, f) => mix(a, '#ffffff', f)
// big fills (tunnels, water, beams) take a pale colour (near white or grey) dimmed, so a wall can't blow out
const sat = a => { const c = rgb(a), mx = Math.max(...c); return mx ? (mx - Math.min(...c)) / mx : 0 }
const lum = a => { const [r, g, b] = rgb(a); return .2126 * r + .7152 * g + .0722 * b }
const tame = a => sat(a) < .25 && lum(a) > 150 ? dim(a, .55) : Math.min(...rgb(a)) > 190 ? dim(a, .78) : a
export function cleanColors(list) {
  const ok = (Array.isArray(list) ? list : []).map(c => String(c ?? '').trim().match(/^#?([0-9a-f]{6}|[0-9a-f]{3})$/i)?.[1])
    .filter(Boolean).map(h => '#' + (h.length === 3 ? [...h].map(x => x + x).join('') : h).toLowerCase())
  while (ok.length < 3) ok.push(DEFAULTS.colors[ok.length])
  return ok.slice(0, 3)
}

// The words for the sign: the song's name without "(Official Video)", "ft. ...", "Artist - " and the like
export function signText(title, artist = '') {
  let s = String(title ?? '').replace(/\s*[([{][^)\]}]*[)\]}]/g, ' ').replace(/\s+[|•].*$/, '')
    .replace(/\s+(feat|ft|featuring)\b\.?.*$/i, '').replace(/["“”]/g, '').trim()
  const parts = s.split(/\s+[-–—]\s+/).map(p => p.trim()).filter(Boolean)
  if (parts.length > 1) {
    const a = String(artist ?? '').toLowerCase().trim()
    const rest = a ? parts.filter(p => !p.toLowerCase().includes(a) && !a.includes(p.toLowerCase())) : parts.slice(1)
    s = (rest.length ? rest : parts)[0]
  }
  s = s.replace(/\s+/g, ' ').trim().toUpperCase()
  if ([...s].length > 22) {                         // long names: whole words up to 22 letters
    const words = s.split(' ')
    let out = ''
    for (const w of words) { if ([...(out ? out + ' ' + w : w)].length > 22) break; out = out ? out + ' ' + w : w }
    s = out || [...s].slice(0, 22).join('')
  }
  return s || 'LIVE'
}

// ---- the room (generic names; missing ones are skipped) ----
const WALLS = ['walls'], CANVAS = ['wall1'], SIDE = ['wall2', 'wall3', 'wall4', 'wall5']
const FURN = ['furniture'], SMALL = ['block1', 'block4', 'top1', 'top2', 'top3', 'top4'], HERO = ['hero']
const ROOM = [...WALLS, ...FURN, ...SMALL]           // everything but the hero (and never the slabs)
const LOW = ['block3', 'seat1', 'seat2', 'seat3', ...SMALL]
const LEDGES = ['wall2', 'wall4', 'ledge1', 'ledge2', 'block2']

export function makeLiveShow({music, meta = {}, features, layout}) {
  const colors = cleanColors(meta?.colors)
  const [A, B, C] = colors
  const P = colors.map(tame), Q = [P[1], P[2], P[0]]             // P, Q: for fills
  const HOT = [A, B, lift(A, .45)], SILVER = '#c8d0e0'
  const text = signText(meta?.title, meta?.artist)
  const n = [...text].length
  const laserOk = [...text].some(ch => LASER_GLYPHS[ch])

  // the looks: each is a few cues that play together; the director picks them (kind: the section they suit; beat: only
  // while the listener is sure of the tempo; kicks: only while strong kicks are coming, they live on them)
  const looks = [
    // calm
    {name: 'sculpt', kind: 'calm', cues: [
      {fx: 'keylight', on: ROOM, colors: [lift(P[0], .25), lift(P[1], .5), P[2]], params: {relief: 1, speed: .7, height: 380}, intensity: .62},
      {fx: 'neon', on: [...FURN, ...SMALL], colors: HOT, params: {radius: 2, buzz: .5, drift: 1}, intensity: .45},
      {fx: 'lamp', on: HERO, colors: [A, lift(B, .3), C], intensity: .85}]},
    {name: 'tide', kind: 'calm', cues: [
      {fx: 'caustics', on: WALLS, colors: [dim(P[1], .55), lift(P[0], .1), P[2]], params: {scale: 1.1, speed: .7}, intensity: .85},
      {fx: 'glitter', on: [...FURN, ...SMALL], colors: [lift(P[0], .3), P[1], P[2]], params: {cell: 26, density: .6}, intensity: .55},
      {fx: 'kit_chrome_hero', on: HERO, colors: [A, SILVER, B], params: {mode: 0, seconds: 20}}]},
    {name: 'silk', kind: 'calm', also: ['build'], cues: [
      {fx: 'ribbons', on: WALLS, colors: P, params: {speed: .7}, intensity: .85},
      {fx: 'outline', on: [...FURN, ...SMALL], colors: Q, params: {width: 2.5, kick: .6}, intensity: .5},
      {fx: 'helix', on: HERO, colors: [A, lift(C, .3), B], params: {turns: 3, speed: 1.2}}]},
    {name: 'aurora', kind: 'calm', cues: [
      {fx: 'aurora', on: ['wall1', 'wall2', 'wall4', 'wall3'], colors: [P[2], P[0], P[1]], intensity: .9},
      {fx: 'kit_strips', on: ['ledge1', 'ledge2', 'block2', 'block3'], colors: [P[1], P[1], P[0]], params: {lines: 10, vertical: 0, mode: 1, width: 1.4}, intensity: .7},
      {fx: 'flame', on: HERO, colors: [A, B, lift(A, .5)], params: {amount: 1}}]},
    {name: 'ink', kind: 'calm', cues: [
      {fx: 'ink', on: ['wall1', 'wall3', 'wall2'], colors: [dim(P[0], .8), P[1], P[2]], params: {scale: 2.6, speed: .8}, intensity: .8},
      {fx: 'stars', on: [...FURN, ...SMALL, 'wall4', 'wall5'], colors: [lift(P[1], .5), lift(P[0], .5), P[2]], params: {cell: 16, density: 1}, intensity: .8},
      {fx: 'lamp', on: HERO, colors: [P[1], lift(A, .4), A], intensity: .8}]},
    // build
    {name: 'rise', kind: 'build', cues: [
      {fx: 'riser', on: ROOM, colors: [P[1], P[0], P[2]], params: {seconds: 14}},
      {fx: 'beams', on: WALLS, colors: P, params: {fixtures: 4, speed: 1.5}, intensity: .6},
      {fx: 'fill', on: HERO, colors: [A, lift(A, .4), B], params: {beats: 24}}]},
    {name: 'tunnel', kind: 'build', also: ['drop'], cues: [
      {fx: 'tunnel', on: CANVAS, colors: P, params: {speed: 1.2, sides: 8}, intensity: .85},
      {fx: 'kit_strips', on: LEDGES, colors: [P[1], P[1], P[0]], params: {lines: 14, vertical: 0, mode: 1, width: 1.6}},
      {fx: 'neon', on: [...LOW, 'wall3', 'wall5'], colors: HOT, gate: 'kick', intensity: .8},
      {fx: 'kit_chrome_hero', on: HERO, colors: [A, SILVER, B], params: {mode: 0, seconds: 20}}]},
    {name: 'flow', kind: 'build', also: ['calm'], cues: [
      {fx: 'flow', on: WALLS, colors: P, params: {cell: 22, speed: 1}, intensity: .8},
      {fx: 'chase', on: [...FURN, ...SMALL], colors: [A, B, C], params: {bulbs: 24, speed: .5}},
      {fx: 'lamp', on: HERO, colors: [B, lift(A, .3), A], intensity: .9}]},
    {name: 'kaleido', kind: 'build', also: ['drop'], cues: [
      {fx: 'kaleido', on: CANVAS, colors: [P[0], P[2], P[1]], params: {mirrors: 8, speed: 1}, intensity: .85},
      {fx: 'glass', on: SIDE, colors: Q, params: {cell: 64}, intensity: .55},
      {fx: 'outline', on: LOW, colors: HOT, params: {width: 3, kick: 1}, gate: 'snare', intensity: .8},
      {fx: 'helix', on: HERO, colors: [B, A, lift(A, .4)], params: {turns: 4, speed: 2.4}}]},
    // drop
    {name: 'beams', kind: 'drop', cues: [
      {fx: 'beams', on: WALLS, colors: P, params: {fixtures: 6, speed: 1}},
      {fx: 'neon', on: [...FURN, ...SMALL], colors: HOT, gate: 'kick'},
      {fx: 'heartbeat', on: ROOM, src: 'hero', colors: [lift(A, .3), B, C], params: {speed: 1.2}},
      {fx: 'pulse', on: HERO, colors: [A, B, C], params: {amount: 1.2}}]},
    {name: 'chrome', kind: 'drop', cues: [
      {fx: 'sheen', on: ROOM, colors: P, params: {scale: 1, tint: .85, speed: 1}},
      {fx: 'glitter', on: [...FURN, ...SMALL], colors: [lift(P[0], .4), P[1], P[2]], params: {cell: 26, density: 1.4}, intensity: .8},
      {fx: 'strobe', on: SIDE, colors: [A, A, A], params: {amount: .45, tint: .35}},
      {fx: 'kit_chrome_hero', on: HERO, colors: [B, SILVER, A], params: {mode: 0, seconds: 20}}]},
    {name: 'grid', kind: 'drop', beat: true, cues: [
      {fx: 'led', on: ['wall1', 'wall3'], colors: P, params: {cell: 10, plasma: .8}},
      {fx: 'kit_strips', on: LEDGES, colors: [P[0], P[0], P[1]], params: {lines: 12, vertical: 0, mode: 2, width: 1.6}},
      {fx: 'pulse', on: [...LOW, 'wall5'], colors: Q, params: {amount: 1}},
      {fx: 'helix', on: HERO, colors: [A, B, lift(C, .3)], params: {turns: 5, speed: 3}}]},
    {name: 'stadium', kind: 'drop', kicks: true, cues: [
      {fx: 'kit_blinder', on: ['wall4', 'wall2', 'wall3', 'wall1', 'ledge1', 'ledge2'], colors: [lift(A, .85), lift(A, .25), dim(A, .45)], params: {cols: 0, rows: 6, size: .8, mode: 0}},
      {fx: 'lasers', on: ROOM, src: 'hero', colors: P, params: {beams: 6, speed: 1.2}},
      {fx: 'outline', on: LOW, colors: HOT, params: {width: 3, kick: 1}, gate: 'kick'},
      {fx: 'lamp', on: HERO, colors: [A, lift(A, .5), B], intensity: 1}]},
    {name: 'fireworks', kind: 'drop', kicks: true, cues: [
      {fx: 'fireworks', on: WALLS, colors: [lift(P[0], .2), P[1], P[2]], params: {amount: 1}},
      {fx: 'caustics', on: [...FURN, ...SMALL], colors: [dim(P[2], .6), P[0], P[1]], params: {scale: .8, speed: 1.4}, intensity: .6},
      {fx: 'neon', on: ['wall2', 'wall3', 'wall4', 'wall5'], colors: HOT, gate: 'kick', intensity: .6},
      {fx: 'kit_chrome_hero', on: HERO, colors: [C, SILVER, A], params: {mode: 0, seconds: 20}}]},
    {name: 'prism', kind: 'drop', beat: true, cues: [
      {fx: 'kit_prism', on: [...ROOM, ...HERO], colors: [lift(A, .5), P[1], P[0]], params: {size: .62, spin: .5, build: 0, anchor: 'wall1'}},
      {fx: 'kit_strips', on: LEDGES, colors: [P[1], P[1], P[0]], params: {lines: 16, vertical: 0, mode: 0, width: 1.6}},
      {fx: 'glitter', on: LOW, colors: [lift(P[0], .4), P[1], P[2]], params: {cell: 24, density: 1}, intensity: .6},
      {fx: 'pulse', on: HERO, colors: [A, B, C], params: {amount: 1.2}}]},
  ]
  // moments: the title, the opening scan, the drop hits, the blackout (a solo that lights nothing; later an ember)
  const accents = [
    {id: 'sign', fx: 'sign', on: CANVAS, colors: HOT, params: {width: n <= 6 ? .62 : n <= 12 ? .8 : .95, y: .3, x: .5}},
    {id: 'laser', fx: 'kit_laser_type', on: ['wall3'], colors: [lift(A, .5), A, '#ffffff'], params: {y: .148, width: .95, lines: 1, draw: 4}},
    {id: 'scan', fx: 'scan', on: [...ROOM, ...HERO], colors: [lift(A, .6), B, C], params: {seconds: 6, grid: 8}},
    {id: 'shock', fx: 'shock', on: [...ROOM, ...HERO], src: 'hero', colors: ['#ffffff', A, B], params: {speed: 1.4}},
    {id: 'shatter', fx: 'shatter', on: [...SIDE, ...FURN, ...CANVAS], colors: [A, P[2], P[1]], params: {seconds: 2.5, shard: 70}},
    {id: 'blackout', fx: 'lamp', on: HERO, colors: [A, lift(A, .4), B], solo: true, intensity: 0},
  ]
  // the hero solo: it charges up with the song's colour, glittering, then boils on every kick
  const hero = [
    {id: 'hero:charge', fx: 'kit_chrome_hero', on: HERO, colors: [A, SILVER, B], params: {mode: 1, seconds: 20}, solo: true},
    {id: 'hero:glitter', fx: 'glitter', on: HERO, colors: [lift(A, .4), B, C], params: {cell: 10, density: 2}, solo: true, intensity: .8},
  ]
  // object solos: one surface each, styled for it
  const objects = [
    {name: 'wall5', fx: 'kit_strips', colors: [A, A, B], params: {lines: 8, vertical: 0, mode: 0, width: 1.6}},
    {name: 'block2', fx: 'kit_strips', colors: [B, B, A], params: {lines: 12, vertical: 0, mode: 0, width: 1.6}},
    {name: 'block1', fx: 'sheen', colors: [A, B, lift(A, .3)], params: {scale: 1.6, tint: .8, speed: 1.4}, intensity: 1.4},
    {name: 'wall4', fx: 'kit_blinder', colors: [lift(A, .85), lift(A, .25), dim(A, .45)], params: {cols: 0, rows: 6, size: .8, mode: 1}},
    {name: 'ledge1', fx: 'keylight', colors: [lift(P[0], .25), lift(P[1], .5), P[2]], intensity: 1.2},
    {name: 'ledge2', fx: 'keylight', colors: [lift(P[1], .25), lift(P[2], .5), P[0]], intensity: 1.2},
    {name: 'top1', fx: 'lamp', colors: [A, lift(A, .5), B]},
    {name: 'top2', fx: 'lamp', colors: [B, lift(B, .5), A]},
    {name: 'seat2', fx: 'ripples', colors: P, params: {speed: 1, rings: 3}},
  ].map(o => ({...o, id: 'obj:' + o.name, on: [o.name], solo: true}))

  const lookCues = looks.flatMap(l => l.cues.map((c, k) => ({...c, id: `${l.name}:${k}`})))
  const cues = [...lookCues, ...accents, ...hero, ...objects]

  // One call site per effect: the strongest of its playing cues is drawn. The shader is one big function whose D3D
  // compile grows faster than its size (50 call sites took 33 s cold, these 37 take 24 s; Edge caches it after the
  // first load, and it's the same shader for every song). No look uses an effect twice and the moments each have
  // their own; when the next look shares an effect with the current one, the director crossfades quickly.
  const slots = Object.fromEntries([...new Set(cues.map(c => c.fx))].map(fx => [fx, 1]))

  const recipe = {title: 'Live', text, laserText: text, seed: hashText(text + '|' + colors.join()), duration: null, colors: P, slots, cues}
  const K = useKits(['strips', 'chrome-hero', 'blinder', 'laser-type', 'prism'], {layout, recipe})
  const show = compose({recipe: {...recipe, cues: K.prepare(cues)}, music, features, layout, fx: K.fx})

  const byId = Object.fromEntries(show.cues.map(c => [c.id, c]))
  // a look that comes back in a very long song comes back in other colours: its cues' three colours turn one step
  const recolor = ids => {
    for (const id of ids) {
      const k = show.cues.indexOf(byId[id]), cc = show.uniforms.cc.value
      if (k < 0) continue
      const [a, b, c] = [cc[k * 3].clone(), cc[k * 3 + 1].clone(), cc[k * 3 + 2].clone()]
      cc[k * 3].copy(b); cc[k * 3 + 1].copy(c); cc[k * 3 + 2].copy(a)
    }
  }
  const director = makeDirector({music, cues: byId, plan: {
    seed: recipe.seed,
    looks: looks.map(l => ({name: l.name, kind: l.kind, also: l.also, beat: !!l.beat, kicks: !!l.kicks, ids: l.cues.map((_, k) => `${l.name}:${k}`)})),
    accents: {sign: 'sign', laser: laserOk ? 'laser' : null, scan: 'scan', shock: 'shock', shatter: 'shatter', blackout: 'blackout'},
    hero: hero.map(c => c.id),
    objects: objects.map(o => ({name: o.name, ids: [o.id]})),
    recolor,
  }})

  // The director and the cues run on their own clock that only moves forward: the music is live, so a seek or a
  // restart on the bench must not send the cues it scheduled into the future (the room would go dark).
  let clock = null, last = null
  return {
    title: 'Live', duration: null, seed: show.seed, text, colors,
    uniforms: {...show.uniforms, ...K.uniforms},
    frame(args) {
      clock = clock === null ? args.seconds : clock + Math.max(0, args.seconds - last)
      last = args.seconds
      director.update(clock)
      K.frame(clock, args.uniforms)
      return show.frame({...args, seconds: clock})
    },
    shader: show.shader,
    director, music,
  }
}
