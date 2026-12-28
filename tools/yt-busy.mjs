// A small lock for the YouTube tab (.run/yt-busy.json): which process is using it right now, a show's
// sync (tools/ytsync.mjs) or a load / analysis (tools/yt.mjs), so one can't pull the tab from under
// another. A holder that died without cleaning up doesn't count (its pid is checked).
// Also the shared tab rules (analysis tabs, which watch tab a show uses) and a tiny DevTools client.
import {readFileSync, writeFileSync, rmSync, mkdirSync, readdirSync} from 'node:fs'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
export const LOCK = path.join(root, '.run', 'yt-busy.json')

export const alive = pid => { try { process.kill(pid, 0); return true } catch (error) { return error.code === 'EPERM' } }

// the live process holding the tab (not this one), or null
export function tabHolder() {
  try {
    const h = JSON.parse(readFileSync(LOCK, 'utf8'))
    return h.pid && h.pid !== process.pid && alive(h.pid) ? h : null
  } catch { return null }
}
export function holdTab(what) {
  mkdirSync(path.dirname(LOCK), {recursive: true})
  writeFileSync(LOCK, JSON.stringify({pid: process.pid, what, since: new Date().toISOString()}))
  process.on('exit', releaseTab)
}
export function releaseTab() {
  try { if (JSON.parse(readFileSync(LOCK, 'utf8')).pid === process.pid) rmSync(LOCK) } catch {}
}

// tools/analyze-many.mjs runs its silent analysis passes in tabs of their own. They are never "the" YouTube tab:
// the launcher, ytsync, yt.mjs and playlist.mjs skip them (isAnalysisPage), and the analysis never touches any
// other tab. Two marks: the DevTools target id, listed in .run/analysis-tabs/<pid>.json from the moment the tab
// is created until it is closed (a crashed run's list stays until the next run closes its tabs), and
// "visionai=analyze" in the URL, which YouTube strips while loading and the tab puts back within ~0.1 s.
export const ANALYSIS_MARK = 'visionai=analyze'
export const TABS_DIR = path.join(root, '.run', 'analysis-tabs')
export const isAnalysisTab = url => String(url).includes(ANALYSIS_MARK)
const tabsFile = (pid = process.pid) => path.join(TABS_DIR, pid + '.json')
const readList = f => { try { return JSON.parse(readFileSync(f, 'utf8')) } catch { return [] } }
export function registerAnalysisTab(targetId) {
  mkdirSync(TABS_DIR, {recursive: true})
  writeFileSync(tabsFile(), JSON.stringify([...new Set([...readList(tabsFile()), targetId])]))
}
export function unregisterAnalysisTab(targetId) {
  const left = readList(tabsFile()).filter(t => t !== targetId)
  try { left.length ? writeFileSync(tabsFile(), JSON.stringify(left)) : rmSync(tabsFile()) } catch {}
}
// every listed tab: {targetId, pid, alive}
export function analysisTabs() {
  let names = []
  try { names = readdirSync(TABS_DIR).filter(n => /^\d+\.json$/.test(n)) } catch {}
  return names.flatMap(n => { const pid = Number(n.slice(0, -5)); return readList(path.join(TABS_DIR, n)).map(targetId => ({targetId, pid, alive: alive(pid)})) })
}
export const dropAnalysisList = pid => { try { rmSync(tabsFile(pid)) } catch {} }
const ids = new WeakMap()
async function targetIdOf(page) {                     // a Playwright page's DevTools target id (asked once per page)
  if (ids.has(page)) return ids.get(page)
  try {
    const s = await page.context().newCDPSession(page)
    const {targetInfo} = await s.send('Target.getTargetInfo')
    await s.detach().catch(() => {})
    ids.set(page, targetInfo.targetId)
    return targetInfo.targetId
  } catch { return null }
}
// is this Playwright page one of analyze-many's tabs?
export async function isAnalysisPage(page) {
  if (isAnalysisTab(page.url())) return true
  const listed = analysisTabs()
  if (!listed.length) return false
  const id = await targetIdOf(page)
  return !!id && listed.some(t => t.targetId === id)
}
// is this DevTools target ({targetId, url}) one of analyze-many's tabs?
export const isAnalysisTarget = (t, listed = analysisTabs()) => isAnalysisTab(t.url) || listed.some(a => a.targetId === t.targetId)

// ---------- which tab a show uses (yt.mjs, ytsync.mjs) ----------
// the video id of a www.youtube.com watch URL, else null
export const videoOf = url => { try { const u = new URL(url); return u.hostname === 'www.youtube.com' && u.pathname === '/watch' ? u.searchParams.get('v') : null } catch { return null } }
export const isWatchUrl = url => String(url).startsWith('https://www.youtube.com/watch')
// The watch tabs among DevTools page targets (in devtools().targets() order, the same as Playwright's pages): never
// an analysis tab, and with a video id (env YT_VIDEO) only that video's tabs. The show's tab is the first one.
export function watchTargets(targets, video = process.env.YT_VIDEO || null) {
  const listed = analysisTabs()
  return targets.filter(t => t.type === 'page' && isWatchUrl(t.url) && !isAnalysisTarget(t, listed) && (!video || videoOf(t.url) === video))
}

// ---------- a tiny DevTools client for the YouTube Chrome ----------
// Loading Playwright alone takes 0.5-1 s per process; this connects in ~30 ms. One browser connection with flat
// sessions: tab(targetId).ev(fn, arg) runs fn in the page like Playwright's page.evaluate (a returned promise is
// awaited, it counts as a user gesture, a page error is thrown here, NaN / Infinity survive the trip).
export async function devtools(url = process.env.YT_CDP ?? 'http://127.0.0.1:9334') {
  const ver = await fetch(url + '/json/version', {signal: AbortSignal.timeout(3000)}).then(r => r.json())
  const ws = new WebSocket(ver.webSocketDebuggerUrl), waiting = new Map()
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(Error('no DevTools connection to ' + url)) })
  let id = 0, closed = false, auto = null
  // The page targets in the order Playwright lists them (the launcher's youtubePage() takes the first): the order in
  // which Chrome's browser-wide auto-attach announces them (not creation order), then tabs opened while connected.
  // Target.getTargets lists them differently.
  const order = [], sessions = new Map()
  ws.onmessage = m => {
    const msg = JSON.parse(m.data), w = msg.id && waiting.get(msg.id)
    if (w) { waiting.delete(msg.id); clearTimeout(w.timer); msg.error ? w.rej(Error(msg.error.message)) : w.res(msg.result) }
    else if (msg.method === 'Target.attachedToTarget' && !msg.sessionId && msg.params.targetInfo.type === 'page') {
      const t = msg.params.targetInfo.targetId
      if (!sessions.has(t)) order.push(t)
      sessions.set(t, msg.params.sessionId)
    } else if (msg.method === 'Target.detachedFromTarget' && !msg.sessionId) {
      for (const [t, s] of sessions) if (s === msg.params.sessionId) { sessions.delete(t); order.splice(order.indexOf(t), 1) }
    }
  }
  ws.onclose = () => { closed = true; for (const w of waiting.values()) { clearTimeout(w.timer); w.rej(Error('Chrome closed the DevTools connection')) } waiting.clear() }
  const send = (method, params = {}, sessionId, ms = 15000) => closed ? Promise.reject(Error('Chrome is gone')) : new Promise((res, rej) => {
    const i = ++id, timer = ms ? setTimeout(() => { waiting.delete(i); rej(Error(method + ' timed out')) }, ms) : null
    waiting.set(i, {res, rej, timer})
    ws.send(JSON.stringify({id: i, method, params, ...(sessionId ? {sessionId} : {})}))
  })
  const NUM = (k, v) => typeof v === 'number' && !Number.isFinite(v) ? {__num: String(v)} : v
  // auto-attach as Playwright does, but never holding a new tab at start (no waitForDebuggerOnStart)
  const attachAll = () => auto ??= send('Target.setAutoAttach', {autoAttach: true, waitForDebuggerOnStart: false, flatten: true})
  async function targets() {
    await attachAll()
    const rank = t => { const i = order.indexOf(t.targetId); return i < 0 ? Infinity : i }
    return (await send('Target.getTargets')).targetInfos.filter(t => t.type === 'page').sort((a, b) => rank(a) - rank(b))
  }
  async function tab(targetId) {
    const sessionId = sessions.get(targetId) ?? (await send('Target.attachToTarget', {targetId, flatten: true})).sessionId
    const S = (method, params, ms) => send(method, params, sessionId, ms)
    const ev = async (fn, arg, ms) => {
      const expression = `(async () => JSON.stringify(await (${fn})(${arg === undefined ? '' : JSON.stringify(arg)}), ${NUM}))()`
      const r = await S('Runtime.evaluate', {expression, awaitPromise: true, returnByValue: true, userGesture: true}, ms)
      if (r.exceptionDetails) throw Error((r.exceptionDetails.exception?.description ?? r.exceptionDetails.text).split('\n')[0])
      return r.result.value === undefined ? undefined : JSON.parse(r.result.value, (k, v) => v && typeof v === 'object' && '__num' in v ? Number(v.__num) : v)
    }
    return {targetId, sessionId, send: S, ev}
  }
  const close = () => new Promise(r => { if (closed) return r(); const t = setTimeout(r, 1500); ws.addEventListener('close', () => { clearTimeout(t); r() }); ws.close() })
  // Node 24 on Windows aborts (a libuv assertion, exit 0xC0000409) on process.exit() or an uncaught error while this
  // socket is open or just closed, so a tool ends early only through exit(): close, let it settle, then exit
  const exit = async code => { await close(); await new Promise(r => setTimeout(r, 50)); process.exit(code) }
  process.on('uncaughtException', error => { console.error((error?.stack ?? String(error)).split('\n')[0]); exit(1) })
  return {send, tab, targets, close, exit}
}
