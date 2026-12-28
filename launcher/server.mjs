// vision.ai show launcher: a local page that lists the shows in shows/ and plays one on the projector.
// Play always runs the library code on the newest approved scan. The projector window is one Edge window,
// parked fullscreen on the projector, with two tabs ("slots", see server.js): the one on screen and a
// hidden one where the next show is loaded and compiled ahead of time, with its song cued (paused, muted)
// on YouTube. Play then only switches tabs and starts the music, so it takes about a second. A setlist
// plays shows one after another, the next always ready in the hidden tab. YouTube shows play in their own
// Chrome profile (tools/yt.mjs + tools/ytsync.mjs), or in the launcher page itself through YouTube's IFrame
// Player API when a show sets music.player to something other than "chrome".
// It starts the bench server and the output Edge itself when they aren't running.
//   npm run shows   (or double-click Shows.cmd)   ->   http://127.0.0.1:8430/   (this computer only)
// SHOWS_VOLUME=0..1 sets the playback level (default 1); OUT_X is the projector's left edge if the
// browser can't read the screen layout; SHOWS_WINDOWED=1 plays in the output window wherever it is
// (no projector needed, for checks).
import http from 'node:http'
import {spawn} from 'node:child_process'
import {createHash} from 'node:crypto'
import {readFileSync, existsSync, statSync, readdirSync, mkdirSync, writeFileSync} from 'node:fs'
import {performance} from 'node:perf_hooks'
import path from 'node:path'
import {createRequire} from 'node:module'
import {root, listShows, useShow} from '../tools/use-show.mjs'
import {tabHolder, isAnalysisPage} from '../tools/yt-busy.mjs'

const require = createRequire(path.join(root, 'package.json'))
const {chromium} = require('playwright-core')
const PORT = Number(process.env.SHOWS_PORT ?? 8430), HOST = '127.0.0.1:' + PORT
const BENCH = 'http://127.0.0.1:8420', CDP = 'http://127.0.0.1:9333'       // bench server, output Edge
const YT_CDP = process.env.YT_CDP ?? 'http://127.0.0.1:9334'                    // YouTube's Chrome (Premium profile)
const VOLUME = Math.min(1, Math.max(0, Number(process.env.SHOWS_VOLUME ?? 1)))
const WINDOWED = process.env.SHOWS_WINDOWED === '1'
const here = path.join(root, 'launcher')
const YT_TOOL = path.join(root, 'tools', 'yt.mjs')
const sleep = ms => new Promise(r => setTimeout(r, ms))
const readJson = f => { try { return JSON.parse(readFileSync(f, 'utf8')) } catch { return null } }
const log = (...a) => console.log(new Date().toTimeString().slice(0, 8), ...a)
const videoIdOf = url => { try { return new URL(url).searchParams.get('v') } catch { return null } }

// ---------- the library, read live from disk ----------
function signature() {
  const files = ['scene/verification.json', 'scene/layout.json', 'show/features.js'].map(f => path.join(root, f))
  for (const id of listShows()) for (const f of readdirSync(path.join(root, 'shows', id))) files.push(path.join(root, 'shows', id, f))
  files.push(path.join(root, '.run', 'playlist.json'))
  const inboxDir = path.join(root, '.run', 'inbox')
  if (existsSync(inboxDir)) for (const v of readdirSync(inboxDir)) files.push(path.join(inboxDir, v, 'song.json'))
  const h = createHash('sha1')
  for (const f of files) { try { const s = statSync(f); h.update(f + s.size + ':' + s.mtimeMs) } catch { h.update(f) } }
  return h.digest('hex').slice(0, 12)
}
function scenesOf(score) {
  const block = score.match(/export const SCENES\s*=\s*\{([\s\S]*?)\n\}/)?.[1] ?? ''
  return [...block.matchAll(/^\s*(\w+)\s*:\s*\[\s*([\d.]+)\s*,\s*([\d.]+)\s*\]/gm)].map(m => ({name: m[1], from: +m[2], to: +m[3]}))
}
function readLibrary() {
  const scan = readJson(path.join(root, 'scene', 'verification.json')) ?? {}
  const layout = readJson(path.join(root, 'scene', 'layout.json')) ?? {surfaces: []}
  // a show is listed once its folder has index.js and card.json; a half-built or broken folder is skipped, never fatal
  const shows = listShows().filter(id => ['index.js', 'card.json'].every(f => existsSync(path.join(root, 'shows', id, f)))).map(id => { try {
    const dir = path.join(root, 'shows', id), card = readJson(path.join(dir, 'card.json')) ?? {}
    const index = readFileSync(path.join(dir, 'index.js'), 'utf8')
    const score = existsSync(path.join(dir, 'score.js')) ? readFileSync(path.join(dir, 'score.js'), 'utf8') : ''
    const imports = [...new Set([...(index + score).matchAll(/from '\.\/([^']+)'/g)].map(m => m[1]))]
    const solo = score.match(/BSOLO\s*=\s*\[\s*([\d.]+)\s*,\s*([\d.]+)\s*\]/)
    const recipe = readJson(path.join(dir, 'recipe.json'))            // quick shows built from effects/
    return {
      id, order: card.order ?? 99,
      title: index.match(/export const title\s*=\s*['"]([^'"]+)/)?.[1] ?? id,
      subtitle: card.subtitle ?? '', glyph: card.glyph ?? '', tagline: card.tagline ?? '',
      colors: card.colors ?? ['#7dd3fc', '#a78bfa', '#f472b6'],
      duration: Number((score || index).match(/DURATION\s*=\s*([\d.]+)/)?.[1]) || recipe?.duration || null,
      scenes: recipe?.sections ?? scenesOf(score), solo: solo ? [+solo[1], +solo[2]] : recipe?.solo ?? null, quick: !!card.quick,
      music: card.music ?? {source: imports.includes('track.mp3') ? 'track' : /renderAudio/.test(index) ? 'generated' : 'silent'},
      missing: imports.filter(f => f !== 'features.js' && !existsSync(path.join(dir, f))),
    }
  } catch (error) { log('skipping show ' + id + ': ' + error.message); return null } })
    .filter(Boolean).sort((a, b) => a.order - b.order || a.title.localeCompare(b.title))
  const pl = readJson(path.join(root, '.run', 'playlist.json'))
  const withShow = new Set(shows.map(s => s.music.url && new URL(s.music.url).searchParams.get('v')).filter(Boolean))
  const inbox = (pl?.songs ?? []).filter(x => !withShow.has(x.videoId))
    .map(x => ({...x, analysed: existsSync(path.join(root, '.run', 'inbox', x.videoId, 'song.json'))}))
  return {shows, inbox, playlist: pl ? {name: pl.name, found: !!pl.id, fetchedAt: pl.fetchedAt} : null, scan: {series: scan.series ?? null, check: scan.check ?? null, approved: scan.approved === true,
    objects: layout.surfaces?.length ?? 0, texture: existsSync(path.join(root, 'show', 'features.js'))}}
}
let cache = {version: null, lib: null}
function library() {
  const version = signature()
  if (version !== cache.version) {
    cache = {version, lib: readLibrary()}
    if (cache.lib) log('library', version, cache.lib.shows.map(s => s.id).join(', '))
  }
  return {...cache.lib, version}
}
const showById = id => library().shows.find(s => s.id === id)

// ---------- the bench server (port 8420) ----------
// It has two output slots (a, b); /status and commands go to the active one unless a slot is named.
async function benchStatus(slot) {
  try { return await (await fetch(BENCH + '/status' + (slot ? '?slot=' + slot : ''), {signal: AbortSignal.timeout(1500)})).json() } catch { return null }
}
async function command(action, extra = {}) {
  const res = await fetch(BENCH + '/command', {method: 'POST', signal: AbortSignal.timeout(35000),
    headers: {'X-Vision-AI': '1', 'Content-Type': 'application/json'}, body: JSON.stringify({action, ...extra})})
  const body = await res.json().catch(() => ({}))
  if (!res.ok) throw Error(body.error ?? action + ' failed')
  return body
}
const other = slot => slot === 'b' ? 'a' : 'b'
// the slot on screen, and the hidden one shows are loaded into (an old single-slot bench only has a)
const slotsOf = st => st?.slots ? {active: st.active, standby: other(st.active)} : {active: 'a', standby: 'a'}

// ---------- the output Edge (DevTools on 9333) ----------
const conns = {}
async function isUp(url) {
  try { await fetch(url + '/json/version', {signal: AbortSignal.timeout(1200)}); return true } catch { return false }
}
const cdpUp = () => isUp(CDP)
async function connect(url) {
  if (conns[url]?.isConnected()) return conns[url]
  const b = await chromium.connectOverCDP(url, {timeout: 8000})
  b.on('disconnected', () => { if (conns[url] === b) delete conns[url] })
  return (conns[url] = b)
}
const edge = () => connect(CDP), chrome = () => connect(YT_CDP)
const pages = async b => b.contexts().flatMap(c => c.pages())
const slotUrl = slot => BENCH + (slot === 'b' ? '/?slot=b' : '/')
function slotOfUrl(u) {
  if (u.startsWith('file:')) return 'a'
  if (!u.startsWith(BENCH + '/') || u.includes('remote')) return null
  return new URL(u).searchParams.get('slot') === 'b' ? 'b' : 'a'
}
const outputPage = async (slot = 'a') => (await cdpUp()) ? (await pages(await edge())).find(p => slotOfUrl(p.url()) === slot) ?? null : null
// the show's YouTube tab (the one with this video when one is named): never one of tools/analyze-many.mjs's analysis tabs
async function watchPages() {
  if (!(await isUp(YT_CDP))) return []
  const out = []
  for (const p of await pages(await chrome())) if (p.url().startsWith('https://www.youtube.com/watch') && !(await isAnalysisPage(p))) out.push(p)
  return out
}
async function youtubePage(videoId) {
  const all = await watchPages()
  return videoId ? all.find(p => videoIdOf(p.url()) === videoId) ?? null : all[0] ?? null
}

function runProcess(label, cmd, args, ms, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {cwd: root, windowsHide: true, env: {...process.env, YT_LAUNCHER: '1', ...env}})
    let out = ''
    child.stdout.on('data', d => { out += d })
    child.stderr.on('data', d => { out += d })
    const timer = setTimeout(() => { child.kill(); reject(Error(label + ' timed out')) }, ms)
    child.on('exit', code => {
      clearTimeout(timer)
      if (code === 0) return resolve(out)
      const lines = out.trim().split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('at ') && !l.startsWith('Node.js'))
      reject(Error(lines.find(l => /error/i.test(l)) ?? lines.pop() ?? 'exit ' + code))
    })
  })
}

// ---------- one play at a time ----------
const CANCEL = Symbol('cancel')
const run = {id: null, phase: 'idle', step: '', error: null, token: 0, warn: null, vid: null}
let benchChild = null, ytChild = null, ytEndedAt = 0, ytLast = ''

// token: a play/warm-up token (cancelled by the next Play) or a function that says "cancelled"
async function until(token, fn, ms, message) {
  const end = Date.now() + ms
  for (;;) {
    if (typeof token === 'function' ? token() : token !== run.token) throw CANCEL
    const v = await fn()
    if (v) return v
    if (Date.now() > end) throw Error(message)
    await sleep(300)
  }
}

async function ensureBench(token) {
  if (await benchStatus()) return
  benchChild = spawn(process.execPath, ['server.js'], {cwd: root, stdio: 'ignore', windowsHide: true})
  benchChild.on('exit', () => { benchChild = null })
  await until(token, async () => !!(await benchStatus()), 15000, 'The show server did not start')
}

async function windowIdOf(page) {
  const ps = await page.context().newCDPSession(page)
  const {targetInfo} = await ps.send('Target.getTargetInfo')
  await ps.detach()
  const s = await (await edge()).newBrowserCDPSession()
  try { return (await s.send('Browser.getWindowForTarget', {targetId: targetInfo.targetId})).windowId } finally { await s.detach().catch(() => {}) }
}
async function setWindow(windowId, bounds) {
  const s = await (await edge()).newBrowserCDPSession()
  try { await s.send('Browser.setWindowBounds', {windowId, bounds}) } finally { await s.detach().catch(() => {}) }
}

// The output window, with one tab per slot. Slot b's tab is opened in the background in slot a's window:
// switching tabs is instant, while Windows won't reliably bring one of two windows to the front.
let twoTabs = true                    // false when the window can't hold a second tab (an old app-mode window)
async function ensureOutput(token, slot = 'a') {
  if (!(await cdpUp())) {
    if (process.platform !== 'win32') throw Error('Start the output browser with DevTools on port 9333 (see tools/open-output.ps1)')
    await runProcess('Opening the projector window', 'powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'tools', 'open-output.ps1')], 60000)
    await until(token, cdpUp, 20000, 'The projector window did not open')
    twoTabs = true
  }
  // Edge's own new-tab page (it opens one at startup) would catch the slot's tab in its window: close strays
  for (const p of await pages(await edge())) if (!slotOfUrl(p.url()) && /^(edge|chrome):\/\/newtab|^about:blank/.test(p.url())) await p.close().catch(() => {})
  let page = await outputPage(slot)
  if (!page) {
    const mate = await outputPage(other(slot))
    if (mate) await mate.bringToFront()                  // its window becomes the last active one, so the new tab joins it
    const s = await (await edge()).newBrowserCDPSession()
    await s.send('Target.createTarget', mate ? {url: slotUrl(slot), background: true} : {url: slotUrl(slot), newWindow: true})
    await s.detach()
    page = await until(token, () => outputPage(slot), 10000, 'The projector window did not open')
    if (mate && await windowIdOf(mate) !== await windowIdOf(page)) {
      await page.close().catch(() => {})
      twoTabs = false
      throw Error('The projector window can\'t hold a second show. Close it and press Play again (it reopens as a normal window).')
    }
  }
  return page
}

// The projector is the screen that isn't the laptop's. Ask the browser for the screen layout
// (Window Management API, granted over DevTools); fall back to OUT_X.
async function screens(page) {
  const s = await (await edge()).newBrowserCDPSession()
  for (const p of ['windowManagement', 'windowPlacement']) {
    try { await s.send('Browser.grantPermissions', {permissions: [p], origin: BENCH}); break } catch {}
  }
  await s.detach()
  return page.evaluate(async () => {
    try {
      const d = await Promise.race([getScreenDetails(), new Promise((_, no) => setTimeout(no, 3000))])
      return d.screens.map(x => ({left: x.left, top: x.top, width: x.width, height: x.height, primary: x.isPrimary,
        availLeft: x.availLeft, availTop: x.availTop, availWidth: x.availWidth, availHeight: x.availHeight}))
    } catch { return screen.isExtended === false ? [] : null }
  })
}
// Windows' own view of the screens, before any output window exists: is the projector connected at all?
let osScreens = {at: 0, n: null}
async function projectorUp() {
  if (WINDOWED) return true
  if (Date.now() - osScreens.at > 5000) {
    const out = await runProcess('screens', 'powershell.exe', ['-NoProfile', '-Command',
      'Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Screen]::AllScreens.Count'], 10000).catch(() => '')
    osScreens = {at: Date.now(), n: Number(out.trim()) || null}
  }
  return osScreens.n > 1
}

// Is the output window fullscreen on the projector? Parked there, it stays between shows (black).
async function onProjector(page, list) {
  const proj = list?.find(s => !s.primary)
  if (!proj) return false
  const w = await page.evaluate(() => ({x: screenX, iw: innerWidth, ih: innerHeight, sw: screen.width, sh: screen.height})).catch(() => null)
  return !!w && Math.abs(w.x - proj.left) <= 8 && w.iw >= w.sw - 2 && w.ih >= w.sh - 2
}
async function park(page, list) {
  if (await onProjector(page, list)) return false
  const proj = list?.find(s => !s.primary)
  if (list && !proj) throw Error('The projector screen isn\'t connected. Turn it on, press Win+P and pick Extend.')
  const left = proj?.left ?? Number(process.env.OUT_X ?? 1920), top = proj?.top ?? 0
  const windowId = await windowIdOf(page)
  await page.evaluate(() => document.fullscreenElement && document.exitFullscreen()).catch(() => {})
  await setWindow(windowId, {windowState: 'normal'})
  await setWindow(windowId, {left: left + 40, top: top + 40, width: 1280, height: 720})
  await sleep(600)
  await setWindow(windowId, {windowState: 'fullscreen'})   // the window itself (like F11): it stays across tab switches
  await sleep(700)
  const x = await page.evaluate(() => screenX)
  if (proj && Math.abs(x - left) > 8) throw Error('The show window did not move onto the projector (it is at x=' + x + ').')
  log('parked the projector window')
  return true
}

// Load a show into a slot's tab and wait until its GPU program is compiled and it reports ready.
async function loadInto(slot, id, token) {
  const show = showById(id)
  const {missing} = useShow(id, slot)
  if (missing.length) throw Error('Missing ' + missing.join(', '))
  const page = await ensureOutput(token, slot)
  await page.goto(slotUrl(slot), {waitUntil: 'load', timeout: 60000})          // fresh: new code, newest scan
  await until(token, async () => {
    const st = await benchStatus(slot)
    if (!st?.live) return false
    if (st.title === 'Empty stage') throw Error('No approved scan. Ask Claude to rescan and verify the room.')
    if (st.error) throw Error(st.error)
    return st.title === show.title && st.ready
  }, 120000, 'The show took too long to load')
  markWarm(id)
  return page
}

// YouTube plays in Chrome, in a profile signed in with a Premium account (no ads). A show's song is cued
// ahead (open, muted, paused at 0, best settings); at Play its window is minimised out of the way, the
// sound keeps playing and ytsync holds the show on the video's clock.
let account = {at: 0, v: null}
async function ytAccount(force) {
  if (!force && account.v?.loggedIn && Date.now() - account.at < 30 * 60000) return account.v
  const out = await runProcess('Opening YouTube in Chrome', process.execPath, [YT_TOOL, 'account'], 60000)
  account = {at: Date.now(), v: JSON.parse(out.trim().split('\n').pop())}
  return account.v
}
let cuedAt = {}                                            // videoId -> when it was cued with the best settings
async function cue(url, newTab) {
  const id = videoIdOf(url)
  if (await youtubePage(id)) {                             // already open (e.g. the same song again): ytsync seeks it to 0
    await runProcess('YouTube', process.execPath, [YT_TOOL, 'pause'], 15000, {YT_VIDEO: id}).catch(() => {})
    cuedAt[id] = Date.now()
    return
  }
  const load = () => runProcess('Loading YouTube', process.execPath, [YT_TOOL, 'load', url, ...(newTab ? ['--new-tab'] : [])], 60000)
  const out = await load().catch(error => { log('YouTube load failed (' + error.message + '), trying once more'); return load() })
  for (const l of out.split('\n')) if (/^(settings|timing):/.test(l)) log('YouTube ' + l.trim())
  cuedAt[id] = Date.now()
}
async function ensureYouTube(token, url) {
  const id = videoIdOf(url)
  const acct = await ytAccount()
  if (token !== run.token) throw CANCEL
  if (!acct.loggedIn) {
    await runProcess('Opening YouTube in Chrome', process.execPath, [YT_TOOL, 'signin'], 60000)
    throw Error('Sign in to YouTube in the Chrome window with your Premium account (only once), then press Play again.')
  }
  if (!acct.premium) run.warn = 'This YouTube account has no Premium, so ads may play.'
  if (!(await youtubePage(id))) {
    const watch = setInterval(async () => {                // say so when YouTube makes us wait for an ad
      const v = await ytState(id).catch(() => null)
      if (token === run.token && run.phase === 'starting')
        run.step = v?.ad ? 'YouTube is playing an ad (muted). The show starts right after it' : 'Opening the song on YouTube'
    }, 1000)
    try { await cue(url, false) } finally { clearInterval(watch) }
  } else if (Date.now() - (cuedAt[id] ?? 0) > 20 * 60000) {   // open but not cued lately: best quality, Stable volume off
    const line = (await runProcess('YouTube settings', process.execPath, [YT_TOOL, 'best'], 15000, {YT_VIDEO: id})
      .catch(error => 'settings: not applied (' + error.message + ')')).split('\n').find(l => l.startsWith('settings:'))
    if (line) log('YouTube ' + line.trim())
  }
  const page = await until(token, () => youtubePage(id), 15000, 'YouTube did not open')
  const ps = await page.context().newCDPSession(page)
  const {targetInfo} = await ps.send('Target.getTargetInfo')
  await ps.detach()
  const s = await (await chrome()).newBrowserCDPSession()
  const {windowId} = await s.send('Browser.getWindowForTarget', {targetId: targetInfo.targetId})
  await s.send('Browser.setWindowBounds', {windowId, bounds: {windowState: 'minimized'}})
  await s.detach()
  return page
}

function startSync(from = 0, videoId = run.vid) {
  ytChild?.kill()
  const child = spawn(process.execPath, [path.join(root, 'tools', 'ytsync.mjs'), String(from)],
    {cwd: root, windowsHide: true, env: {...process.env, YT_VOLUME: String(VOLUME), ...(videoId ? {YT_VIDEO: videoId} : {})}})
  ytLast = ''
  child.stdout.on('data', d => log('ytsync', String(d).trim()))
  child.stderr.on('data', d => { ytLast = String(d).trim().split('\n').pop(); log('ytsync', ytLast) })
  child.on('exit', () => { if (ytChild === child) { ytChild = null; ytEndedAt = Date.now() } })
  ytChild = child
}

// ---------- live mode: a show that listens to whatever the laptop plays (tools/listen.py) ----------
// The listener turns the laptop's own sound output (any player) into features on ws://127.0.0.1:8441; the
// live show reads them. Before the show loads, shows/live/live.json gets the song: its title (Windows' media
// controls, tools/now-playing.ps1) for the neon sign, a palette picked from the title, and how late the
// speaker plays the sound (delayMs; "liveDelayMs" in .run/launcher.json, default 200 for a wireless speaker).
const live = show => show?.music.source === 'live'
const PALETTES = [['#7b61ff', '#19c3ff', '#ff4f9a'], ['#ff6b2c', '#ffd23f', '#e0115f'], ['#00f5d4', '#9b5de5', '#f15bb5'],
  ['#c6ff00', '#00e5ff', '#ffffff'], ['#ff3864', '#2de2e6', '#f6019d'], ['#ffb000', '#ff4d00', '#7a00ff'], ['#4cc9f0', '#4361ee', '#f72585'],
  ['#e9ff70', '#ff70a6', '#70d6ff'], ['#ff9f1c', '#2ec4b6', '#e71d36'], ['#b8f2e6', '#ffa69e', '#5e6472']]
let listenChild = null
async function nowPlaying() {
  const out = await runProcess('now playing', 'powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'tools', 'now-playing.ps1')], 8000).catch(() => '{}')
  try { return JSON.parse(out.trim().split(/\r?\n/).pop() || '{}') } catch { return {} }
}
async function writeLiveSong() {
  const np = await nowPlaying(), cfg = readJson(path.join(root, '.run', 'launcher.json')) ?? {}
  const title = (np.title || 'Live').slice(0, 80)
  const h = createHash('sha1').update(title).digest()
  const song = {title, artist: np.artist || '', colors: PALETTES[h[0] % PALETTES.length], delayMs: Number(cfg.liveDelayMs ?? 200)}
  writeFileSync(path.join(root, 'shows', 'live', 'live.json'), JSON.stringify(song, null, 1))
  return song
}
function startListener() {
  if (listenChild) return
  const child = spawn(PY, ['-I', path.join(root, 'tools', 'listen.py'), '--ws', '--quiet'], {cwd: root, windowsHide: true})
  child.stderr.on('data', d => log('listen', String(d).trim().split(/\r?\n/).pop()))
  child.on('exit', code => { if (listenChild === child) { listenChild = null; if (code) log('listen: stopped (' + code + ')') } })
  listenChild = child
}
const stopListener = () => { if (listenChild) { const c = listenChild; listenChild = null; c.kill() } }

// ---------- YouTube inside the launcher page ----------
// The page that pressed Play hosts the player and reports its clock about 4 times a second. The bench
// is kept on that clock like ytsync does: locked when the song plays, re-locked only on a real jump or
// stall (> 80 ms, smoothed), and paused whenever the player pauses, buffers or shows an ad.
const YT = {UNSTARTED: -1, ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3, CUED: 5}
const embedded = show => show?.music.source === 'youtube' && show.music.player !== 'chrome'
const chromeYT = show => show?.music.source === 'youtube' && show.music.player === 'chrome'
let player = null                       // what the hosting page should do: {host, videoId, seq, want, from, volume}
let report = null                       // its last report: {seq, t, state, stalled, at (performance.now)}
let pseq = 0
const sync = {playing: false, base: null, ema: null, lastSeq: -1, busy: false, seeks: 0}
const fresh = (ms = 1500) => report && performance.now() - report.at < ms
const resetSync = () => Object.assign(sync, {playing: false, base: null, ema: null})
function tell(want, extra = {}) { if (player) player = {...player, ...extra, want, seq: ++pseq} }

async function lockTo(r) {
  if (!sync.playing) await command('play')
  await command('seek', {value: r.t + (performance.now() - r.at) / 1000})
  const w = performance.now()
  Object.assign(sync, {playing: true, base: {wall: w, yt: r.t + (w - r.at) / 1000}, ema: null})
}
async function syncTick() {
  if (sync.busy || !['live', 'starting'].includes(run.phase) || !run.embedded || !player || player.want === 'stop') return
  sync.busy = true
  try {
    const r = report, live = fresh() && r.state === YT.PLAYING && !r.stalled
    if (live && !sync.playing) return await lockTo(r)
    if (!live && sync.playing) { await command('pause'); resetSync(); return }
    if (live && sync.base && r.seq !== sync.lastSeq) {
      sync.lastSeq = r.seq
      const d = (r.t - r.at / 1000) - (sync.base.yt - sync.base.wall / 1000)   // + = the song is ahead
      sync.ema = sync.ema === null ? d : sync.ema * .6 + d * .4
      if (Math.abs(sync.ema) > .08) { await lockTo(r); sync.seeks++ }
    }
  } catch (error) { log('sync:', error.message) } finally { sync.busy = false }
}
setInterval(syncTick, 120)

async function stopAll() {
  tell('stop')
  report = null
  resetSync()
  if (ytChild) { const c = ytChild; ytChild = null; c.kill() }
  stopListener()
  for (const p of await watchPages().catch(() => [])) await p.evaluate(() => document.querySelector('video')?.pause()).catch(() => {})
  if ((await benchStatus())?.live) await command('stop').catch(() => {})
}

// ---------- getting the next show ready (the hidden slot) ----------
// ready: the show loaded in the hidden slot and, for a YouTube show, its song cued: {id, slot, key, yt}.
let ready = null, prep = null, prepSeq = 0, selected = null, lastPlayed = null, lastClient = null
async function stillReady(r) {
  if (!r) return false
  const show = showById(r.id), st = await benchStatus(r.slot), {standby} = slotsOf(await benchStatus())
  return !!show && r.slot === standby && st?.live && st.ready && st.title === show.title && st.mode === 'stopped' && r.key === warmKey(r.id)
}
async function prepare(id) {
  const my = ++prepSeq, cancelled = () => my !== prepSeq
  const show = showById(id)
  if (!show || show.missing.length) return
  const st = await benchStatus()
  const {standby} = slotsOf(st)
  if (!st?.slots && st?.mode === 'playing') return                    // single slot: never load over a playing show
  ready = null
  const t0 = Date.now()
  log('getting', show.title, 'ready in slot', standby)
  await loadInto(standby, id, cancelled)
  let yt = null
  if (chromeYT(show) && !job && !(tabHolder() && tabHolder().pid !== ytChild?.pid)) {
    try {
      if ((await ytAccount()).loggedIn) { await cue(show.music.url, !!ytChild); yt = videoIdOf(show.music.url) }
    } catch (error) { log('cue:', error.message) }
  }
  if (cancelled()) throw CANCEL
  ready = {id, slot: standby, key: warmKey(id), yt}
  log(show.title, 'is ready in', Math.round((Date.now() - t0) / 100) / 10, 's' + (yt ? ' (song cued)' : ''))
}
function startPrepare(id) {
  if (prep?.id === id) return prep.promise
  const promise = prepare(id).catch(error => { if (error !== CANCEL) log('prepare', id + ':', error.message) })
    .finally(() => { if (prep?.promise === promise) prep = null })
  prep = {id, title: showById(id)?.title, promise}
  return promise
}
// what to have ready when nothing plays: the setlist's next, the show picked on the page, else the next in the list
function upNext() {
  const shows = library().shows.filter(s => !s.missing.length && s.music.source !== 'live')
  if (setlist.length) return setlist[0]
  if (selected && shows.some(s => s.id === selected)) return selected
  const i = shows.findIndex(s => s.id === lastPlayed)
  return shows[(i + 1) % shows.length]?.id ?? null
}

async function play(id, client) {
  const show = showById(id)
  const token = ++run.token
  Object.assign(run, {id, phase: 'starting', step: 'Getting ready', error: null, warn: null, embedded: embedded(show), vid: null})
  const step = text => { if (token !== run.token) throw CANCEL; run.step = text; log(show.title + ':', text) }
  const t0 = Date.now()
  try {
    if (prep?.id === id) await prep.promise                               // it's being made ready right now: finish that
    else if (prep) prepSeq++                                              // something else: drop it
    if (token !== run.token) return
    const wasReady = !live(show) && ready?.id === id && await stillReady(ready) ? ready : null
    await stopAll()
    step('Starting the show server')
    await ensureBench(token)
    const {active, standby} = slotsOf(await benchStatus())
    const slot = wasReady ? wasReady.slot : standby
    ready = null
    if (live(show)) {
      step('Listening to what this laptop plays')
      const song = await writeLiveSong()
      log('live:', song.title, song.artist ? '· ' + song.artist : '', '(delay ' + song.delayMs + ' ms)')
      startListener()
    }
    let page
    if (wasReady) page = await outputPage(slot)
    if (!page) { step(live(show) ? 'Loading the live show' : 'Loading ' + show.title + ' on the latest scan'); page = await loadInto(slot, id, token) }
    if (WINDOWED) await page.keyboard.press('Shift')                     // a trusted key unlocks audio
    else {
      step('Finding the projector')
      const list = await screens(page)
      if (!(await onProjector(page, list))) { step('Going full screen on the projector'); await park(page, list) }
    }
    await page.bringToFront()                                             // this slot's tab goes on screen
    if (slot !== active) await command('activate', {slot})
    if (!WINDOWED) await page.keyboard.press('KeyF')                     // a trusted key: page fullscreen, and it unlocks audio
    if (slot !== active) await command('stop', {slot: active}).catch(() => {})
    await command('off').catch(() => {})                                  // camera off, just in case
    await command('volume', {value: VOLUME})
    if (run.embedded) {
      step('Starting the song on YouTube')
      report = null
      resetSync()
      player = {host: client, videoId: videoIdOf(show.music.url), seq: ++pseq, want: 'play', from: 0, volume: VOLUME}
      const asked = Date.now()
      const outcome = await until(token, async () => {
        const r = fresh() ? report : null
        if (r?.error) return 'refused'                 // e.g. 150: the owner doesn't allow embedding
        if (r?.state === YT.PLAYING && !r.stalled) return 'playing'
        run.step = r?.stalled ? 'Waiting for YouTube (an ad or buffering). The show starts with the song'
          : r && Date.now() - asked > 6000 && [YT.UNSTARTED, YT.CUED].includes(r.state) ? 'Press play on the video once. The browser wants a click before it plays sound'
          : 'Starting the song on YouTube'
        return false
      }, 150000, 'YouTube did not start. Keep the launcher page open and press Play again.')
      if (outcome === 'refused') {
        log(show.title + ': YouTube will not play this video embedded (error ' + report.error + '), using Chrome instead')
        tell('stop')
        report = null
        run.embedded = false
      } else await until(token, async () => sync.playing || (await syncTick(), sync.playing), 5000, 'The show did not follow YouTube')
    }
    if (!run.embedded && show.music.source === 'youtube') {
      if (job) stopJob()
      const holder = tabHolder()
      if (holder && holder.pid !== ytChild?.pid) {               // e.g. a song analysis from another session
        step('Stopping a song analysis so the show can use YouTube')
        try { process.kill(holder.pid) } catch {}
        log('stopped ' + holder.what + ' (pid ' + holder.pid + ') to play the show')
        await sleep(1500)
      }
      run.vid = videoIdOf(show.music.url)
      step(wasReady?.yt === run.vid && await youtubePage(run.vid) ? 'Starting the song' : 'Opening the song on YouTube (Chrome)')
      await ensureYouTube(token, show.music.url)
      step('Syncing to YouTube')
      startSync(0, run.vid)
      await until(token, async () => {
        if (!ytChild) throw Error('The YouTube sync stopped' + (ytLast ? ': ' + ytLast.replace(/^ytsync: /, '') : '') + '. Press Play again.')
        return (await benchStatus())?.mode === 'playing'
      }, 60000, 'YouTube did not start')
      const keep = run.vid                                        // one YouTube tab: close the last song's
      runProcess('YouTube tabs', process.execPath, [YT_TOOL, 'close-others', keep], 20000).catch(error => log('close-others:', error.message))
    } else if (show.music.source !== 'youtube') {
      await command('restart')
      await until(token, async () => (await benchStatus())?.mode === 'playing', 5000, 'The show did not start')
      const st = await benchStatus()
      if (st.audio && st.audio !== 'running' && show.music.source !== 'silent') run.warn = 'Sound is ' + st.audio + '. Click the projector window once.'
    }
    if (token !== run.token) return
    Object.assign(run, {phase: 'live', step: '', warn: run.warn})
    lastPlayed = id
    if (run.embedded) syncTick()
    log(show.title + ': playing,', (Date.now() - t0) + ' ms from Play' + (wasReady ? ' (was ready)' : ''))
  } catch (error) {
    if (error === CANCEL) return
    Object.assign(run, {phase: 'error', step: '', error: error.message})
    log(show.title + ': failed:', error.message)
  }
}

async function pause() {
  const show = showById(run.id)
  if (!show || run.phase !== 'live') return
  if (run.embedded) tell('pause')
  else if (show.music.source === 'youtube') await (await youtubePage(run.vid))?.evaluate(() => document.querySelector('video')?.pause())
  else await command('pause')
}

async function resume(client) {
  const show = showById(run.id)
  if (run.embedded) {
    if (!fresh(2500) || player?.host !== client) { play(show.id, client); return }  // the old page is gone: start over here
    tell('play', {from: null})
  } else if (show.music.source === 'youtube') {
    const yt = await youtubePage(run.vid)
    if (!yt) return play(show.id)
    if (!ytChild) startSync(await yt.evaluate(() => document.querySelector('video')?.currentTime ?? 0), run.vid)
    else await yt.evaluate(() => document.querySelector('video')?.play())
  } else await command('play')
}

// What the page shows: derived from the bench and YouTube each time, so pressing Space on the
// projector or closing a window is reflected too.
let ytCache = {at: 0, id: null, v: null}
async function ytState(videoId) {
  if (Date.now() - ytCache.at < 300 && ytCache.id === videoId) return ytCache.v
  const yt = await youtubePage(videoId).catch(() => null)
  const v = yt ? await yt.evaluate(() => {
    const v = document.querySelector('video'), mp = document.querySelector('#movie_player')
    return v ? {t: v.currentTime, paused: v.paused, ad: !!mp?.classList.contains('ad-showing')} : null
  }).catch(() => null) : null
  ytCache = {at: Date.now(), id: videoId, v}
  return v
}
// The page reloads itself when the launcher's own code changes (or the launcher restarts).
const BOOT = Date.now()
const uiVersion = () => BOOT + ':' + ['index.html', 'app.js'].map(f => { try { return statSync(path.join(here, f)).mtimeMs } catch { return 0 } }).join(':')
async function state() {
  const lib = library(), show = lib.shows.find(s => s.id === run.id)
  const brief = r => r && {id: r.id, title: showById(r.id)?.title ?? r.id}
  const out = {id: run.id, phase: run.phase, step: run.step, error: run.error, warn: run.warn, time: null,
    version: lib.version, ui: uiVersion(), ytTab: !!(show?.music.source === 'youtube' && !run.embedded), player, job: job ? {kind: job.kind, videoId: job.videoId, since: job.since} : null,
    warm: warm && {title: warm.title, left: warm.left},
    setlist: [...setlist], ready: brief(ready), preparing: prep && !ready ? brief(prep) : null, selftest}
  if (run.embedded) out.sync = {seeks: sync.seeks, drift: sync.ema === null ? null : +sync.ema.toFixed(3)}
  if (!show || run.phase !== 'live') return out
  if (run.embedded) {
    const r = report
    if (!fresh(2500)) {
      out.phase = 'paused'
      out.time = r?.t ?? null
      out.step = 'The page playing the music was closed. Press Play to start again.'
    } else {
      out.phase = r.state === YT.ENDED ? 'ended' : [YT.PLAYING, YT.BUFFERING].includes(r.state) ? 'playing' : 'paused'
      out.time = r.t
      if (out.phase === 'playing' && (r.stalled || r.state === YT.BUFFERING)) out.step = 'Waiting for YouTube. The show holds.'
    }
  } else if (show.music.source === 'youtube') {
    const v = ytChild ? await ytState(run.vid) : null
    out.phase = !ytChild ? 'ended' : v?.paused && !v.ad ? 'paused' : 'playing'
    out.time = v?.t ?? null
    if (v?.ad) out.step = 'A YouTube ad is on. The show waits.'
  } else {
    const st = await benchStatus()
    if (!st?.live || st.title !== show.title) out.phase = 'idle'
    else {
      out.phase = {playing: 'playing', paused: 'paused', finished: 'ended'}[st.mode] ?? 'idle'
      out.time = st.time
    }
  }
  return out
}

// ---------- while nothing plays: warm-up, then the next show made ready ----------
// Edge keeps compiled GPU programs on disk, keyed by their source, so a show that has been loaded once
// compiles in a fraction of a second next time instead of 5-30 s. While nothing is playing, each show
// whose code, effects or scan changed since its last warm-up is loaded once in the hidden slot. Then the
// show most likely to be played next is loaded there and its song cued, so Play only switches tabs.
// The projector window is parked fullscreen on the projector (black) while the projector is on.
// Pressing Play cancels any of this at once.
const WARM_FILE = path.join(root, '.run', 'warm.json')
let warm = null, warming = false
const stamp = p => { try { const s = statSync(p); return s.isDirectory() ? readdirSync(p).sort().map(f => f + '=' + stamp(path.join(p, f))).join(',') : s.size + ':' + Math.round(s.mtimeMs) } catch { return '' } }
const warmKey = id => createHash('sha1').update([path.join('shows', id), 'effects', 'engine', 'scene/layout.json', 'scene/map.bin', 'show/features.js']
  .map(p => stamp(path.join(root, p))).join('|')).digest('hex').slice(0, 16)
function markWarm(id) {
  const done = readJson(WARM_FILE) ?? {}
  done[id] = warmKey(id)
  writeFileSync(WARM_FILE, JSON.stringify(done, null, 1))
}
let lastPark = 0
async function idleTick() {
  if (warming || prep || !['idle', 'live', 'error'].includes(run.phase)) return
  warming = true
  const token = run.token
  try {
    if (!['idle', 'ended', 'error'].includes((await state()).phase)) return
    if (!(await projectorUp())) return                       // never open or move a window without the projector
    if (!(await benchStatus())) await ensureBench(token)
    const st = await benchStatus()
    if (st?.busy || st?.camera || (st?.live && !['stopped', 'finished', 'paused'].includes(st.mode))) return
    const {active, standby} = slotsOf(st)
    // the window: open, and parked on the projector (Windows sometimes minimises it after a show)
    if (!WINDOWED && Date.now() - lastPark > 10000) {
      lastPark = Date.now()
      const page = await ensureOutput(token, active)
      await park(page, await screens(page))
    }
    const done = readJson(WARM_FILE) ?? {}
    const newest = d => { try { return Math.max(0, ...readdirSync(d).map(f => statSync(path.join(d, f)).mtimeMs)) } catch { return Date.now() } }
    // skip shows still being written (changed in the last 2 minutes) or missing files
    const todo = library().shows.filter(s => !s.missing.length && Date.now() - newest(path.join(root, 'shows', s.id)) > 120000 && done[s.id] !== warmKey(s.id))
    if (todo.length) {
      if (token !== run.token) return
      const show = todo[0], t0 = Date.now()
      if (ready?.slot === standby) ready = null
      warm = {id: show.id, title: show.title, left: todo.length}
      log('warming up', show.title + ',', todo.length, 'to go')
      await loadInto(standby, show.id, token)
      log('warm:', show.title, 'in', Math.round((Date.now() - t0) / 1000), 's')
      return
    }
    const next = upNext()
    if (next && !(ready?.id === next && await stillReady(ready) && (!ready.yt || await youtubePage(ready.yt)))) {
      warming = false
      await startPrepare(next)
    }
  } catch (error) {
    if (error !== CANCEL && token === run.token) log('idle:', error.message)
  } finally { warm = null; warming = false }
}
setInterval(idleTick, 3000)

// ---------- the setlist: shows one after another, the next always ready ----------
const SETLIST_FILE = path.join(root, '.run', 'setlist.json')
let setlist = (readJson(SETLIST_FILE)?.ids ?? []).filter(id => typeof id === 'string')
const saveSetlist = () => writeFileSync(SETLIST_FILE, JSON.stringify({ids: setlist}))
let advancing = false
async function setlistTick() {
  if (advancing || !setlist.length || !['live'].includes(run.phase)) return
  advancing = true
  try {
    const s = await state()
    if (s.phase === 'ended') {                                   // the show finished: on to the next
      const next = setlist.shift()
      saveSetlist()
      log('setlist: next up', next)
      if (showById(next)) await play(next, lastClient)
      return
    }
    // while a show plays, load the next one into the hidden slot once this one has settled in
    if (s.phase === 'playing' && (s.time ?? 0) > 15 && !prep && ready?.id !== setlist[0] && showById(setlist[0])) startPrepare(setlist[0])
  } catch (error) { log('setlist:', error.message) } finally { advancing = false }
}
setInterval(setlistTick, 1000)
async function skip(client) {                                   // "play next now", or "start" when nothing plays
  const next = setlist.shift()
  saveSetlist()
  if (next && showById(next)) play(next, client ?? lastClient)
}

// ---------- the pre-show self-test (launcher/selftest.mjs) ----------
let selftest = null
const playingNow = () => ['starting', 'live'].includes(run.phase) && run.phase !== 'error'
function testCtx() {
  return {
    root, benchStatus,
    speaker: readJson(path.join(root, '.run', 'launcher.json'))?.speaker ?? null,
    outputs: async () => {
      const out = []
      for (const slot of ['a', 'b']) {
        const p = await outputPage(slot).catch(() => null)
        if (!p) continue
        const w = await p.evaluate(() => ({screenX, screenY, width: outerWidth, height: outerHeight,
          fullscreen: innerWidth >= screen.width - 2 && innerHeight >= screen.height - 2, visible: document.visibilityState === 'visible'})).catch(() => ({}))
        const b = await benchStatus(slot)
        out.push({slot, ...w, title: b?.title ?? null, ready: !!b?.ready})
      }
      return out
    },
    screens: async () => { const p = await outputPage(slotsOf(await benchStatus()).active).catch(() => null); return p ? screens(p) : null },
    ytUp: () => isUp(YT_CDP),
    ytAccount: async () => { if (!(await isUp(YT_CDP))) throw Error('YouTube\'s Chrome is not open'); return ytAccount(true) },
    warmPending: () => { const done = readJson(WARM_FILE) ?? {}; return library().shows.filter(s => !s.missing.length && done[s.id] !== warmKey(s.id)).map(s => s.title) },
    placeOutput: async () => {
      if (playingNow()) throw Error('A show is playing')
      if (!(await projectorUp())) throw Error('The projector isn\'t connected')
      await ensureBench(run.token)
      const page = await ensureOutput(run.token, slotsOf(await benchStatus()).active)
      lastPark = Date.now()
      await park(page, await screens(page))
    },
    warmNow: async () => { idleTick() },
  }
}
async function runSelfTest() {
  if (selftest?.running) return
  selftest = {running: true, checks: []}
  try {
    const {selfTest} = await import('./selftest.mjs')
    selftest = {...(await selfTest(testCtx())), running: false}
    log('self-test:', selftest.checks.map(c => c.id + '=' + c.status).join(' '))
  } catch (error) {
    selftest = {at: new Date().toISOString(), running: false, ok: false, checks: [{id: 'selftest', label: 'Self-test', status: 'fail', detail: error.message, fix: ''}]}
  }
}
async function fix(id) {
  const {autoFix} = await import('./selftest.mjs')
  const res = await autoFix(id, testCtx())
  log('fix', id + ':', res.ok ? 'ok' : 'failed', res.detail ?? '')
  runSelfTest()
  return res
}

// ---------- the playlist: refreshed every few minutes; new songs analysed while YouTube is free ----------
// Analysis is the silent feature pass from tools/yt.mjs (Web Audio, nothing reaches the speakers, nothing
// is recorded), then tools/analyze_features.py. Results go to .run/inbox/<videoId>/ for building a show.
const PLAYLIST = process.env.SHOWS_PLAYLIST ?? 'Claude'
const PY = path.join(root, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')
let job = null                                        // {kind: 'playlist' | 'analyse', videoId, child, since}
const chromeShowBusy = () => {                         // a separate-Chrome YouTube show needs the YouTube tab
  const show = run.id && showById(run.id)
  return show?.music.source === 'youtube' && !run.embedded && ['starting', 'live'].includes(run.phase)
}
function stopJob() { if (job?.child) { preempted = true; job.child.kill(); log('stopped ' + job.kind + ' to free YouTube') } job = null }
function jobStep(kind, videoId, args, ms, cmd = process.execPath) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {cwd: root, windowsHide: true, env: {...process.env, YT_LAUNCHER: '1'}})
    job = {kind, videoId, child, since: Date.now()}
    let out = ''
    child.stdout.on('data', d => { out += d })
    child.stderr.on('data', d => { out += d })
    const timer = setTimeout(() => child.kill(), ms)
    child.on('exit', code => {
      clearTimeout(timer)
      if (job?.child === child) job = null
      code === 0 ? resolve(out) : reject(Error(out.trim().split('\n').filter(l => /error/i.test(l))[0] || kind + ' failed'))
    })
  })
}
let lastPlaylist = 0, ticking = false
async function backgroundTick() {
  if (ticking || job || prep || run.phase === 'starting' || chromeShowBusy() || tabHolder()) return
  ticking = true
  try { if (await isUp(YT_CDP)) await backgroundWork() } finally { ticking = false }
}
async function backgroundWork() {
  let song = null
  try {
    if (Date.now() - lastPlaylist > 3 * 60000) {
      lastPlaylist = Date.now()
      await jobStep('playlist', null, [path.join(root, 'tools', 'playlist.mjs'), PLAYLIST], 60000)
      return
    }
    song = library().inbox.find(x => !x.analysed && x.playable !== false && !failed.has(x.videoId))
    if (!song) return
    const dir = path.join(root, '.run', 'inbox', song.videoId)
    mkdirSync(dir, {recursive: true})
    writeFileSync(path.join(dir, 'info.json'), JSON.stringify(song, null, 1))
    log('analysing "' + song.title + '" (silent, about ' + Math.round((song.seconds ?? 240) / 60) + ' min)')
    const ms = ((song.seconds ?? 600) + 180) * 1000
    await jobStep('analyse', song.videoId, [YT_TOOL, 'load', song.url], 200000)
    await jobStep('analyse', song.videoId, [YT_TOOL, 'analyze', path.join(dir, 'features.json')], ms)
    await jobStep('analyse', song.videoId, ['-I', path.join(root, 'tools', 'analyze_features.py'), path.join(dir, 'features.json'),
      path.join(dir, 'song.json'), path.join(dir, 'drums.json'), path.join(dir, 'plot.png')], 300000, PY)
    log('analysed "' + song.title + '"')
  } catch (error) {
    log('background:', error.message)
    if (song && !preempted) failed.add(song.videoId)  // stopped for a show: try again later; failed: skip this run
    preempted = false
  }
}
const failed = new Set()                              // songs whose analysis failed this run (retried after a restart)
let preempted = false
setInterval(backgroundTick, 5000)

// ---------- http ----------
const files = {'/': ['index.html', 'text/html; charset=utf-8'], '/app.js': ['app.js', 'text/javascript; charset=utf-8']}
const server = http.createServer(async (req, res) => {
  const send = (code, body, type = 'application/json; charset=utf-8') => {
    res.writeHead(code, {'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
      // YouTube refuses embeds from pages that send no referrer, so send the origin (it's localhost)
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      'Content-Security-Policy': "default-src 'self'; script-src 'self' https://www.youtube.com https://s.ytimg.com; " +
        "frame-src https://www.youtube.com; img-src 'self' data: https://i.ytimg.com; style-src 'self' 'unsafe-inline'; " +
        "connect-src 'self'; frame-ancestors 'none'"})
    res.end(type.startsWith('application/json') ? JSON.stringify(body) : body)
  }
  if (![HOST, 'localhost:' + PORT].includes(req.headers.host) || req.headers['sec-fetch-site'] === 'cross-site')
    return send(403, {error: 'forbidden'})
  const url = new URL(req.url, 'http://' + HOST)
  try {
    if (req.method === 'GET') {
      if (files[url.pathname]) return send(200, readFileSync(path.join(here, files[url.pathname][0])), files[url.pathname][1])
      if (url.pathname === '/api/library') return send(200, library())
      if (url.pathname === '/api/state') return send(200, await state())
      return send(404, {error: 'not found'})
    }
    if (req.method !== 'POST' || req.headers['x-shows'] !== '1') return send(403, {error: 'forbidden'})
    let body = ''
    for await (const chunk of req) { body += chunk; if (body.length > 4096) return send(413, {error: 'too large'}) }
    const msg = body ? JSON.parse(body) : {}, {id} = msg
    const client = typeof msg.client === 'string' ? msg.client.slice(0, 64) : null
    if (url.pathname === '/api/yt') {                  // the hosting page's player clock
      if (player && client === player.host && Number.isFinite(msg.t) && Number.isInteger(msg.state))
        report = {seq: msg.seq, t: msg.t, state: msg.state, stalled: !!msg.stalled, error: Number.isInteger(msg.error) ? msg.error : null,
          at: performance.now()}
      return send(200, {ok: true})
    }
    if (url.pathname === '/api/play') {
      const show = showById(id)
      if (!show) return send(404, {error: 'no show called ' + id})
      if (show.missing.length) return send(409, {error: 'Missing ' + show.missing.join(', ')})
      const now = await state()
      if (client) lastClient = client                 // the page that hosts in-page YouTube, also for the setlist's next
      if (now.id === id && now.phase === 'paused') await resume(client)
      else {
        const i = setlist.indexOf(id)                   // played by hand: it doesn't play again from the setlist
        if (i >= 0) { setlist.splice(i, 1); saveSetlist() }
        play(id, client)                              // runs in the background; the page follows /api/state
      }
      return send(200, await state())
    }
    if (url.pathname === '/api/pause') { await pause(); return send(200, await state()) }
    if (url.pathname === '/api/refresh') { lastPlaylist = Math.min(lastPlaylist, Date.now() - 2.75 * 60000); return send(200, {ok: true}) }
    if (url.pathname === '/api/setlist') {
      if (!Array.isArray(msg.ids)) return send(400, {error: 'ids must be a list'})
      const known = new Set(library().shows.map(s => s.id))
      setlist = msg.ids.filter(x => typeof x === 'string' && known.has(x)).slice(0, 50)
      saveSetlist()
      return send(200, await state())
    }
    if (url.pathname === '/api/prepare') {             // picked on the page: have it ready
      if (!showById(id)) return send(404, {error: 'no show called ' + id})
      selected = id
      return send(200, await state())                  // the idle tick loads it (only while nothing plays)
    }
    if (url.pathname === '/api/skip') { await skip(client); return send(200, await state()) }
    if (url.pathname === '/api/selftest') { runSelfTest(); await sleep(50); return send(200, await state()) }
    if (url.pathname === '/api/fix') {
      if (typeof id !== 'string') return send(400, {error: 'which check?'})
      if (playingNow()) return send(409, {error: 'A show is playing. Fix it when the show ends.'})
      const res = await fix(id)
      return send(res.ok ? 200 : 409, {...(await state()), fix: res})
    }
    return send(404, {error: 'not found'})
  } catch (error) {
    log('error', error.message)
    send(500, {error: error.message})
  }
})

// Open the page in Google Chrome so YouTube plays with your signed-in account (e.g. Premium, no ads).
// .run/launcher.json can name the Chrome profile folder: {"chromeProfile": "Default"}. Falls back to the
// default browser. SHOWS_BROWSER=default forces the default browser.
function openPage() {
  if (process.platform !== 'win32' || process.argv.includes('--no-open')) return
  const url = 'http://' + HOST + '/', cfg = readJson(path.join(root, '.run', 'launcher.json')) ?? {}
  const chromeExe = ['C:/Program Files/Google/Chrome/Application/chrome.exe', process.env.LOCALAPPDATA + '/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'].find(existsSync)
  if (chromeExe && process.env.SHOWS_BROWSER !== 'default')
    spawn(chromeExe, [...(cfg.chromeProfile ? ['--profile-directory=' + cfg.chromeProfile] : []), url], {stdio: 'ignore', detached: true}).unref()
  else spawn('cmd.exe', ['/c', 'start', '', url], {stdio: 'ignore', detached: true, windowsHide: true}).unref()
}
server.on('error', error => {
  if (error.code !== 'EADDRINUSE') throw error
  log('already running on http://' + HOST + '/')
  openPage()
  setTimeout(() => process.exit(0), 500)
})
server.listen(PORT, '127.0.0.1', () => {
  log('vision.ai shows on http://' + HOST + '/  (Ctrl+C or close this window to stop)')
  library()
  openPage()
})
