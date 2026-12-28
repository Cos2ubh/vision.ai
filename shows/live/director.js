// The live director: decides, while the music plays, what the room does next. It reads the live drivers
// (effects/core.js liveDrivers) and moves the show's cues (their from / to / fades / intensity), nothing else.
//   - sections from the loudness, with hysteresis: calm, build (a steady climb), drop (a jump, or loud and staying loud)
//   - a look plays for 20-40 s, or until the section changes, then the next one; never the same look twice in a song
//     (only a long song runs out of looks; then the fitting look seen longest ago comes back in other colours)
//   - a sudden silence blacks the room out; if the sound slams back in, that's a drop
//   - a drop: a shockwave out of the hero or the room shattering (in turn), the title sign buzzing back on
//   - the hero solo: 20 s of the hero alone, in the first calm stretch after ~60 s of music, or at 120 s whatever
//     the music does
//   - object solos: at calm moments, two or three surfaces in turn, 5 s each, the rest black
//   - looks that ride the beat grid only while the listener is sure of the tempo; looks that live on big kicks only
//     while big kicks are coming
// Pure and deterministic (no clock of its own, no Math.random): the same music gives the same show.

const ema = (v, x, dt, tau) => v + (x - v) * (1 - Math.exp(-dt / tau))
export function rng(seed) {                         // mulberry32
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ a >>> 15, 1 | a)
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t
    return ((t ^ t >>> 14) >>> 0) / 4294967296
  }
}
export const hashText = s => [...String(s)].reduce((h, c) => Math.imul(h ^ c.codePointAt(0), 16777619) >>> 0, 2166136261)

const OFF = 1e9                                      // a cue parked off: from = to = OFF

// Where a level stands in the song so far (0 = its quietest, 1 = its loudest), older music counting less: songs
// differ a lot in how loud their verses are next to their choruses, so the sections are read against the song itself.
function songRank(bins = 40, tau = 150) {
  const h = new Float64Array(bins)
  let total = 0, secs = 0
  return {
    add(v, dt) {
      const k = Math.exp(-dt / tau)
      for (let i = 0; i < bins; i++) h[i] *= k
      total = total * k + dt; secs += dt
      h[Math.min(bins - 1, Math.max(0, Math.floor(v * bins)))] += dt
    },
    rank(v) {
      const j = Math.min(bins - 1, Math.max(0, Math.floor(v * bins)))
      let below = 0
      for (let i = 0; i < j; i++) below += h[i]
      return total ? (below + h[j] / 2) / total : .5
    },
    seconds: () => secs,
    clear() { h.fill(0); total = 0; secs = 0 },
  }
}

// cues: id -> the playing cue (compose's cues; an id missing from the room is simply skipped)
// plan: {looks: [{name, kind, also, beat, kicks, ids}], accents: {sign, laser, scan, shock, shatter, blackout},
//        hero: [ids], objects: [{name, ids}], seed}
export function makeDirector({music, cues, plan, log = () => {}}) {
  const R = rng(plan.seed ?? 1)
  const has = id => !!cues[id]
  const looks = plan.looks.map((l, i) => ({...l, i, ids: l.ids.filter(has)})).filter(l => l.ids.length)
  const A = plan.accents
  const heroIds = plan.hero.filter(has)
  const objects = plan.objects.map(o => ({...o, ids: o.ids.filter(has)})).filter(o => o.ids.length)
  const fxOf = l => new Set(l.ids.map(id => cues[id].fx))

  for (const c of Object.values(cues)) { c.from = OFF; c.to = OFF }   // everything starts parked
  const on = (id, t, {fadeIn = 1, to = Infinity, fadeOut = 1, intensity} = {}) => {
    const c = cues[id]
    if (!c) return
    c.from = t; c.to = to; c.fadeIn = fadeIn; c.fadeOut = fadeOut
    if (intensity !== undefined) c.intensity = intensity
  }
  const off = (id, t, fade = 1) => {
    const c = cues[id]
    if (!c || c.to <= t || c.from >= OFF) return
    if (c.from > t) { c.from = OFF; c.to = OFF; return }   // not started yet
    c.to = t + fade; c.fadeOut = fade
  }
  const playing = (id, t) => { const c = cues[id]; return !!c && c.from <= t && c.to > t }

  // ---- state ----
  let simT = null
  let bigS = 0, bigL = 0, ePk = 0, eF = 0, eS = 0, eL = 0, eM = 0, eA = 0, e1 = 0, eLm = 0, confS = 0, quiet = 99, loud = 0, rank = .5
  const ranks = songRank()
  const hist = [], mhist = []                        // eS and e1 every .25 s, the last 8 s
  let histT = 0
  let song = false, songT = 0, songs = 0
  let sec = 'calm', secT = 0, lastDrop = -99, drops = 0, calmAt = -99
  let toBuild = 0, toCalm = 0, sustain = 0, jumping = 0
  let look = null, lookFor = null, lookT = 0, lookLen = 30, prevLook = null
  const used = new Map()                             // look index -> when it last started
  let solo = null, heroDone = false, heroEnd = -99, pendingDrop = false
  let objOrder = [], objNext = 0, lastObjRun = -99, runs = 0
  let black = false, blackT = 0, back = 0, backT = -99
  let lastSign = -99, laserDone = false
  const events = []                                  // for checks and the report: [t, what]
  const note = (t, what) => { events.push([+t.toFixed(2), what]); if (events.length > 400) events.shift(); log(t, what) }

  function startSong(t) {
    song = true; songT = 0; songs++
    sec = 'calm'; secT = t; lastDrop = -99; drops = 0; toBuild = toCalm = sustain = 0; ranks.clear()
    used.clear(); look = null; lookFor = null; prevLook = null
    for (const l of looks) l.again = 0
    solo = null; heroDone = false; heroEnd = -99; pendingDrop = false
    objOrder = shuffle(objects.map((_, i) => i)); objNext = 0; lastObjRun = t; runs = 0
    lastSign = -99; laserDone = false
    black = false; off(A.blackout, t, .6)
    note(t, 'song starts')
    on(A.scan, t, {fadeIn: .05, to: t + 7, fadeOut: 1.5})
    sign(t + .8, 11)
    switchLook(t, 'calm', 2)
  }
  function endSong(t) {
    song = false
    for (const id of Object.keys(cues)) off(id, t, 1.5)
    solo = null
    note(t, 'song ends')
    on(A.blackout, t + 1.5, {fadeIn: 1.5, intensity: 0})
  }
  function shuffle(a) {
    for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(R() * (i + 1)); [a[i], a[j]] = [a[j], a[i]] }
    return a
  }
  function sign(t, seconds) {
    if (!A.sign || !has(A.sign)) return
    on(A.sign, t, {fadeIn: .05, to: t + seconds, fadeOut: 2})
    lastSign = t
  }

  // ---- looks ----
  const fits = (l, kind) => l.kind === kind || (l.also ?? []).includes(kind)
  function pick(kind) {
    const beatOk = confS > .55, kicksOk = bigS > .06 || bigL > .06
    const ok = l => l !== look && (!l.beat || beatOk) && (!l.kicks || kicksOk)
    const fresh = l => !used.has(l.i)
    const near = {calm: ['build'], build: ['calm', 'drop'], drop: ['build']}[kind]
    let pool = looks.filter(l => ok(l) && fresh(l) && fits(l, kind))
    if (!pool.length) pool = looks.filter(l => ok(l) && fresh(l) && near.some(k => fits(l, k)))
    if (!pool.length) {                              // a long song: the fitting look seen longest ago comes back, recoloured
      const old = looks.filter(l => ok(l) && l !== prevLook && fits(l, kind)).sort((a, b) => used.get(a.i) - used.get(b.i))
      if (old.length) { plan.recolor?.(old[0].ids); old[0].again = (old[0].again ?? 0) + 1 }
      pool = old.slice(0, 1)
    }
    if (!pool.length) pool = looks.filter(l => ok(l) && fresh(l))
    if (!pool.length) return null
    // rather not follow a look with one that shares an effect (an effect has one slot: they can't crossfade)
    const cur = look ? fxOf(look) : new Set()
    const clean = pool.filter(l => ![...fxOf(l)].some(f => cur.has(f)))
    const from = clean.length ? clean : pool
    return from[Math.floor(R() * from.length)]
  }
  function switchLook(t, kind, fade) {
    const next = pick(kind)
    if (!next) return
    if (look && [...fxOf(next)].some(f => fxOf(look).has(f))) fade = Math.min(fade, .3)   // a shared effect: swap quickly
    if (look) for (const id of look.ids) off(id, t, Math.max(.12, fade))
    prevLook = look
    look = next; lookFor = kind; lookT = t; lookLen = 20 + 20 * R()
    used.set(next.i, t)
    for (const id of next.ids) on(id, t, {fadeIn: fade})
    note(t, `look ${next.name} (${kind})${used.size > 1 && next.again ? ' again, recoloured' : ''}`)
  }

  // ---- solos ----
  function heroSolo(t) {
    solo = {kind: 'hero', end: t + 20}
    heroIds.forEach((id, i) => on(id, t, {fadeIn: i ? 2 : 1, to: t + 20, fadeOut: .4}))
    note(t, 'hero solo')
  }
  function objectRun(t) {
    const n = Math.min(objects.length, 2 + Math.floor(R() * 2))
    if (!n) return
    const run = []
    let prevFx = null
    for (let k = 0; k < n; k++) {
      if (objNext >= objOrder.length) { objOrder = shuffle(objects.map((_, i) => i)); objNext = 0 }
      let j = objNext
      // two solos of the same effect back to back would share a slot through the handover: take the next one
      for (let tries = 0; tries < objOrder.length; tries++) {
        const fx = cues[objects[objOrder[j]].ids[0]].fx
        if (fx !== prevFx || objOrder.length === 1) break
        j = (j + 1) % objOrder.length
      }
      ;[objOrder[objNext], objOrder[j]] = [objOrder[j], objOrder[objNext]]
      const o = objects[objOrder[objNext++]]
      prevFx = cues[o.ids[0]].fx
      for (const id of o.ids) on(id, t + 5 * k, {fadeIn: .25, to: t + 5 * (k + 1), fadeOut: .25})
      run.push(o)
    }
    solo = {kind: 'objects', end: t + 5 * n, run}
    lastObjRun = t; runs++
    note(t, 'object solos ' + run.map(o => o.name).join(', '))
  }
  function cutSolo(t) {
    if (!solo || solo.kind !== 'objects') return
    for (const o of solo.run) for (const id of o.ids) off(id, t, .15)
    solo = null
  }

  // ---- a drop ----
  function drop(t, why, hit = true) {
    const was = sec
    sec = 'drop'; secT = t; lastDrop = t; toCalm = 0
    if (solo?.kind === 'hero') { pendingDrop = true; note(t, `drop (${why}) under the hero solo`); return }
    cutSolo(t)
    if (hit) accent(t)
    note(t, `drop (${why}) after ${was}`)
    if (was !== 'drop' || t - lookT > 10) switchLook(t, 'drop', .12)
    if (A.laser && playing(A.laser, t)) off(A.laser, t, .5)
  }
  function accent(t) {
    const id = drops++ % 2 === 0 ? A.shock : A.shatter
    on(has(id) ? id : A.shock, t, {fadeIn: .02, to: t + 3, fadeOut: .5})
    if (t - lastSign > 25) sign(t + .2, 8)
  }

  // ---- one step of the music ----
  function step(t, dt) {
    const m = music.at(t)
    const e = m.energy
    const present = m.fresh > .3 && m.rms > 1e-4
    // the loudness envelope: quick to rise, slow to fall, so a drop that pumps with the kick still reads as loud
    ePk = ema(ePk, e, dt, e > ePk ? .03 : .5)
    eF = ema(eF, ePk, dt, .15); eS = ema(eS, ePk, dt, 1.2); eL = ema(eL, ePk, dt, 10); eM = ema(eM, ePk, dt, 3)
    // and the mean loudness, for jumps: a drop's mean is far above the seconds before it, even when the build pumped
    eA = ema(eA, e, dt, .15); e1 = ema(e1, e, dt, 1); eLm = ema(eLm, e, dt, 10)
    confS = ema(confS, m.conf ?? 0, dt, 1.5)
    bigS = ema(bigS, m.big > .5 ? 1 : 0, dt, 4); bigL = ema(bigL, m.big > .5 ? 1 : 0, dt, 20)   // how much of the time a strong kick rings
    if (t - histT >= .25) { histT = t; hist.push(eS); mhist.push(e1); if (hist.length > 32) { hist.shift(); mhist.shift() } }
    const dropout = !present || e < Math.max(.04, .18 * eL)
    quiet = dropout ? quiet + dt : 0
    loud = present && e > Math.max(.06, .25 * eL) ? loud + dt : 0

    if (!song) {
      if (present && loud > .2) { eS = eL = Math.max(eS, e); startSong(t) }
      else {                                         // waiting: the hero breathes softly in the dark
        const c = cues[A.blackout]
        if (c) { if (c.from >= OFF) on(A.blackout, t, {fadeIn: 1.5}); c.intensity = Math.min(.3, c.intensity + dt * .2) }
        return
      }
    }
    songT += dt
    if (quiet > 4) { endSong(t); return }

    // a sudden silence: black; the hero comes back as an ember if it lasts
    if (!black && quiet > (t - backT < 3 ? .45 : .18) && eS > .2) {
      black = true; blackT = t; back = 0
      on(A.blackout, t, {fadeIn: .04, intensity: 0})
      note(t, 'blackout')
    }
    if (black) {
      const c = cues[A.blackout]
      if (c && t - blackT > 1.2) c.intensity = Math.min(.35, c.intensity + dt * .35)
      back = loud > 0 ? back + dt : 0
      if (back >= .05 && t - blackT > .12) {
        black = false; backT = t
        off(A.blackout, t, .06)
        lookT += t - blackT                          // the silence doesn't count toward the look's time
        note(t, 'sound back')
        if (e > .6 && t - blackT >= .35 && t - lastDrop > 8 && solo?.kind !== 'hero') drop(t, 'after a stop')
      }
      if (black) return
    }

    // sections, read against the song so far (the first 40 s against fixed levels), with hysteresis:
    // drop = a jump, or the song's loud part (top quarter) holding; calm = its lower half; build = a steady climb
    ranks.add(eM, dt)
    const known = ranks.seconds() > 40
    rank = known ? ranks.rank(eM) : eM < .5 ? .25 : eM > .78 ? .85 : .55
    const inSec = t - secT
    const slope = hist.length > 16 ? (eS - hist[hist.length - 17]) / 4 : 0
    const dip = hist.length > 12 ? Math.min(...hist.slice(-12)) : 0   // the lowest it went in the last 3 s
    const low8 = hist.length ? Math.min(...hist.slice(-32)) : 0
    const before = mhist.length > 12 ? Math.min(...mhist.slice(-12)) : eLm   // the quietest second of the last 3 s
    jumping = eA > .65 && eA - before > .3 && eA - eLm > .05 ? jumping + dt : 0                     // and it holds
    if (jumping > .12 && songT > 20 && t - lastDrop > 12 && (sec !== 'drop' || dip < .5)) { jumping = 0; drop(t, 'jump') }
    else if (sec !== 'drop') {
      sustain = rank > .75 && eM > .55 ? sustain + dt : 0
      if (sustain > 3 && inSec > 4 && known) { sustain = 0; drop(t, 'lift', eS - low8 > .2) }
    }
    if (sec === 'calm') {
      toBuild = inSec > 6 && slope > .025 && rank > .25 && rank < .8 && eS > .25 ? toBuild + dt : 0
      if (toBuild > 2) { sec = 'build'; secT = t; toBuild = 0; note(t, 'build') }
    } else if (sec === 'build') {
      toCalm = (slope < -.02 && rank < .45) || inSec > 40 ? toCalm + dt : 0
      if (toCalm > 2) { sec = 'calm'; secT = t; toCalm = 0; note(t, 'calm (the build fell away)') }
    } else if (sec === 'drop') {
      toCalm = inSec > 12 && (rank < .45 || eS < .4) ? toCalm + dt : 0
      if (toCalm > 3) { sec = 'calm'; secT = t; calmAt = t + 2.5; toCalm = 0; note(t, 'calm') }   // (the look follows in 2.5 s: a drop may be next)
    }

    // solos
    if (solo && t >= solo.end) {
      const was = solo.kind
      solo = null
      if (was === 'hero') {
        heroDone = true; heroEnd = t
        note(t, 'hero solo ends')
        if (pendingDrop || sec === 'drop') { pendingDrop = false; accent(t); switchLook(t, 'drop', .12) }
        else switchLook(t, sec, 1.5)
      }
    }
    if (!solo && !heroDone && heroIds.length && ((songT >= 60 && sec === 'calm' && t - secT >= 1.5) || songT >= 120)) heroSolo(t)
    if (!solo && sec === 'calm' && t - secT > 4 && songT > 25 && rank < .55 && t - lastObjRun > 50 && runs < 3 && t - heroEnd > 15 && objects.length &&
        !(!heroDone && songT > 50 && songT < 60)) objectRun(t)
    if (solo?.kind === 'objects' && sec !== 'calm') cutSolo(t)
    if (solo) return

    // the title on a long calm stretch, and drawn by the laser over the first build
    if (sec === 'calm' && t - lastSign > 70 && t - secT > 3) sign(t, 9)
    if (sec === 'build' && !laserDone && A.laser && has(A.laser)) { laserDone = true; on(A.laser, t, {fadeIn: .1, to: t + 14, fadeOut: 1.5}) }

    // looks: follow the section, rotate every 20-40 s
    if (!look || (lookFor !== sec && !fits(look, sec) && t >= calmAt)) switchLook(t, sec, sec === 'drop' ? .12 : sec === 'build' ? 1.5 : 3)
    else if (t - lookT >= lookLen) switchLook(t, sec, sec === 'drop' ? .6 : 2.5)
  }

  return {
    // advance to show time t (sub-stepping big jumps, e.g. a headless preview that renders a few moments)
    update(t) {
      if (simT === null || t < simT - 1) simT = t
      while (t - simT > .1) { simT += 1 / 30; step(simT, 1 / 30) }
      if (t > simT) { step(t, t - simT); simT = t }
    },
    state: () => ({bigS, song, songT, sec, look: look?.name ?? null, solo: solo?.kind ?? null, black, heroDone, eS, eL, eM, rank, confS, songs}),
    events,
  }
}
