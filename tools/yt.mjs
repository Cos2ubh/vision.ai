// YouTube helper. YouTube runs in its own Google Chrome profile (.run/chrome-youtube-profile, DevTools
// on 9334), started here when needed. Sign in to YouTube in that window once with a YouTube Premium
// account and it stays signed in, so there are no ads. YT_CDP points the tools at another browser.
// The YouTube window lives on the LAPTOP screen.
// Nothing is downloaded or recorded: the analysis pass only stores music features (band levels,
// loudness) sampled while the video plays, silently, through Web Audio inside the YouTube page.
//   node yt.mjs account                 -> {loggedIn, premium} for the YouTube window (opens Chrome if needed)
//   node yt.mjs signin                  -> shows the window on Google's sign-in page for YouTube
//   node yt.mjs search "<query>"        -> top results (title | channel | length | url)
//   node yt.mjs load <watch-url>        -> open/navigate the YouTube window, wait out ads, then cue it: muted, paused at 0,
//                                          buffered, best settings (highest quality, Stable volume off; one "settings:"
//                                          line) and one "timing:" line (ms per phase). No video within 6 s: one reload
//                                          with 8 s more, then it fails with one line.
//   node yt.mjs load <watch-url> --new-tab -> the same in a NEW tab (a window of its own, opened behind the others
//                                          without focus); the open watch tab, which may be playing a show, is never touched,
//                                          and the lock is taken only if no live process holds it (closed again on failure)
//   node yt.mjs best                    -> the same best settings for the open video, only while it's paused
//   node yt.mjs close-others <videoId>  -> closes the other watch tabs (never an analysis tab, YouTube Music, a page
//                                          that isn't a watch page, or the last YouTube tab); prints how many
//   node yt.mjs analyze <out.json>      -> silent full pass, writes ~100 Hz features (one song in this tab, 1x;
//                                          tools/analyze-many.mjs does several at once in their own tabs, 2x)
//   node yt.mjs state | play | pause | seek <s> | mute | unmute
// YT_VIDEO=<videoId>: best / state / play / pause / seek / mute / unmute / analyze use only that video's watch tab
// (the first one); without it, the first YouTube tab that isn't an analysis tab, as always.
import {createRequire} from 'node:module'
import {writeFileSync, existsSync, mkdirSync} from 'node:fs'
import {spawn} from 'node:child_process'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {tabHolder, holdTab, isAnalysisPage, isAnalysisTarget, analysisTabs, videoOf, isWatchUrl, watchTargets, devtools} from './yt-busy.mjs'

const argv = process.argv.slice(2), NEW_TAB = argv.includes('--new-tab')
const [cmd, arg] = argv.filter(a => a !== '--new-tab')
const VIDEO = process.env.YT_VIDEO || null
// Don't pull the tab from under a running show or another tool (the launcher's own calls are allowed).
if (cmd !== 'state' && process.env.YT_LAUNCHER !== '1') {
  const h = tabHolder()
  if (h) { console.error(`YouTube is busy (${h.what}, pid ${h.pid}), so I'm not touching it`); process.exit(3) }
  const st = await fetch('http://127.0.0.1:8430/api/state', {signal: AbortSignal.timeout(1500)}).then(r => r.json()).catch(() => null)
  if (st?.ytTab && ['starting', 'playing', 'paused'].includes(st.phase)) {
    console.error(`the launcher is ${st.phase} "${st.id}" from this YouTube tab, so I'm not touching it`); process.exit(3)
  }
}
// a load into a new tab never takes over (or later drops) the lock of another live process, e.g. the show's sync
if (['load', 'analyze', 'search'].includes(cmd) && !(NEW_TAB && tabHolder())) holdTab(cmd)
const CDP_URL = process.env.YT_CDP ?? 'http://127.0.0.1:9334'
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const sleep = ms => new Promise(r => setTimeout(r, ms))
const up = () => fetch(CDP_URL + '/json/version', {signal: AbortSignal.timeout(1200)}).then(() => true, () => false)
// Chrome doesn't load a video in a hidden page of a tab that never played one, and by default it counts a window
// covered by other windows as hidden. The flags keep a covered window visible (--new-tab's window opens behind the
// others, without focus) and keep hidden tabs' timers and priority as they are (a minimised show tab).
async function startChrome(url) {
  const exe = ['C:/Program Files/Google/Chrome/Application/chrome.exe', process.env.LOCALAPPDATA + '/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'].find(existsSync)
  if (!exe) throw Error('Google Chrome not found')
  const profile = path.join(root, '.run', 'chrome-youtube-profile')   // never the everyday profile: Chrome
  mkdirSync(profile, {recursive: true})                               // refuses DevTools on that one
  spawn(exe, ['--user-data-dir=' + profile, '--remote-debugging-port=' + new URL(CDP_URL).port, '--no-first-run',
    '--no-default-browser-check', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
    '--disable-background-timer-throttling', '--window-position=80,60', '--window-size=1280,820', url],
    {detached: true, stdio: 'ignore'}).unref()
  for (let i = 0; i < 80 && !(await up()); i++) await sleep(250)
  if (!(await up())) throw Error('Chrome did not open')
}
let started = false
if (!(await up())) {
  if (process.env.YT_CDP) throw Error('no browser on ' + CDP_URL)
  await startChrome(cmd === 'load' ? 'about:blank' : 'https://www.youtube.com/'); started = true   // a load opens its video in that tab
}
const host = u => { try { return new URL(u).hostname } catch { return '' } }

// ---------- the page under control: raw DevTools for the quick commands, Playwright for the rest ----------
let cdp = null, ev, clickVisible, pressShift, ownTab = null           // ownTab: a load --new-tab's tab (closed if it fails)
const VID = () => {
  const v = document.querySelector('video'), mp = document.querySelector('#movie_player')
  return v ? {t: v.currentTime, d: v.duration, paused: v.paused, muted: v.muted, ad: !!mp?.classList.contains('ad-showing'),
    title: document.title, url: location.href} : null
}
const vid = () => ev(VID)
// one line for the caller (the launcher shows it); a cue's mute guard ends with it
async function die(message) {
  if (ev) await ev(() => { window.__visionaiCueUntil = 0 }).catch(() => {})
  if (ownTab) await cdp.send('Target.closeTarget', {targetId: ownTab}).catch(() => {})
  console.error(message)
  if (cdp) await cdp.exit(1)
  process.exit(1)
}
// Ads are muted while they run, skipped when YouTube allows it, and kept playing if they get paused
// (a paused ad never ends).
const SKIP = '.ytp-skip-ad-button, .ytp-ad-skip-button-modern, .ytp-ad-skip-button, [class*="skip-ad-button"]'
async function waitAds(maxS = 150) {
  for (let i = 0; i < maxS * 2; i++) {
    const s = await vid().catch(() => null)          // the page may be mid-navigation: just look again
    if (!s) { await sleep(500); continue }
    if (!s.ad && s.d > 0) return s
    await ev(() => {
      const v = document.querySelector('video')
      if (v && document.querySelector('#movie_player')?.classList.contains('ad-showing')) { v.muted = true; if (v.paused) v.play().catch(() => {}) }
    }).catch(() => {})
    await clickVisible(SKIP)                           // a real (trusted) click: YouTube may ignore a scripted .click() on Skip
    await sleep(500)
  }
  throw Error('ad did not finish')
}

// Best playback settings for a show, applied while the video is paused before it starts (never while it
// plays): the highest video quality offered (not "auto") and YouTube's "Stable volume" OFF (it squashes the
// music's dynamics; setDrcUserPreference(0) is what its menu toggle calls, saved in yt-player-drc-pref).
// Prints one line: quality before -> after, Stable volume before -> after. The quality switch lands once the
// new format is buffered, which happens while paused too, so this waits ~1.5 s at most, not for the switch.
async function bestSettings(waitMs = 1500) {
  const before = await ev(() => {
    const mp = document.querySelector('#movie_player'), v = document.querySelector('video')
    if (!mp?.getAvailableQualityLevels || !v) return {error: 'no YouTube player'}
    if (!v.paused) return {error: 'the video is playing, so its settings are left alone'}
    const levels = mp.getAvailableQualityLevels().filter(q => q !== 'auto'), best = levels[0]
    const out = {quality: mp.getPlaybackQuality(), label: mp.getPlaybackQualityLabel?.(), levels, best, drc: mp.getDrcUserPreference?.(), drcState: mp.getDrcState?.(),
      hqa: mp.hasHqaAudioTrack?.() ?? false}
    if (best) { mp.setPlaybackQualityRange(best, best); mp.setPlaybackQuality?.(best) }
    if (mp.setDrcUserPreference && mp.getDrcUserPreference() !== 0) mp.setDrcUserPreference(0)
    return out
  })
  if (before.error) return console.log('settings: ' + before.error)
  let after
  for (const end = performance.now() + waitMs; ;) {
    after = await ev(() => { const mp = document.querySelector('#movie_player')
      return {quality: mp.getPlaybackQuality(), label: mp.getPlaybackQualityLabel?.(), drc: mp.getDrcUserPreference?.(), drcState: mp.getDrcState?.(), paused: document.querySelector('video').paused} })
    if (!before.best || after.quality === before.best || performance.now() >= end) break
    await sleep(150)
  }
  const sv = p => p === 0 ? 'off' : p === 1 ? 'on' : String(p)
  console.log(`settings: quality ${before.quality}${before.label ? ' (' + before.label + ')' : ''} -> ${after.quality}${after.label ? ' (' + after.label + ')' : ''}` +
    (before.best && after.quality !== before.best ? ` (${before.best} asked, it lands while paused)` : '') +
    ` (best of ${before.levels.join(',')}), stable volume ${sv(before.drc)} -> ${sv(after.drc)}` +
    (after.drcState === 1 ? ' (this video has no Stable volume track)' : after.drcState === 0 ? ' (applies to this video)' : '') +
    `, audio ${before.hqa ? 'high-quality track offered' : 'standard (no high-quality track offered)'}`)
}

const QUICK = ['account', 'load', 'best', 'state', 'play', 'pause', 'seek', 'mute', 'unmute', 'close-others']
const BY_VIDEO = ['best', 'state', 'play', 'pause', 'seek', 'mute', 'unmute', 'analyze']   // YT_VIDEO picks their tab
if (QUICK.includes(cmd)) {
  cdp = await devtools(CDP_URL)
  const listed = analysisTabs()
  let pages = await cdp.targets()
  for (let i = 0; started && i < 20 && !pages.length; i++) { await sleep(100); pages = await cdp.targets() }
  // not music.youtube.com, not an analysis tab; with YT_VIDEO only that video's watch tab
  let target = VIDEO && BY_VIDEO.includes(cmd) ? watchTargets(pages, VIDEO)[0] : pages.find(t => host(t.url) === 'www.youtube.com' && !isAnalysisTarget(t, listed))
  if (started && ['account', 'load'].includes(cmd)) target = pages[0] ?? target           // the tab Chrome just opened
  async function newWindow(background) {                              // a tab in a window of its own on the laptop screen
    if (background) return (await cdp.send('Target.createTarget', {url: 'about:blank', newWindow: true, background: true, left: 60, top: 40, width: 1280, height: 820})).targetId
    const {targetId} = await cdp.send('Target.createTarget', {url: 'about:blank', newWindow: true})
    const {windowId} = await cdp.send('Browser.getWindowForTarget', {targetId})
    await cdp.send('Browser.setWindowBounds', {windowId, bounds: {windowState: 'normal'}})
    await cdp.send('Browser.setWindowBounds', {windowId, bounds: {left: 60, top: 40, width: 1280, height: 820}})
    return targetId
  }
  async function attach(targetId) {
    const tab = await cdp.tab(targetId)
    ev = tab.ev
    clickVisible = async sel => {
      const at = await ev(sel => {
        for (const e of document.querySelectorAll(sel)) {
          const r = e.getBoundingClientRect(), cs = getComputedStyle(e)
          if (r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none') return {x: r.x + r.width / 2, y: r.y + r.height / 2}
        }
        return null
      }, sel).catch(() => null)
      if (at) for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased'])
        await tab.send('Input.dispatchMouseEvent', {type, x: at.x, y: at.y, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: 1}).catch(() => {})
    }
    pressShift = async () => {
      for (const type of ['rawKeyDown', 'keyUp'])
        await tab.send('Input.dispatchKeyEvent', {type, key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16, nativeVirtualKeyCode: 16, modifiers: type === 'keyUp' ? 0 : 8}).catch(() => {})
    }
    return tab
  }

  if (cmd === 'account') {
    const tab = await attach(target?.targetId ?? await newWindow(false))
    if (host(target?.url) !== 'www.youtube.com') await tab.send('Page.navigate', {url: 'https://www.youtube.com/'}, 30000)
    // signed in or not is known early (ytcfg); the topbar with the Premium logo comes a moment later
    for (let end = performance.now() + 20000, seen = 0; performance.now() < end; await sleep(100)) {
      const s = await ev(() => ({li: window.ytcfg?.data_?.LOGGED_IN, top: !!window.ytInitialData?.topbar})).catch(() => null)
      if (s?.li === undefined) continue
      seen ||= performance.now()
      if (s.top || s.li === false || performance.now() - seen > 4000) break
    }
    console.log(JSON.stringify(await ev(() => ({
      loggedIn: window.ytcfg?.data_?.LOGGED_IN === true,
      premium: /PREMIUM/i.test(JSON.stringify(window.ytInitialData?.topbar?.desktopTopbarRenderer?.logo ?? {})),
    }))))
  } else if (cmd === 'load') {
    if (!arg) await die('usage: node yt.mjs load <watch-url> [--new-tab]')
    const T = {}
    let tLast = 0, tries = 0
    const lap = name => { const now = performance.now(); T[name] = (T[name] ?? 0) + now - tLast; tLast = now }
    const notes = [], want = videoOf(arg)
    if (NEW_TAB && !started && want && watchTargets(pages, want).length)
      notes.push(`note: ${want} was open in another tab already; YT_VIDEO=${want} takes either of the two, so close one (close-others ${want} keeps one)`)
    const targetId = NEW_TAB && !started ? (ownTab = await newWindow(true)) : target?.targetId ?? await newWindow(false)
    const tab = await attach(targetId)
    const was = NEW_TAB && !started ? 'about:blank' : target?.url ?? 'about:blank'
    // Muted from the first frame: at document start the player's stored volume says muted (before YouTube reads it;
    // also the tab's own session copy, if it has one), and while the cue runs (20 s at most) any play or unmute is
    // forced muted. The cue's end clears it; so does ytsync. (Page.enable is needed for the script to run.)
    await tab.send('Page.enable')
    await tab.send('Page.addScriptToEvaluateOnNewDocument', {source: `(${() => {
      if (location.hostname === 'www.youtube.com') {
        const now = Date.now(), muted = JSON.stringify({data: JSON.stringify({volume: 100, muted: true}), expiration: now + 2592e6, creation: now})
        try { localStorage.setItem('yt-player-volume', muted) } catch {}
        try { if (sessionStorage.getItem('yt-player-volume') !== null) sessionStorage.setItem('yt-player-volume', muted) } catch {}
      }
      window.__visionaiCueUntil = Date.now() + 20000
      const quiet = e => { if (Date.now() < window.__visionaiCueUntil && e.target instanceof HTMLMediaElement && !e.target.muted) e.target.muted = true }
      document.addEventListener('play', quiet, true); document.addEventListener('volumechange', quiet, true)
    }})()`})
    const quiet = () => ev(() => {                                     // start muted: no blip through the speakers
      const now = Date.now()
      try { localStorage.setItem('yt-player-volume', JSON.stringify({data: JSON.stringify({volume: 100, muted: true}), expiration: now + 2592e6, creation: now})) } catch {}
      const v = document.querySelector('video'), mp = document.querySelector('#movie_player')
      mp?.mute?.(); if (v) v.muted = true
    }).catch(() => {})
    // Chrome doesn't load a video while its page is hidden (a minimised window, a background tab, or a covered window
    // when Chrome runs without the flags above) if that tab has never played one. A hidden fresh tab is shown before
    // it navigates; a hidden tab that showed a video before (the show's minimised tab loads fine) only if its video
    // still has no metadata 4 s after the page committed. A window restored for that is minimised again after.
    let unhidden = false, reMinimise = null
    const fresh = (NEW_TAB && !started) || !target || !isWatchUrl(was)
    const visible = async () => (await ev(() => document.visibilityState).catch(() => 'visible')) === 'visible'
    async function unhide() {
      unhidden = true
      const {windowId, bounds} = await cdp.send('Browser.getWindowForTarget', {targetId})
      if (bounds.windowState === 'minimized') {
        await cdp.send('Browser.setWindowBounds', {windowId, bounds: {windowState: 'normal'}})
        for (let i = 0; i < 6 && !(await visible()); i++) await sleep(50)
        if (await visible()) { reMinimise = windowId; return notes.push('note: showed the minimised YouTube window for a moment so the video loads') }
      }
      await cdp.send('Target.activateTarget', {targetId})
      notes.push('note: brought the YouTube window to the front so the video loads' + (NEW_TAB ? ' (start the YouTube Chrome from tools/yt.mjs so a new tab loads behind the others)' : ''))
    }
    if (fresh && !(await visible())) await unhide()
    lap('connect')
    // Fail fast: the watch page's <video> with its metadata within 6 s, else one reload with 8 s more, else one line.
    const LOOK = () => {
      const v = document.querySelector('video'), mp = document.querySelector('#movie_player'), ps = mp?.getPlayerResponse?.()?.playabilityStatus
      return {el: !!v, d: v ? v.duration : 0, hidden: document.visibilityState === 'hidden',
        bad: ps?.status && ps.status !== 'OK' ? ps.status + (ps.reason ? ' (' + ps.reason + ')' : '') : null}
    }
    let ready = false, bad = null
    for (const ms of [6000, 8000]) {
      tries++
      const end = performance.now() + ms
      // an error here (e.g. net::ERR_ABORTED when the page redirects) doesn't mean no page: look anyway
      const nav = await tab.send('Page.navigate', {url: arg}, ms).catch(error => ({errorText: error.message}))
      const committed = performance.now()
      lap('navigate')
      if (nav.errorText) bad = 'navigation ' + nav.errorText
      for (let shifted = false; performance.now() < end; await sleep(100)) {
        const l = await ev(LOOK).catch(() => null)                         // mid-navigation: just look again
        if (l?.el && !shifted) { shifted = true; await quiet(); await pressShift() }   // a trusted gesture so audio may start
        if (l?.d > 0) { ready = true; break }                              // (a click on the player would pause it, or open an ad)
        if (l?.bad) { bad = 'YouTube says ' + l.bad; break }
        if (l?.hidden && !unhidden && performance.now() - committed > 4000) await unhide()
      }
      lap('video')
      if (ready) break
    }
    if (!ready) await die(`YouTube load failed: ${bad ?? 'no video with its metadata within 6 s, nor within 8 s after a reload'}`)
    await waitAds()                                                      // at once when there is no ad
    lap('video')
    // Cue: muted, paused at 0, buffered. YouTube's player autoplays (muted here). Paused before it has really started,
    // its autoplay stays pending and starts the video again seconds later; so the player is let start (or started, if
    // it sits paused without having started, as it does in a hidden tab), then paused through its own API, seeked to 0,
    // and held until it stays so for two looks in a row.
    const STEP = hold => {
      const v = document.querySelector('video'), mp = document.querySelector('#movie_player')
      if (!v) throw Error('no video')
      window.__visionaiCueUntil = Date.now() + 20000
      if (!v.muted) { mp?.mute?.(); v.muted = true }
      if (hold && (!v.paused || mp?.getPlayerState?.() === 1)) { mp?.pauseVideo?.(); v.pause() }
      if (hold && v.currentTime > 0) v.currentTime = 0
      return {ps: mp?.getPlayerState?.(), paused: v.paused, t: v.currentTime, rs: v.readyState, seeking: v.seeking}
    }
    let last = null                                                      // the last look, for the timing line
    const cue = async ms => {
      const end = performance.now() + ms
      for (let nudged = 0; performance.now() < end; await sleep(40)) {  // playing (1), or paused after it played (2)
        const s = last = await ev(STEP, false).catch(() => null)
        if (!s) continue                                                 // YouTube sometimes reloads the page once
        if (s.ps === undefined || (s.ps === 1 && !s.paused) || (s.ps === 2 && s.paused)) break
        if (s.paused && s.rs >= 1 && performance.now() - nudged > 400) { nudged = performance.now(); await ev(() => document.querySelector('#movie_player')?.playVideo?.()).catch(() => {}) }
      }
      let ok = 0
      for (; performance.now() < end && ok < 2; await sleep(60)) {
        const s = last = await ev(STEP, true).catch(() => null)
        ok = s?.paused && s.t === 0 && !s.seeking && s.rs >= 3 && [undefined, 2, 5].includes(s.ps) ? ok + 1 : 0
      }
      return ok >= 2
    }
    const buffered = await cue(3000)
    lap('pause')
    await bestSettings().catch(error => console.log('settings: not applied (' + error.message.split('\n')[0] + ')'))
    const h = await ev(STEP, false).catch(() => null)                  // still cued after the settings?
    if (!(h?.paused && h.t === 0)) await cue(1500)
    await ev(() => { window.__visionaiCueUntil = 0 }).catch(() => {})
    if (reMinimise) await cdp.send('Browser.setWindowBounds', {windowId: reMinimise, bounds: {windowState: 'minimized'}}).catch(() => {})
    lap('settings')
    for (const n of notes) console.log(n)
    console.log(`timing: connect ${Math.round(T.connect)} ms, navigate ${Math.round(T.navigate)} ms, video ${Math.round(T.video)} ms, pause ${Math.round(T.pause)} ms,` +
      ` settings ${Math.round(T.settings)} ms, total ${Math.round(performance.now())} ms` + (started ? ', Chrome started' : '') + (NEW_TAB ? ', new tab' : '') +
      (tries > 1 ? ', reloaded once' : '') + (buffered ? '' : `, not settled in 3 s (last look: ${JSON.stringify(last)})`))
    console.log(JSON.stringify(await vid()))
  } else if (cmd === 'close-others') {                                 // after the show moved to this video's tab
    const id = videoOf(arg) ?? arg
    if (!id) await die('usage: node yt.mjs close-others <videoId>')
    const keep = watchTargets(pages, id)[0]                            // the tab YT_VIDEO=<id> uses
    if (!keep) await die(`no YouTube tab for video ${id}, so no tab was closed`)
    // only www.youtube.com watch tabs; the kept one is a YouTube tab, so the last one never goes
    let n = 0
    for (const t of pages.filter(t => t !== keep && isWatchUrl(t.url) && !isAnalysisTarget(t, listed)))
      if (await cdp.send('Target.closeTarget', {targetId: t.targetId}).then(r => r.success !== false, () => false)) n++
    console.log(`closed ${n} other YouTube tab${n === 1 ? '' : 's'}, kept ${id}`)
  } else {
    if (!target) await die('Error: ' + (VIDEO && BY_VIDEO.includes(cmd) ? 'no YouTube tab for video ' + VIDEO : 'no YouTube window'))
    await attach(target.targetId)
    if (cmd === 'best') await bestSettings()                         // the show's video is already open and paused
    else {
      if (cmd === 'play') await ev(() => document.querySelector('video').play())
      if (cmd === 'pause') await ev(() => document.querySelector('video').pause())
      if (cmd === 'seek') await ev(t => { document.querySelector('video').currentTime = t }, Number(arg))
      if (cmd === 'mute' || cmd === 'unmute') await ev(m => { document.querySelector('video').muted = m }, cmd === 'mute')
      console.log(JSON.stringify(await vid()))
    }
  }
  await cdp.close()
} else {
  const require = createRequire(new URL('../package.json', import.meta.url))
  const {chromium} = require('playwright-core')
  const browser = await chromium.connectOverCDP(CDP_URL)
  const ctx = browser.contexts()[0]
  let page = null                                                      // not music.youtube.com, not an analysis tab
  for (const p of ctx.pages()) if (host(p.url()) === 'www.youtube.com' && !(VIDEO && BY_VIDEO.includes(cmd) && videoOf(p.url()) !== VIDEO) && !(await isAnalysisPage(p))) { page = p; break }
  ev = (fn, a) => page.evaluate(fn, a)
  clickVisible = async sel => { const b = page.locator(sel).first(); if (await b.isVisible().catch(() => false)) await b.click({timeout: 1500}).catch(() => {}) }

  async function ensurePage() {
    if (page) return page
    const cdp = await browser.newBrowserCDPSession()
    const {targetId} = await cdp.send('Target.createTarget', {url: 'about:blank', newWindow: true})
    const {windowId} = await cdp.send('Browser.getWindowForTarget', {targetId})
    await cdp.send('Browser.setWindowBounds', {windowId, bounds: {windowState: 'normal'}})
    await cdp.send('Browser.setWindowBounds', {windowId, bounds: {left: 60, top: 40, width: 1280, height: 820}})
    for (let i = 0; i < 20 && !page; i++) { await new Promise(r => setTimeout(r, 200)); page = ctx.pages().find(p => p.url() === 'about:blank') }
    return page
  }
  async function showWindow() {
    const s = await browser.newBrowserCDPSession(), ps = await ctx.newCDPSession(page)
    const {targetInfo} = await ps.send('Target.getTargetInfo')
    const {windowId} = await s.send('Browser.getWindowForTarget', {targetId: targetInfo.targetId})
    await s.send('Browser.setWindowBounds', {windowId, bounds: {windowState: 'normal'}})
    await page.bringToFront()
  }

  if (cmd === 'signin') {
    await ensurePage()
    await page.goto('https://accounts.google.com/ServiceLogin?service=youtube&continue=' + encodeURIComponent('https://www.youtube.com/'))
    await showWindow()
    console.log('sign in to YouTube in the Chrome window')
  } else if (cmd === 'search') {
    await ensurePage()
    await page.goto('https://www.youtube.com/results?search_query=' + encodeURIComponent(arg), {waitUntil: 'domcontentloaded'})
    await page.waitForSelector('ytd-video-renderer', {timeout: 20000})
    const rows = await page.evaluate(() => [...document.querySelectorAll('ytd-video-renderer')].slice(0, 10).map(r => [
      r.querySelector('#video-title')?.textContent.trim(), r.querySelector('#channel-name a, ytd-channel-name a')?.textContent.trim(),
      r.querySelector('badge-shape .yt-badge-shape__text, ytd-thumbnail-overlay-time-status-renderer #text, .badge-shape-wiz__text')?.textContent.trim(),
      r.querySelector('a#thumbnail')?.href?.split('&')[0]]))
    rows.forEach((r, i) => console.log(i, r.join(' | ')))
  } else if (cmd === 'analyze') {
    if (!page) throw Error('load a video first')
    await waitAds()
    const beat = () => page.evaluate(() => { window.__visionaiBeat = Date.now() }).catch(() => {})
    await beat()
    const heart = setInterval(beat, 1000)                              // the page stops by itself if this process dies
    const res = await page.evaluate(async () => {
      window.__visionaiCueUntil = 0                                      // a load's mute guard would silence the pass
      const v = document.querySelector('video')
      v.pause(); v.currentTime = 0
      const ac = window.__visionaiAC ?? (window.__visionaiAC = new AudioContext())
      const src = window.__visionaiSrc ?? (window.__visionaiSrc = ac.createMediaElementSource(v))
      const an = ac.createAnalyser(); an.fftSize = 2048; an.smoothingTimeConstant = 0
      src.disconnect(); src.connect(an)                                  // NOT to the speakers: a silent pass
      document.querySelector('#movie_player')?.unMute?.(); v.muted = false; v.volume = 1   // the analyser needs the real signal
      await ac.resume()
      const sr = ac.sampleRate, nb = an.frequencyBinCount, bins = new Float32Array(nb), td = new Float32Array(an.fftSize)
      const edges = Array.from({length: 33}, (_, i) => 40 * Math.pow(11000 / 40, i / 32))
      const bandBins = edges.slice(0, 32).map((lo, i) => [Math.max(1, Math.floor(lo / (sr / 2) * nb)), Math.max(Math.floor(lo / (sr / 2) * nb) + 1, Math.floor(edges[i + 1] / (sr / 2) * nb))])
      const frames = []
      await new Promise(r => setTimeout(r, 300))
      await v.play()
      await new Promise(done => {
        const iv = setInterval(() => {
          if (v.ended || v.currentTime >= v.duration - .05) { clearInterval(iv); done() }
          if (Date.now() - (window.__visionaiBeat ?? Date.now()) > 5000) { v.pause(); clearInterval(iv); done(); return }   // orphaned
          if (v.paused) { v.play().catch(() => {}); return }
          an.getFloatFrequencyData(bins); an.getFloatTimeDomainData(td)
          let e = 0; for (let i = 0; i < td.length; i++) e += td[i] * td[i]
          const row = [Math.round(v.currentTime * 1000) / 1000, Math.round(Math.sqrt(e / td.length) * 10000) / 10000]
          for (const [a, b] of bandBins) { let p = 0; for (let k = a; k < b; k++) p += Math.pow(10, bins[k] / 10); row.push(Math.round(10 * Math.log10(p / (b - a) + 1e-12) * 10) / 10) }
          frames.push(row)
        }, 10)
      })
      v.pause()
      v.muted = true; document.querySelector('#movie_player')?.mute?.()   // stays quiet until a show sets its level
      src.disconnect(); src.connect(ac.destination)                      // back to normal playback
      return {duration: v.duration, title: document.title, url: location.href, rate: sr, edges, frames}
    })
    clearInterval(heart)
    writeFileSync(arg, JSON.stringify(res))
    console.log('frames', res.frames.length, 'duration', res.duration, res.title)
  } else {
    if (!page) throw Error('no YouTube window')
    console.log(JSON.stringify(await vid()))
  }
  await browser.close()
}
