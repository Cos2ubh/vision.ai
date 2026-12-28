import http from 'node:http'
import {readFileSync, copyFileSync, constants, existsSync} from 'node:fs'
import {WebSocketServer} from 'ws'
import {pair} from './engine/lan.js'
import {shell, bundle} from './build.js'

// Keep device settings and room geometry out of the public templates.
for (const name of ['layout', 'rig']) {
  const file = 'scene/' + name + '.json'
  if (!existsSync(file)) copyFileSync('scene/' + name + '.example.json', file, constants.COPYFILE_EXCL)
}

const port = Number(process.env.PORT ?? 8420)
const local = '127.0.0.1:' + port
const phone = process.argv.includes('--lan') ? pair(port) : null
const transport = new Set(['play','restart','pause','stop','seek','brightness','volume','mute'])
const tools = new Set(['test','swap','black','white','camera','off','pattern','snap','capture'])
const wss = new WebSocketServer({noServer:true, maxPayload:64*1024*1024})

// Two output slots. Slot a is the usual output tab (bundles show/). Slot b is a second projector page the
// launcher uses to load the next show (from show-b/) while the current one plays; switching is then
// instant. Commands and /status go to the ACTIVE slot unless a slot is named, so every other tool
// keeps talking to "the" output as before.
const slots = {a: {}, b: {}}
let active = 'a'
const slotOf = s => s === 'b' ? 'b' : 'a'

function request(command, slot = active) {
  const o = slots[slot]
  if (!o.output || !o.state) throw Error('Open the output tab')
  if (o.pending) throw Error('Output busy')
  const id = o.sequence = (o.sequence ?? 0) + 1
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      o.pending = null
      reject(Error('Output timed out. Check permissions and reload.'))
      o.output?.terminate()
    }, 30000)
    o.pending = (error, frame) => {
      clearTimeout(timer)
      o.pending = null
      if (error) reject(Error(error))
      else resolve(frame || o.state)
    }
    o.output.send(JSON.stringify({...command, id}))
  })
}

wss.on('connection', (socket, slot) => {
  const o = slots[slot]
  if (o.output) return socket.close(4001, 'Only one output tab per slot allowed')
  o.output = socket
  socket.on('error', () => socket.terminate())
  socket.on('message', (data, binary) => {
    if (binary) return o.pending?.(null, data)
    try {
      const message = JSON.parse(data)
      o.state = message.state
      o.stamp = Date.now()
      if (message.id === o.sequence) o.pending?.(message.error)
    } catch { socket.terminate() }
  })
  socket.on('close', () => {
    o.output = o.state = null
    o.pending?.('Output disconnected')
  })
})

function summary(lan, slot = active) {
  const {state, stamp} = slots[slot]
  if (!state) return {live:false}
  const {title, mode, time, duration, audio, ready, brightness, volume, muted,
    full, pixels, visible, fps, error, camera, rms, underruns, view} = state
  return {live: Date.now()-stamp < 3500, title, mode, time, duration, ready,
    audio, brightness, volume, muted, full, pixels, visible, fps, rms, underruns,
    view, busy: !!camera, error: lan && error ? 'Check output' : error,
    ...(!lan && state)}
}
const brief = slot => {
  const {state, stamp} = slots[slot]
  if (!state) return null
  const {title, mode, ready, view, visible, full, error} = state
  return {live: Date.now()-stamp < 3500, title, mode, ready, view, visible, full, error}
}

async function serve(req, res, lan) {
  const host = lan ? phone.host : local
  const send = (code, body, type='application/json') => {
    res.writeHead(code, {'Content-Type':type, 'Cache-Control':'no-store',
      // the live show also reads tools/listen.py's features on ws://127.0.0.1:8441 (this computer only, never the phone remote)
      'Content-Security-Policy':"default-src 'self'; connect-src 'self' ws://"+host+(lan ? '' : ' ws://127.0.0.1:8441')+"; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'",
      'X-Content-Type-Options':'nosniff', 'Cross-Origin-Resource-Policy':'same-origin',
      'Permissions-Policy':lan ? 'camera=(), microphone=()' : 'microphone=()'})
    res.end(type === 'application/json' ? JSON.stringify(body) : body)
  }
  const deny = () => send(403, {error:'Access denied'})
  if (req.headers.host !== host || (lan && !phone.allows(req.socket.remoteAddress))) return deny()
  const origin = req.headers.origin
  if (origin && origin !== 'http://'+host) return deny()
  const url = new URL(req.url, 'http://' + host)
  const path = url.pathname
  const slot = url.searchParams.has('slot') ? slotOf(url.searchParams.get('slot')) : null
  const get = req.method === 'GET'
  if (get && path === '/remote') return send(200, readFileSync('engine/remote.html'), 'text/html; charset=utf-8')
  if (get && path === '/remote.js') return send(200, readFileSync('engine/remote.js'), 'text/javascript')
  if (lan && req.headers['x-key'] !== phone.key) return deny()
  if (req.headers['sec-fetch-site'] === 'cross-site' && path !== '/') return deny()
  if (!lan && get && path === '/') {
    const src = slot === 'b' ? '/bench.js?slot=b' : '/bench.js'
    return send(200, shell+'<canvas id="pattern" hidden></canvas><script src="'+src+'"></script></body></html>', 'text/html; charset=utf-8')
  }
  if (!lan && get && path === '/bench.js') {
    try { return send(200, await bundle(false, slot === 'b' ? 'show-b' : 'show'), 'text/javascript') }
    catch (error) {
      console.error(error.message)
      return send(500, {error:error.message})
    }
  }
  if (get && path === '/status') {
    if (lan) return send(200, summary(lan))
    return send(200, {...summary(false, slot ?? active), slot: slot ?? active, active, slots: {a: brief('a'), b: brief('b')}})
  }
  if (req.headers['x-vision-ai'] !== '1') return deny()
  if (!lan && get && path === '/pair') return send(200, phone ? {url:phone.url, qr:phone.qr} : {})
  if (req.method !== 'POST' || path !== '/command') return send(404, {error:'Unknown route'})
  try {
    let length = 0
    const chunks = []
    for await (const chunk of req) {
      length += chunk.length
      if (length > (lan ? 1024 : 48*1024*1024)) return send(413, {error:'Too large'})
      chunks.push(chunk)
    }
    const body = JSON.parse(Buffer.concat(chunks).toString())
    const {action, value, png, wait, camera} = body
    if (action === 'activate') {                  // the launcher switched the projector to this slot's page
      if (lan) return deny()
      const to = slotOf(body.slot)
      if (!slots[to].output) return send(409, {error:'Slot ' + to + ' has no output page'})
      active = to
      return send(200, {...summary(false), slot: active, active, slots: {a: brief('a'), b: brief('b')}})
    }
    const target = !lan && body.slot ? slotOf(body.slot) : active
    let command = {action, value}
    if (transport.has(action)) {
      if (['volume','brightness','seek'].includes(action) &&
          (!Number.isFinite(value) || value < 0 || value > (action === 'seek' ? 1e9 : 1)))
        return send(400, {error:'Invalid value'})
      if (slots[target].state?.camera) return send(409, {error:'Camera in use'})
    } else {
      if (lan || !tools.has(action)) return deny()
      command = {action, png, wait, camera}
    }
    const result = await request(command, target)
    if (Buffer.isBuffer(result)) return send(200, result, 'image/png')
    send(200, summary(lan, target))
  } catch (error) { send(409, {error:error.message}) }
}

const server = http.createServer((req,res) => serve(req,res,false))
server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://' + local)
  if (url.pathname !== '/output' || req.headers.host !== local ||
      req.headers.origin !== 'http://'+local) return socket.destroy()
  const slot = slotOf(url.searchParams.get('slot'))
  wss.handleUpgrade(req,socket,head, ws => wss.emit('connection',ws,slot))
})
server.listen(port, '127.0.0.1', () => {
  console.log('Output http://' + local + '/   Remote http://' + local + '/remote')
  if (phone) http.createServer((req,res) => serve(req,res,true)).listen(port, phone.address,
    () => console.log('Pair a phone on the local remote'))
})
