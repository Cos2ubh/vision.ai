// The launcher page: lists the shows and follows the launcher's state twice a second. The list is
// rebuilt whenever anything in shows/ or the scan changes on disk. YouTube shows play right here,
// through YouTube's IFrame Player API, and this page reports the song's clock to the launcher.
// The setlist, the show that is ready to start and the setup check live in the launcher; this page
// shows them and edits them.
const $ = s => document.querySelector(s)
const list = $('#list'), statusEl = $('#status')
const line = d => '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="' + d + '"/></svg>'
const ICON = {
  play: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M8 5.2v13.6c0 .8.9 1.3 1.6.9l10.6-6.8a1 1 0 0 0 0-1.8L9.6 4.3C8.9 3.9 8 4.4 8 5.2Z"/></svg>',
  pause: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect fill="currentColor" x="6" y="4.5" width="4.2" height="15" rx="1.3"/><rect fill="currentColor" x="13.8" y="4.5" width="4.2" height="15" rx="1.3"/></svg>',
  queue: line('M4 6.5h11M4 12h11M4 17.5h6M17.5 13.5v7M14 17h7'),
  up: line('M7 14.5l5-5 5 5'), down: line('M7 9.5l5 5 5-5'), remove: line('M7.5 7.5l9 9M16.5 7.5l-9 9'), chev: line('M9.5 7l5 5-5 5'),
}
const SCENE_NAMES = {breakdn: 'breakdown', machinegun: 'machine gun', rampage2: 'rampage again'}
let lib = null, state = {phase: 'idle'}, version = null, offline = false, busy = false, ui = null
let edits = 0, inflight = 0, picked = null, notice = null, noticeTimer = 0, undo = null, undoTimer = 0
const rows = new Map(), chips = new Map(), fixing = new Map(), drawn = {setlist: '', checks: ''}

// ---------- YouTube in this page ----------
// The launcher asks the page that pressed Play to host the player (state.player). That page shows the
// video, reports its clock about 4 times a second, and the projector show follows it.
const client = crypto.randomUUID?.() ?? String(Math.random()).slice(2)
const stage = $('#stage'), video = $('#video')
const yt = {api: null, player: null, videoId: null, seq: -1, rseq: 0, lastT: -1, lastState: null, moved: 0, error: null}
const embedded = show => show?.music.source === 'youtube' && show.music.player !== 'chrome'
function loadApi() {
  yt.api ??= new Promise(done => {
    window.onYouTubeIframeAPIReady = () => done(window.YT)
    document.head.append(Object.assign(document.createElement('script'), {src: 'https://www.youtube.com/iframe_api'}))
  })
  return yt.api
}
function dropPlayer() {
  try { yt.player?.destroy() } catch {}
  Object.assign(yt, {player: null, videoId: null})
  video.replaceChildren()
  stage.hidden = true
}
async function playerFor(videoId, volume) {
  if (yt.player && yt.videoId === videoId) return yt.player
  dropPlayer()
  const YTA = await loadApi()
  const mount = document.createElement('div')
  video.replaceChildren(mount)
  stage.hidden = false
  Object.assign(yt, {videoId, error: null})
  yt.player = await new Promise(done => {
    const p = new YTA.Player(mount, {videoId, width: 356, height: 200, playerVars: {playsinline: 1, rel: 0, origin: location.origin},
      events: {onReady: () => { p.unMute(); p.setVolume(Math.round(volume * 100)); done(p) }, onError: e => { yt.error = e.data }}})
  })
  return yt.player
}
let applying = Promise.resolve()
function applyPlayer(cmd) {
  if (!cmd || cmd.host !== client) { if (yt.player) dropPlayer(); yt.seq = cmd?.seq ?? -1; return }
  if (cmd.seq === yt.seq) return
  yt.seq = cmd.seq
  applying = applying.then(async () => {
    if (cmd.want === 'stop') return dropPlayer()
    const p = await playerFor(cmd.videoId, cmd.volume)
    if (cmd.want === 'play') { if (cmd.from != null) p.seekTo(cmd.from, true); p.playVideo() }
    else if (cmd.want === 'pause') p.pauseVideo()
  }).catch(error => console.warn(error))
}
setInterval(() => {                     // the song's clock, for the launcher to keep the show on
  const p = yt.player
  if (!p?.getCurrentTime) return
  const t = p.getCurrentTime(), s = p.getPlayerState(), now = performance.now()
  if (t !== yt.lastT || s !== yt.lastState) Object.assign(yt, {moved: now, lastT: t, lastState: s})
  const stalled = s === 1 && now - yt.moved > 700          // "playing" but the clock stands still: an ad or a stall
  fetch('/api/yt', {method: 'POST', headers: {'X-Shows': '1', 'Content-Type': 'application/json'},
    body: JSON.stringify({client, seq: ++yt.rseq, t, state: s, stalled, error: yt.error})}).catch(() => {})
}, 250)

const clock = s => s == null || !isFinite(s) ? '–:––' : Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0')
const hhmm = at => new Date(at).toTimeString().slice(0, 5)
const plural = (n, word) => n + ' ' + word + (n === 1 ? '' : 's')
const musicLabel = m => m.source === 'youtube' ? 'YouTube' + (m.by ? ' · ' + m.by : '')
  : m.source === 'generated' ? 'Built-in music' : m.source === 'track' ? 'Your track' : 'Silent'
function sceneAt(show, t) {
  if (t == null) return ''
  if (show.solo && t >= show.solo[0] && t < show.solo[1]) return 'hero solo'
  const s = show.scenes.find(x => t >= x.from && t < x.to)
  return s ? SCENE_NAMES[s.name] ?? s.name : ''
}
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e }
function iconButton(cls, icon, label, onClick) {
  const b = el('button', cls)
  b.type = 'button'
  b.innerHTML = icon
  b.title = label
  b.setAttribute('aria-label', label)
  b.addEventListener('click', onClick)
  return b
}

async function api(path, body) {
  const res = await fetch(path, body === undefined ? {} : {method: 'POST', body: JSON.stringify(body),
    headers: {'X-Shows': '1', 'Content-Type': 'application/json'}})
  const json = await res.json().catch(() => ({}))
  if (!res.ok) throw Error(json.error || res.statusText)
  return json
}
// Every edit returns the launcher's new state. A poll that was already under way when an edit started
// is dropped, so it can't put back what the edit just changed. Without `what`, a refusal stays quiet.
async function post(path, body, what) {
  const mine = ++edits
  inflight++
  try {
    const next = await api(path, body)
    if (mine === edits) { state = next; applyPlayer(next.player) }
    return true
  } catch (error) { if (what) flash('Could not ' + what + ': ' + error.message); else console.info(path, error.message); return false }
  finally { inflight--; paint() }
}
function flash(text) {
  notice = text
  clearTimeout(noticeTimer)
  noticeTimer = setTimeout(() => { notice = null; paint() }, 6000)
}

function build() {
  list.replaceChildren()
  rows.clear()
  for (const show of lib.shows) {
    const li = el('li', 'show')
    show.colors.forEach((c, i) => li.style.setProperty('--c' + (i + 1), c))
    const poster = el('button', 'poster')            // the keyboard way to "get this show ready"
    poster.type = 'button'
    poster.setAttribute('aria-label', 'Get ' + show.title + ' ready')
    poster.append(el('b', null, show.glyph || show.title[0]))
    const info = el('div', 'info')
    const h2 = el('h2', null, show.title)
    if (show.subtitle) h2.append(el('small', null, show.subtitle))
    const meta = el('p', 'meta', [clock(Math.round(show.duration)), musicLabel(show.music), show.quick ? 'Quick show' : null].filter(Boolean).join('  ·  '))
    const badge = el('span', 'badge')
    badge.hidden = true
    meta.append(badge)
    info.append(h2, meta)
    if (show.tagline) info.append(el('p', 'tag', show.tagline))
    if (show.missing.length) info.append(el('p', 'missing', 'Needs ' + show.missing.join(', ') + ' on this computer'))
    const now = el('div', 'now'), bar = el('div', 'bar'), fill = el('i'), times = el('div', 'clock')
    const pos = el('span'), scene = el('em'), end = el('span', null, clock(Math.round(show.duration)))
    bar.append(fill)
    times.append(pos, scene, end)
    now.append(bar, times)
    info.append(now)
    const add = iconButton('add', ICON.queue, 'Add ' + show.title + ' to the setlist', () => queue(show.id))
    const button = el('button', 'pp')
    button.type = 'button'
    button.disabled = show.missing.length > 0
    button.addEventListener('click', () => toggle(show.id))
    const acts = el('div', 'acts')
    acts.append(add, button)
    acts.addEventListener('click', event => event.stopPropagation())   // its buttons don't pick the card
    li.append(poster, info, acts)
    li.addEventListener('click', () => prepare(show.id))
    list.append(li)
    rows.set(show.id, {li, fill, pos, scene, button, show, add, badge})
  }
  drawn.setlist = ''
  const s = lib.scan, scan = $('#scan')
  scan.classList.toggle('bad', !s.approved || !s.texture)
  scan.lastElementChild.textContent = !s.approved ? 'No approved scan' : !s.texture ? 'Scan ' + s.series + ' · no room texture'
    : 'Scan ' + s.series + '  ·  ' + s.objects + ' objects'
  $('#synced').textContent = 'Synced with shows/ at ' + new Date().toTimeString().slice(0, 5)
  // songs from the playlist that don't have a show yet
  const inbox = $('#inbox'), ilist = $('#inbox-list'), pl = lib.playlist
  ilist.replaceChildren()
  chips.clear()
  inbox.hidden = !pl
  if (pl) {
    $('#pl-name').textContent = pl.name || 'Claude'
    $('#inbox-hint').textContent = !pl.found
      ? 'Make a playlist called "Claude" on YouTube or YouTube Music and add songs. They show up here, and each one becomes a show.'
      : !lib.inbox.length ? 'Every song in the playlist has its show. Add more and they show up here.'
      : 'Waiting for their show. Each song is first listened to silently, so its show can follow the beats.'
    for (const song of lib.inbox) {
      const li = el('li', 'song'), info = el('div'), chip = el('span', 'chip')
      info.append(el('b', null, song.title), el('small', null, [song.artist, song.seconds ? clock(song.seconds) : null].filter(Boolean).join('  ·  ')))
      li.append(el('div', 'tile', (song.title || '?').trim()[0]?.toUpperCase() ?? '?'), info, chip)
      ilist.append(li)
      chips.set(song.videoId, {chip, song})
    }
  }
}

function paint() {
  if (!lib) return
  const current = lib.shows.find(s => s.id === state.id)
  const setlist = state.setlist ?? [], on = ['starting', 'playing', 'paused'].includes(state.phase)
  if (picked === state.id && on) picked = null
  for (const [id, r] of rows) {
    const mine = id === state.id && state.phase !== 'idle'
    const phase = mine ? state.phase : 'idle'
    r.li.className = 'show' + (mine ? ' current ' + phase : '') + (id === picked ? ' picked' : '')
    const showPause = phase === 'playing'
    r.button.innerHTML = showPause ? ICON.pause : ICON.play
    r.button.setAttribute('aria-label', (showPause ? 'Pause ' : 'Play ') + r.show.title)
    if (mine && state.time != null && r.show.duration) {
      r.fill.style.width = Math.min(100, state.time / r.show.duration * 100) + '%'
      r.pos.textContent = clock(state.time)
      r.scene.textContent = sceneAt(r.show, state.time)
    } else if (!mine || phase === 'starting') {
      r.fill.style.width = '0%'
      r.pos.textContent = phase === 'starting' ? '' : clock(0)
      r.scene.textContent = ''
    }
    // in the setlist: the add button shows its place in the queue, and takes it out again
    const at = setlist.indexOf(id), html = at < 0 ? ICON.queue : String(at + 1)
    if (r.add.dataset.html !== html) { r.add.innerHTML = html; r.add.dataset.html = html }
    r.add.classList.toggle('on', at >= 0)
    const label = at < 0 ? 'Add ' + r.show.title + ' to the setlist' : 'Take ' + r.show.title + ' out of the setlist (number ' + (at + 1) + ')'
    r.add.setAttribute('aria-label', label)
    r.add.title = label
    const badge = mine && on ? '' : state.preparing?.id === id ? 'Getting ready…' : state.ready?.id === id ? 'Ready' : ''
    r.badge.hidden = !badge
    r.badge.textContent = badge
    r.badge.className = 'badge ' + (badge === 'Ready' ? 'ready' : 'busy')
  }
  // ambient glow follows the current show
  if (current && ['playing', 'paused', 'starting'].includes(state.phase)) {
    current.colors.forEach((c, i) => document.body.style.setProperty('--c' + (i + 1), c))
    document.body.dataset.live = ''
  } else delete document.body.dataset.live
  $('#stage-title').textContent = current?.title ?? ''
  // one calm line of status
  let text = 'Pick a show. It plays on the projector.', cls = ''
  if (offline) { text = 'The launcher isn\'t running. Start it with Shows.cmd or npm run shows.'; cls = 'error' }
  else if (state.phase === 'starting') text = state.step || 'Getting ready'
  else if (state.phase === 'error') { text = (current ? current.title + ': ' : '') + state.error; cls = 'error' }
  else if (state.phase === 'playing') text = state.step || current.title + ' is playing on the projector'
  else if (state.phase === 'paused') text = current.title + ' is paused'
  else if (state.phase === 'ended') text = current.title + ' finished. Play it again or pick another.'
  if (state.warn && ['playing', 'paused'].includes(state.phase)) { text = state.warn; cls = 'warn' }
  if (state.warm && ['idle', 'ended'].includes(state.phase))
    text = 'Getting ' + state.warm.title + ' ready so it starts instantly (' + state.warm.left + ' left). You can press Play any time.'
  if (notice && !offline) { text = notice; cls = 'error' }
  statusEl.className = 'status ' + cls
  statusEl.replaceChildren(document.createTextNode(text))
  if (state.phase === 'starting') statusEl.append(el('span', 'dots'))
  for (const r of rows.values()) r.button.disabled = r.add.disabled = offline || r.show.missing.length > 0
  for (const [id, {chip, song}] of chips) {
    const busy = state.job?.kind === 'analyse' && state.job.videoId === id
    chip.className = 'chip' + (busy ? ' busy' : song.analysed ? ' ready' : '')
    chip.textContent = busy ? 'Listening…' : song.analysed ? 'Ready for its show' : 'Waiting'
  }
  drawSetlist()
  drawChecks()
}

// ---------- the setlist ----------
// The launcher plays the next one itself when a show ends; this page only edits the queue.
function drawSetlist() {
  const ids = state.setlist ?? [], ph = state.phase
  if (ids.length) undo = null
  const go = ['playing', 'paused'].includes(ph) ? 'Play next now' : ['idle', 'ended', 'error'].includes(ph) ? 'Start' : ''
  const key = JSON.stringify([ids, state.ready?.id, go, !!undo, offline, version])
  if (key === drawn.setlist) return
  drawn.setlist = key
  const box = $('#setlist'), ol = $('#sl-list'), next = $('#sl-next'), clear = $('#sl-clear')
  const titleOf = id => lib.shows.find(s => s.id === id)?.title ?? id
  const f = document.activeElement, item = ol.contains(f) && f.closest('li')     // keep the keyboard where it was
  const had = item && {id: item.dataset.id, kind: f.classList[1], i: [...ol.children].indexOf(item)}
  box.hidden = !ids.length && !undo
  $('#sl-h').textContent = ids.length || !undo ? 'Setlist' : 'Setlist cleared'
  $('#sl-count').textContent = ids.length || ''
  next.hidden = !go || !ids.length
  next.disabled = offline
  next.textContent = go
  if (ids.length) next.setAttribute('aria-label', go + ': ' + titleOf(ids[0]))
  clear.textContent = ids.length ? 'Clear' : 'Undo'
  clear.setAttribute('aria-label', ids.length ? 'Clear the setlist' : 'Put the setlist back')
  ol.replaceChildren(...ids.map((id, i) => {
    const show = lib.shows.find(s => s.id === id), title = titleOf(id)
    const li = el('li', 'sl-item'), n = el('span', 'sl-n', String(i + 1)), name = el('span', 'sl-title')
    li.dataset.id = id
    show?.colors.forEach((c, k) => n.style.setProperty('--c' + (k + 1), c))
    name.append(el('span', null, title))
    if (i === 0) {
      const tag = el('small', null, 'Up next')
      if (state.ready?.id === id) tag.append(el('em', null, ' · ready'))
      name.append(tag)
    }
    const up = iconButton('ib up', ICON.up, 'Move ' + title + ' up', () => move(i, -1))
    const down = iconButton('ib down', ICON.down, 'Move ' + title + ' down', () => move(i, 1))
    const out = iconButton('ib x', ICON.remove, 'Take ' + title + ' out of the setlist', () => move(i, 0))
    up.classList.toggle('off', i === 0)
    down.classList.toggle('off', i === ids.length - 1)
    li.append(n, name, up, down, out)
    return li
  }))
  if (had) {                            // the same button on the same show, wherever it moved; else its neighbour
    const li = [...ol.children].find(x => x.dataset.id === had.id) ?? ol.children[Math.min(had.i, ol.children.length - 1)]
    ;(li?.querySelector('.ib.' + had.kind + ':not(.off)') ?? li?.querySelector('.ib:not(.off)') ?? (box.hidden ? null : clear))?.focus()
  }
}
function edit(ids) {
  state = {...state, setlist: ids}
  paint()
  return post('/api/setlist', {ids}, 'change the setlist')
}
function queue(id) {
  const ids = state.setlist ?? []
  edit(ids.includes(id) ? ids.filter(x => x !== id) : [...ids, id])
}
function move(i, d) {                   // d = -1 up, 1 down, 0 take it out
  const ids = [...(state.setlist ?? [])]
  if (d) [ids[i], ids[i + d]] = [ids[i + d], ids[i]]
  else ids.splice(i, 1)
  edit(ids)
}
$('#sl-clear').addEventListener('click', () => {
  const ids = state.setlist ?? []
  if (!ids.length) { const back = undo; undo = null; if (back) edit(back); return }
  undo = ids                            // "Undo" stays for a few seconds, in case it was a slip
  clearTimeout(undoTimer)
  undoTimer = setTimeout(() => { undo = null; paint() }, 8000)
  edit([])
})
$('#sl-next').addEventListener('click', () => {
  if (embedded(lib.shows.find(s => s.id === state.setlist?.[0]))) loadApi()   // inside the click, so the song may play with sound
  post('/api/skip', {client}, 'play the next show')
})

// ---------- getting a show ready: a click on its card ----------
function prepare(id) {
  const show = rows.get(id)?.show
  if (!show || show.missing.length || offline) return
  picked = id
  paint()
  const playing = id === state.id && ['starting', 'playing', 'paused'].includes(state.phase)
  if (!playing && state.ready?.id !== id && state.preparing?.id !== id) post('/api/prepare', {id})   // a nicety: no error line if refused
}

// ---------- the setup check ----------
function drawChecks() {
  const t = state.selftest, checks = t?.checks ?? [], pill = $('#check')
  const fails = checks.filter(c => c.status === 'fail').length, warns = checks.filter(c => c.status === 'warn').length
  const worst = fails || (t && !t.running && t.ok === false && !warns) ? 'fail' : warns ? 'warn' : 'ok'
  pill.className = 'pill check' + (!t ? '' : t.running ? ' running' : ' ' + worst)
  pill.disabled = offline || !!t?.running              // the label stays put; the dot pulses while it runs
  pill.title = t?.running ? 'Checking…' : 'Check that everything a show needs is working'
  for (const [id, f] of fixing) {       // "Fixing…" until that check's row changes (or a while has passed)
    const c = checks.find(x => x.id === id)
    if (!c || t.running || JSON.stringify(c) !== f.was || Date.now() - f.at > 20000) fixing.delete(id)
  }
  const key = JSON.stringify([t, [...fixing.keys()], offline])
  if (key === drawn.checks) return
  drawn.checks = key
  const box = $('#checks'), sum = $('#checks-sum')
  box.hidden = !t
  if (!t) return
  const when = t.at ? ' · checked ' + hhmm(t.at) : ''
  const words = t.running ? 'Checking your setup'
    : fails + warns ? [fails && plural(fails, 'problem'), warns && plural(warns, 'warning')].filter(Boolean).join(' and ') + when
    : worst === 'fail' ? 'The check did not finish' + when : 'All set' + when
  const textEl = el('span', null, words)
  if (t.running) textEl.append(el('span', 'dots'))
  sum.replaceChildren(el('i', 'dot ' + (t.running ? 'run' : worst)), textEl)
  if (checks.length) { const chev = el('span', 'chev'); chev.innerHTML = ICON.chev; sum.append(chev) }
  box.classList.toggle('flat', !checks.length)
  box.open = checks.length > 0 && (t.running || fails + warns > 0)   // all fine: just the one line
  $('#checks-list').replaceChildren(...checks.map(c => {
    const li = el('li', 'ck ' + c.status), text = el('div')
    text.append(el('b', null, c.label))
    if (c.detail) text.append(el('span', null, c.detail))
    if (c.status !== 'ok' && c.fix) text.append(el('p', null, c.fix))
    li.append(el('i', 'dot ' + c.status), text)
    if (c.autofix && c.status !== 'ok') {
      const b = el('button', 'ghost', fixing.has(c.id) ? 'Fixing…' : 'Fix')
      b.type = 'button'
      b.title = c.autofix
      b.setAttribute('aria-label', 'Fix ' + c.label + ': ' + c.autofix)
      b.disabled = fixing.has(c.id) || !!t.running || offline
      b.addEventListener('click', () => fix(c.id))
      li.append(b)
    }
    return li
  }))
}
$('#checks-sum').addEventListener('click', event => { if ($('#checks').classList.contains('flat')) event.preventDefault() })
$('#check').addEventListener('click', () => {
  state = {...state, selftest: {...state.selftest, running: true, checks: []}}
  paint()
  post('/api/selftest', {}, 'start the check')
})
async function fix(id) {
  fixing.set(id, {was: JSON.stringify(state.selftest?.checks?.find(c => c.id === id)), at: Date.now()})
  paint()
  if (!(await post('/api/fix', {id}, 'fix it'))) { fixing.delete(id); paint() }
}

async function toggle(id) {
  if (busy) return
  const show = lib.shows.find(s => s.id === id), mine = state.id === id
  if (embedded(show)) {                 // inside the click, so the browser lets YouTube play sound
    loadApi()
    if (mine && yt.player && state.player?.host === client) {
      if (state.phase === 'playing') yt.player.pauseVideo()
      else if (state.phase === 'paused') yt.player.playVideo()
    }
  }
  busy = true
  try {
    const playing = state.id === id && state.phase === 'playing'
    if (!playing) state = {...state, id, phase: 'starting', step: 'Getting ready', error: null}
    paint()
    state = await api(playing ? '/api/pause' : '/api/play', {id, client})
    applyPlayer(state.player)
  } catch (error) {
    state = {...state, phase: 'error', error: error.message}
  } finally { busy = false; paint() }
}

async function poll() {
  const mark = edits
  try {
    const next = await api('/api/state')
    offline = false
    if (next.version !== version) {
      lib = await api('/api/library')
      version = lib.version
      build()
    }
    if (!busy && !inflight && mark === edits) state = next
    applyPlayer(next.player)
    // new launcher code: reload, unless this page is playing the music right now
    ui ??= next.ui
    if (next.ui !== ui && !(yt.player && yt.player.getPlayerState?.() === 1)) location.reload()
  } catch { offline = true }
  if (lib) paint()
  setTimeout(poll, 500)
}

addEventListener('keydown', event => {
  if (event.code !== 'Space' || event.repeat || event.target.closest?.('button, summary')) return
  event.preventDefault()
  const id = state.id ?? lib?.shows[0]?.id
  if (id) toggle(id)
})
fetch('/api/refresh', {method: 'POST', headers: {'X-Shows': '1'}}).catch(() => {})   // look at the playlist soon
poll()
