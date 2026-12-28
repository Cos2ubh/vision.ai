// Pre-show self-test: one press says green or red before guests arrive, with a plain fix for each problem.
// Every check runs in parallel and gets 4 s at most, so a full run takes about 4 s at worst. Nothing here
// changes anything; autoFix() does, and only when asked. The launcher passes ctx (every field optional):
//   root, benchStatus(), outputs(), screens(), ytAccount(), ytUp(), warmPending(), speaker, placeOutput(), warmNow()
//   node launcher/selftest.mjs            the same checks from a terminal (it never fixes anything)
//   node launcher/selftest.mjs --dry      also prints what each automatic fix would run
//   node launcher/selftest.mjs --json     the raw result
import os from 'node:os'
import path from 'node:path'
import {spawn} from 'node:child_process'
import {createHash} from 'node:crypto'
import {readFileSync, existsSync, statSync, readdirSync} from 'node:fs'
import {readFile} from 'node:fs/promises'
import {fileURLToPath} from 'node:url'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const BENCH = 'http://127.0.0.1:8420', OUT_CDP = 'http://127.0.0.1:9333', YT_CDP = process.env.YT_CDP ?? 'http://127.0.0.1:9334'
const WIN = process.platform === 'win32'
const CHECK_MS = 4000, GB = 2 ** 30
const PS = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass']
const sleep = ms => new Promise(r => setTimeout(r, ms))
const readJson = f => { try { return JSON.parse(readFileSync(f, 'utf8')) } catch { return null } }
const gb = b => (b / GB).toFixed(1)
const plural = (n, word) => n + ' ' + word + (n === 1 ? '' : 's')

class Timeout extends Error {}
const within = (p, ms) => { let t
  return Promise.race([p, new Promise((_, no) => { t = setTimeout(() => no(new Timeout('timed out')), ms) })]).finally(() => clearTimeout(t)) }

function run(cmd, args, ms, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {cwd: ROOT, windowsHide: true, env: {...process.env, ...env}})
    let out = '', err = ''
    child.stdout.on('data', d => { out += d })
    child.stderr.on('data', d => { err += d })
    const timer = setTimeout(() => { child.kill(); reject(Error('timed out')) }, ms)
    child.on('error', error => { clearTimeout(timer); reject(error) })
    child.on('exit', code => { clearTimeout(timer); code === 0 ? resolve(out) : reject(Error(err.trim().split('\n')[0] || 'exit ' + code)) })
  })
}
const ps = (args, ms = CHECK_MS) => run('powershell.exe', [...PS, ...args], ms)
const lastJson = out => JSON.parse(out.replace(/^﻿/, '').split(/\r?\n/).map(l => l.trim()).filter(l => /^[[{]/.test(l)).pop() ?? 'null')
async function isUp(url) {
  try { await fetch(url + '/json/version', {signal: AbortSignal.timeout(1200)}); return true } catch { return false }
}
async function fetchBench() {
  try { return await (await fetch(BENCH + '/status', {signal: AbortSignal.timeout(1500)})).json() } catch { return null }
}

// ---------- read-only probes of the computer itself ----------
// Windows' own screen list, so it works when nothing else runs (its coordinates may be scaled differently
// from the browser's; only the primary screen's origin, 0,0, is shared for sure).
const SCREENS = 'Add-Type -AssemblyName System.Windows.Forms; ConvertTo-Json -Compress -InputObject @([System.Windows.Forms.Screen]::AllScreens | ' +
  'ForEach-Object { [ordered]@{left=$_.Bounds.X; top=$_.Bounds.Y; width=$_.Bounds.Width; height=$_.Bounds.Height; primary=$_.Primary} })'
const osScreens = async () => WIN ? lastJson(await ps(['-Command', SCREENS])) : null
const audioStatus = async (root, name, ms) => lastJson(await ps(['-File', path.join(root, 'tools', 'audio-status.ps1'), '-Name', name], ms))
// the 4 biggest apps by memory in use (working set), each app's processes added up
const NICE = {chrome: 'Chrome', msedge: 'Edge', msedgewebview2: 'Edge WebView', Code: 'VS Code', node: 'Node', python: 'Python'}
async function topApps() {
  const out = await ps(['-Command', 'Get-Process | ForEach-Object { $_.ProcessName + [char]9 + $_.WorkingSet64 }'])
  const sum = {}
  for (const line of out.split(/\r?\n/)) {
    const [name, ws] = line.split('\t')
    if (name && ws && name !== 'Idle') sum[name] = (sum[name] ?? 0) + Number(ws)
  }
  return Object.entries(sum).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([name, ws]) => ({name: NICE[name] ?? name, ws}))
}

// Shows whose warm-up is missing or out of date, read from disk the way the launcher's warm-up keys them
// (used when the launcher doesn't pass warmPending, e.g. from the command line).
const stamp = p => { try { const s = statSync(p); return s.isDirectory() ? readdirSync(p).sort().map(f => f + '=' + stamp(path.join(p, f))).join(',') : s.size + ':' + Math.round(s.mtimeMs) } catch { return '' } }
const warmKey = (root, id) => createHash('sha1').update([path.join('shows', id), 'effects', 'engine', 'scene/layout.json', 'scene/map.bin', 'show/features.js']
  .map(p => stamp(path.join(root, p))).join('|')).digest('hex').slice(0, 16)
function warmPendingOnDisk(root) {
  const dir = path.join(root, 'shows'), done = readJson(path.join(root, '.run', 'warm.json')) ?? {}
  return readdirSync(dir).filter(id => ['index.js', 'card.json'].every(f => existsSync(path.join(dir, id, f))) && done[id] !== warmKey(root, id))
    .map(id => readFileSync(path.join(dir, id, 'index.js'), 'utf8').match(/export const title\s*=\s*['"]([^'"]+)/)?.[1] ?? id)
}
const speakerName = root => readJson(path.join(root, '.run', 'launcher.json'))?.speaker ?? null

// What selfTest falls back to for a missing ctx field: plain reads only, nothing that opens or moves anything.
function readOnly(root) {
  return {root, benchStatus: fetchBench, ytUp: () => isUp(YT_CDP), warmPending: () => warmPendingOnDisk(root), speaker: speakerName(root),
    outputs: async () => (await isUp(OUT_CDP)) ? null : []}     // open: only the launcher can measure its windows
}

// ---------- the checks ----------
const inside = (s, x, y) => x >= s.left && x < s.left + s.width && y >= s.top && y < s.top + s.height

async function projector(e) {
  const list = await e.osScreens() ?? await e.uiScreens()
  if (!list) return {status: 'warn', detail: 'Couldn\'t read the screen layout', fix: 'Press Test again'}
  const proj = list.filter(s => !s.primary)
  if (!proj.length) return {status: 'fail', fix: 'Turn the projector on, then press Win+P and pick Extend',
    detail: 'Windows sees only the laptop screen. If the projector is on but shows its own home screen, switch its input to HDMI.'}
  return {status: 'ok', detail: `Projector screen found (${proj[0].width}×${proj[0].height})` + (proj.length > 1 ? `, plus ${proj.length - 1} more` : '')}
}

async function output(e) {
  const outs = await e.ctx.outputs?.()
  if (!Array.isArray(outs)) return {status: 'warn', detail: 'The show window is open, but its place is only checked from the launcher', fix: null}
  if (!outs.length) return {status: 'warn', detail: 'The show window isn\'t open yet', fix: 'Play opens it'}
  const u = await e.uiScreens(), ui = u?.length ? u : null, list = ui ?? await e.osScreens()   // the browser's list shares the windows' coordinates
  const primary = list?.find(s => s.primary), projs = list?.filter(s => !s.primary) ?? []
  const place = o => {
    if (o.screenX <= -30000 || o.screenY <= -30000) return 'minimized'                 // Windows parks minimized windows there
    if (!list) return 'unknown'
    const x = o.screenX + o.width / 2, y = o.screenY + o.height / 2, hit = list.find(s => inside(s, x, y))
    if (hit) return hit.primary ? 'laptop' : 'projector'
    return !ui && primary && !inside(primary, x, y) && projs.length ? 'projector' : 'off'   // Windows' list may be scaled
  }
  const at = outs.map(place), one = outs.length === 1 ? 'The show window' : 'A show window'
  const fixIt = projs.length || !list ? {fix: 'Press Fix to put it back on the projector', autofix: 'output'}
    : {fix: 'Turn the projector on, then press Fix'}
  if (at.includes('minimized')) return {status: 'fail', detail: one + ' is minimized', ...fixIt}
  if (at.includes('laptop')) return {status: 'fail', detail: one + ' is on the laptop screen, not the projector', ...fixIt}
  if (at.includes('off')) return {status: 'fail', detail: one + ' is off the screens', ...fixIt}
  if (at.includes('unknown')) return {status: 'warn', detail: 'Couldn\'t read the screen layout to find the show window', fix: 'Press Test again'}
  if (outs.some(o => o.fullscreen === false)) return {status: 'warn', detail: one + ' is on the projector but not full screen', ...fixIt}
  return {status: 'ok', detail: (outs.length > 1 ? outs.length + ' show windows' : 'Show window') + ' full screen on the projector'}
}

async function speaker(e) {
  const name = e.ctx.speaker
  if (!name) return {status: 'warn', detail: 'No speaker is named, so it wasn\'t checked', fix: 'Add your speaker\'s name to .run/launcher.json ("speaker")'}
  if (!WIN) return {status: 'warn', detail: 'The speaker is only checked on Windows', fix: null}
  const a = await audioStatus(e.root, name)
  if (a?.error || !a) throw Error(a?.error ?? 'no answer')
  if (!a.match) return {status: 'fail', detail: `Windows has no sound device called "${name}"`,
    fix: 'Pair the speaker once in Settings > Bluetooth, or fix its name in .run/launcher.json'}
  const nm = a.bluetooth?.name ?? a.match.name
  if (a.match.state === 'disabled') return {status: 'fail', detail: nm + ' is turned off in the Windows sound settings', fix: 'Turn it on in Settings > System > Sound'}
  if (a.match.state !== 'active') return {status: 'fail', autofix: 'speaker', fix: 'Switch the speaker on and keep it near the laptop, then press Fix',
    detail: nm + ' isn\'t connected' + (a.bluetooth?.connected === false ? ' over Bluetooth' : '')}
  if (!a.match.isDefault) return {status: 'warn', autofix: 'speaker', fix: 'Press Fix to send the sound to the speaker',
    detail: `${nm} is connected, but the sound goes to ${a.default ?? 'another device'}`}
  return {status: 'ok', detail: nm + ' is connected and plays the sound'}
}

async function youtube(e) {
  if (!(await e.ctx.ytUp?.())) return {status: 'warn', detail: 'The YouTube window isn\'t open', fix: 'Play opens it'}
  if (!e.ctx.ytAccount) return {status: 'warn', detail: 'The YouTube window is open; its sign-in wasn\'t checked', fix: null}
  let a
  try { a = await e.ctx.ytAccount() } catch { return {status: 'warn', detail: 'Couldn\'t read the YouTube sign-in', fix: 'Press Test again'} }
  if (!a?.loggedIn) return {status: 'fail', detail: 'YouTube is signed out', fix: 'Sign in once in the YouTube window'}
  if (!a.premium) return {status: 'warn', detail: 'This YouTube account has no Premium, so ads may play', fix: 'Sign in with the Premium account in the YouTube window'}
  return {status: 'ok', detail: 'Signed in with Premium, no ads'}
}

async function warm(e) {
  const todo = await e.ctx.warmPending?.()
  if (!Array.isArray(todo)) return {status: 'warn', detail: 'Couldn\'t tell which shows are warmed up', fix: null}
  if (!todo.length) return {status: 'ok', detail: 'Every show is warmed up and starts fast'}
  const names = todo.slice(0, 3).join(', ') + (todo.length > 3 ? ' and ' + (todo.length - 3) + ' more' : '')
  return {status: 'warn', detail: `${plural(todo.length, 'show')} not warmed up yet (${names}); the first start takes longer`,
    fix: 'Press Fix to warm them up now (the wall stays dark)', autofix: 'warm'}
}

async function memory() {
  const free = os.freemem(), top = WIN ? await topApps().catch(() => null) : null
  const status = free >= 1.5 * GB ? 'ok' : free >= 0.8 * GB ? 'warn' : 'fail'
  const detail = `${gb(free)} of ${gb(os.totalmem())} GB free` + (status === 'fail' ? ', so shows may stutter' : '') +
    (top?.length ? '. Biggest: ' + top.map(t => t.name + ' ' + gb(t.ws) + ' GB').join(', ') : '')
  return {status, detail, fix: 'Close apps you don\'t need, biggest first'}
}

async function camera(e) {
  const st = await e.bench()
  if (st?.busy || st?.camera) return {status: 'warn', detail: 'The camera is on; it stops shows from playing', fix: 'Let the room scan finish; Play turns the camera off'}
  return {status: 'ok', detail: 'The camera is off'}
}

// the same lock build.js checks: an approved fit, map.bin matching its hash, and map.bin made from this layout.json
async function scan(e) {
  const at = f => path.join(e.root, ...f.split('/'))
  const rescan = {status: 'fail', fix: 'Ask Claude to rescan the room and approve the fit'}
  const fit = readJson(at('scene/verification.json'))
  if (fit?.approved !== true) return {...rescan, detail: 'No approved scan: the room needs a rescan'}
  let source, bytes, layout
  try { [source, bytes] = await Promise.all([readFile(at('scene/layout.json')), readFile(at('scene/map.bin'))]); layout = JSON.parse(source) }
  catch { return {...rescan, detail: 'The room map is missing: the room needs a rescan'} }
  if (!layout.surfaces?.length) return {...rescan, detail: 'The scan has nothing mapped: the room needs a rescan'}
  if (createHash('sha256').update(bytes).digest('hex') !== fit.mapHash || !createHash('sha256').update(source).digest().equals(bytes.subarray(0, 32)))
    return {...rescan, detail: 'The room map doesn\'t match the approved scan: the room needs a rescan'}
  if (!existsSync(at('show/features.js'))) return {status: 'fail', detail: 'The room texture is missing (show/features.js)',
    fix: 'Ask Claude to rebuild it from the latest scan'}
  return {status: 'ok', detail: (fit.series ?? 'Approved scan') + ' · ' + plural(layout.surfaces.length, 'object')}
}

async function bench(e) {
  const st = await e.bench()
  if (!st) return {status: 'warn', detail: 'The show server isn\'t running', fix: 'Play starts it'}
  if (st.error) return {status: 'warn', detail: 'The show window reports a problem: ' + st.error, fix: 'Press Play again; if it repeats, ask Claude'}
  return {status: 'ok', detail: 'Running' + (st.live && st.title ? ', ' + st.title + ' loaded' : st.live ? '' : ' (no show window yet)')}
}

const CHECKS = [['projector', 'Projector', projector], ['output', 'Show window', output], ['speaker', 'Speaker', speaker],
  ['youtube', 'YouTube', youtube], ['warm', 'Shows warmed up', warm], ['memory', 'Memory', memory], ['camera', 'Camera', camera],
  ['scan', 'Room scan', scan], ['bench', 'Show server', bench]]

export async function selfTest(ctx = {}) {
  const t0 = Date.now(), root = ctx.root ?? ROOT
  const c = {...readOnly(root), ...ctx}
  const memo = {}, once = (k, fn) => memo[k] ??= Promise.resolve().then(fn).catch(() => null)
  const e = {ctx: c, root,                                                   // shared by the checks, asked once per run
    bench: () => once('bench', () => c.benchStatus?.()),
    osScreens: () => once('os', osScreens),
    uiScreens: () => once('ui', () => c.screens && within(Promise.resolve(c.screens()), 3500))}
  const checks = await Promise.all(CHECKS.map(async ([id, label, fn]) => {
    let r
    try { r = await within(fn(e), CHECK_MS) }
    catch (error) { r = {status: 'warn', detail: error instanceof Timeout ? 'Couldn\'t check this in time' : 'Couldn\'t check this: ' + error.message, fix: 'Press Test again'} }
    const ok = r.status === 'ok'
    return {id, label, status: r.status, detail: r.detail, fix: ok ? null : r.fix ?? null, ...(r.autofix && !ok ? {autofix: r.autofix} : {})}
  }))
  return {at: new Date(t0).toISOString(), ms: Date.now() - t0, ok: !checks.some(x => x.status === 'fail'), checks}
}

// ---------- fixes, only on request ----------
// ctx.dry: say what would run without running it.
export async function autoFix(id, ctx = {}) {
  const root = ctx.root ?? ROOT, dry = ctx.dry === true
  const plan = steps => ({ok: true, detail: 'Would run: ' + steps.join(', then '), dry: true, steps})
  const done = (r, detail) => r && typeof r === 'object' && 'ok' in r ? r : {ok: true, detail}
  try {
    if (!dry) {                                                              // never under a playing show
      const st = await (ctx.benchStatus ?? fetchBench)()
      if (st?.live && st.mode === 'playing') return {ok: false, detail: 'A show is playing. Stop it first, then press Fix.'}
    }
    if (id === 'output') {
      if (!ctx.placeOutput) return {ok: false, detail: 'Only the launcher can move the show window'}
      if (dry) return plan(['placeOutput()'])
      return done(await ctx.placeOutput(), 'The show window is full screen on the projector')
    }
    if (id === 'warm') {
      if (!ctx.warmNow) return {ok: false, detail: 'Only the launcher can warm up the shows'}
      if (dry) return plan(['warmNow()'])
      return done(await ctx.warmNow(), 'Warming up the shows; the wall stays dark')
    }
    if (id === 'speaker') {
      const name = ctx.speaker === undefined ? speakerName(root) : ctx.speaker
      if (!name) return {ok: false, detail: 'Add your speaker\'s name to .run/launcher.json first'}
      if (!WIN) return {ok: false, detail: 'The speaker can only be fixed on Windows'}
      const tool = f => ['-File', path.join(root, 'tools', f), '-Name', name]
      const reconnect = tool('bt-reconnect.ps1'), setDefault = tool('set-default-audio.ps1')
      if (dry) return plan([reconnect, setDefault].map(a => ['powershell', ...PS, ...a].map(x => /\s/.test(x) ? '"' + x + '"' : x).join(' ')))
      let a = await audioStatus(root, name, 8000)
      if (!a?.match) return {ok: false, detail: `Windows has no sound device called "${name}". Pair it once in Settings > Bluetooth.`}
      if (a.match.state !== 'active') {
        await ps(reconnect, 15000)                                           // what Settings' Connect button does
        for (let i = 0; i < 12 && a?.match?.state !== 'active'; i++) { await sleep(1000); a = await audioStatus(root, name, 8000) }   // ~6 s usually
        if (a?.match?.state !== 'active') return {ok: false, detail: 'The speaker didn\'t connect. Switch it on, keep it near the laptop and press Fix again.'}
      }
      if (!a.match.isDefault) { await ps(setDefault, 8000); a = await audioStatus(root, name, 8000) }
      return a?.match?.isDefault ? {ok: true, detail: a.match.name + ' is connected and plays the sound'}
        : {ok: false, detail: 'Windows didn\'t switch the sound over. Pick the speaker in the sound menu on the taskbar.'}
    }
    return {ok: false, detail: 'Nothing to fix automatically here'}
  } catch (error) { return {ok: false, detail: 'The fix failed: ' + error.message} }
}

// ---------- command line ----------
// A minimal ctx of its own: reads only. ytAccount runs tools/yt.mjs account, and only when YouTube's
// Chrome already answers (that tool would otherwise open Chrome).
function cliContext(root) {
  return {...readOnly(root), screens: async () => null,
    ytAccount: async () => {
      if (!(await isUp(YT_CDP))) throw Error('YouTube\'s Chrome isn\'t running')
      return lastJson(await run(process.execPath, [path.join(root, 'tools', 'yt.mjs'), 'account'], 3500, {YT_LAUNCHER: '1'}))
    }}
}

const same = (a, b) => WIN ? a.toLowerCase() === b.toLowerCase() : a === b
if (process.argv[1] && same(path.resolve(process.argv[1]), fileURLToPath(import.meta.url))) {
  const ctx = cliContext(ROOT), r = await selfTest(ctx)
  if (process.argv.includes('--json')) console.log(JSON.stringify(r, null, 1))
  else {
    const tty = process.stdout.isTTY, paint = (n, s) => tty ? `\x1b[${n}m${s}\x1b[0m` : s
    const mark = {ok: paint(32, 'OK  '), warn: paint(33, 'WARN'), fail: paint(31, 'FAIL')}
    const fails = r.checks.filter(x => x.status === 'fail').length, warns = r.checks.filter(x => x.status === 'warn').length
    console.log(`vision.ai self-test, ${new Date(r.at).toLocaleString()}, ${(r.ms / 1000).toFixed(1)} s`)
    console.log(r.ok ? paint(32, 'GREEN') + (warns ? ` with ${plural(warns, 'warning')}` : ': ready for the show')
      : paint(31, 'RED') + `: ${plural(fails, 'problem')} to fix before the show`)
    for (const x of r.checks) {
      console.log(`  ${mark[x.status]}  ${x.label.padEnd(16)}${x.detail}`)
      if (x.fix) console.log(`  ${' '.repeat(6)}${''.padEnd(16)}Fix: ${x.fix}${x.autofix ? ' [automatic fix: ' + x.autofix + ']' : ''}`)
    }
  }
  if (process.argv.includes('--dry')) {
    console.log('\nAutomatic fixes (dry run, nothing is changed):')
    for (const id of ['output', 'speaker', 'warm']) {
      const f = await autoFix(id, {...ctx, dry: true})
      console.log(`  ${id.padEnd(8)} ${f.steps ? f.steps.join('\n           ') : f.detail}`)
    }
  }
  process.exitCode = r.ok ? 0 : 1
}
