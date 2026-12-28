// "Live": any song the laptop plays gets a show at once, directed in real time from the sound itself (see show.js
// and director.js). The music comes from tools/listen.py (`listen.py --ws`, WASAPI loopback) over a WebSocket on
// 127.0.0.1:8441; the show is endless (duration null) and silent itself.
// Per song, the launcher writes live.json next to this file (git-ignored; without it, live.default.json: neutral):
//   {"title": "...", "artist": "...", "colors": ["#rrggbb", "#rrggbb", "#rrggbb"], "delayMs": 180}
// title -> the neon sign, colors -> the palette, delayMs -> how long after the audio engine the speaker plays the sound
// (the output latency: ~150-300 ms over Bluetooth, ~0 wired). Optional "url" overrides the listener's address.
// Headless checks without audio: tools/live-feed.mjs replays a library show's analysis as live frames.
import * as F from './features.js'
import {liveDrivers} from '../effects/core.js'
import {makeLiveShow} from './show.js'
/* global __LAYOUT__ */
const pick = suffix => { try { return require(`./live${suffix}.json`) } catch { return null } }   // optional, read at bundle time
const meta = pick('') ?? pick('.default') ?? {}
const music = liveDrivers({url: meta.url ?? 'ws://127.0.0.1:8441', delayMs: Number(meta.delayMs) || 0})
const S = makeLiveShow({music, meta, features: F, layout: __LAYOUT__})

export const title = 'Live'
export const duration = null
export const seed = S.seed, uniforms = S.uniforms, frame = S.frame, shader = S.shader
export const live = {director: S.director, music: S.music}   // for checks: live.music.status(), live.director.state() / .events
