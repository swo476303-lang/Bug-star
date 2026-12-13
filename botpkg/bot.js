// Starr nova self-hosted Bedrock server + bot, runs on GitHub Actions.
// Downloads BDS (online-mode=false, nethernet), exposes signalling via
// bore.pub (deterministic ports first) + cloudflared, bot joins via
// localhost HTTP signalling (vanillaClient style), status is written back
// to the public repo STATUS.json with the Actions GITHUB_TOKEN and also
// emitted as ::notice annotations (publicly readable). States are kept
// separate: ADDRESS / JOINED / SPAWNED / ERROR. An address is only
// trustworthy once state=SPAWNED.
const { spawn, execSync } = require('child_process')
const fs = require('fs')
const http = require('http')
const path = require('path')

const REPO = 'swo476303-lang/Bug-star'
const NTFY = 'https://ntfy.sh/starrnova-mc-9f3k7x2q8w'
let ghToken = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || null
if (!ghToken) {
  try {
    const cfg = fs.readFileSync(path.join(process.cwd(), '..', '.git', 'config'), 'utf8')
    const m = cfg.match(/AUTHORIZATION: basic ([A-Za-z0-9+/=]+)/i)
    if (m) ghToken = Buffer.from(m[1], 'base64').toString().split(':').slice(1).join(':')
  } catch {}
}
console.log('[status] github token present:', !!ghToken)

const status = {
  state: 'STARTING', address_bore: null, address_cf: null,
  joined: false, spawned: false, players: null, attempt: 0,
  error: null, run_id: process.env.GITHUB_RUN_ID || null,
  updated_at: new Date().toISOString()
}
let pubChain = Promise.resolve()
let statusSha = null
async function writeStatusFile () {
  if (!ghToken) { console.log('[status] no token, cannot write STATUS.json'); return }
  const headers = { authorization: 'Bearer ' + ghToken, accept: 'application/vnd.github+json', 'content-type': 'application/json', 'user-agent': 'starrbot' }
  const api = `https://api.github.com/repos/${REPO}/contents/STATUS.json`
  for (let i = 0; i < 3; i++) {
    try {
      const g = await fetch(api + '?ref=main', { headers })
      if (g.status === 200) statusSha = (await g.json()).sha
      else if (g.status === 404) statusSha = null
      else console.log('[status] GET STATUS.json', g.status)
      const body = { message: `status ${status.state} ${status.address_bore || ''} spawned=${status.spawned} [skip ci]`, branch: 'main', content: Buffer.from(JSON.stringify(status, null, 2) + '\n').toString('base64') }
      if (statusSha) body.sha = statusSha
      const r = await fetch(api, { method: 'PUT', headers, body: JSON.stringify(body) })
      const j = await r.json().catch(() => ({}))
      console.log('[status] PUT STATUS.json', r.status, j.message || (j.content && j.content.sha) || '')
      if (r.status < 300) { statusSha = j.content && j.content.sha; return }
      if (r.status === 409 || r.status === 422) { statusSha = null; continue }
      return
    } catch (e) { console.log('[status] write failed', e.message) }
  }
}
function publish (state, extra = {}) {
  Object.assign(status, extra)
  if (state) status.state = state
  status.updated_at = new Date().toISOString()
  const line = JSON.stringify(status)
  console.log('[publish]', line)
  console.log(`::notice title=MCSTATUS::${line.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')}`)
  try { fetch(NTFY, { method: 'POST', body: line }).catch(() => {}) } catch {}
  pubChain = pubChain.then(writeStatusFile).catch(() => {})
}
const sh = (cmd) => { console.log('[sh]', cmd); execSync(cmd, { stdio: 'inherit' }) }

function patch12670 () {
  const versions = require('minecraft-data/minecraft-data/data/bedrock/common/protocolVersions.json')
  if (!versions.some(v => v.minecraftVersion === '1.26.70')) {
    versions.unshift({ version: 2259, minecraftVersion: '1.26.70', majorVersion: '1.26', releaseType: 'release' })
  }
  const data = require('minecraft-data/data.js')
  if (!data.bedrock['1.26.70']) data.bedrock['1.26.70'] = data.bedrock['1.26.60']
  const protocol = require('minecraft-data/minecraft-data/data/bedrock/1.26.60/protocol.json')
  const t = protocol.types
  const ns = t.packet_network_settings[1]
  if (!ns.some(f => f.name === 'sctp_recovery_profile')) ns.push({ name: 'sctp_recovery_profile', type: 'u8' })
  const rps = t.packet_resource_pack_stack[1].find(f => f.name === 'has_editor_packs')
  if (rps) { rps.name = 'editor_pack_types'; rps.type = 'u8' }
  const sg = t.packet_start_game[1]
  if (!sg.some(f => f.name === 'managed_chat')) {
    sg.push({ name: 'managed_chat', type: ['option', ['container', [{ name: 'enabled', type: 'bool' }]]] })
  }
}
patch12670()
const bedrock = require('bedrock-protocol')

const host = '127.0.0.1'
const port = 19132
const username = 'StarrNovaBot'
let attempt = 0
let spawnedOnce = false

function localHttp (method, p, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host, port, path: p, method, timeout: 30000, headers: body ? { 'content-type': 'application/sdp' } : {} }, (res) => {
      let d = ''; res.on('data', c => { d += c }); res.on('end', () => resolve({ status: res.statusCode, body: d }))
    })
    req.on('error', reject); req.on('timeout', () => req.destroy(new Error('timeout')))
    if (body) req.write(body)
    req.end()
  })
}

// HTTP signalling exactly like bedrock-protocol tools/vanillaClient.js:
// wait for ICE complete, keep the offline identity line from the offer,
// POST the full local SDP, strip identity from the answer, handleAnswer.
function installHttpSignalling (client) {
  const nc = client.connection.nethernet
  let offerSent = false
  nc.signalHandler = (signal) => {
    if (signal.type !== 'CONNECTREQUEST' || offerSent) return
    offerSent = true
    ;(async () => {
      const rtc = nc.rtcConnection
      if (rtc.iceGatheringState !== 'complete') {
        await new Promise((resolve, reject) => {
          const to = setTimeout(() => reject(new Error('ICE gathering timeout')), 20000)
          rtc.addEventListener('icegatheringstatechange', () => {
            if (rtc.iceGatheringState === 'complete') { clearTimeout(to); resolve() }
          })
        })
      }
      const identity = signal.data.split(/\r?\n/).find(l => l.startsWith('a=identity:'))
      if (!identity) throw new Error('offer missing offline identity')
      const sdpOffer = rtc.localDescription.sdp.replace(/^m=/m, `${identity}\r\nm=`)
      const r = await localHttp('POST', `/v1/join/${nc.networkId}`, sdpOffer)
      console.log('[sig] answer', r.status, 'len', r.body.length, r.body.slice(0, 120))
      if (r.status >= 400 || !r.body.startsWith('v=')) throw new Error('signalling rejected HTTP ' + r.status + ' ' + r.body.slice(0, 160))
      const sdp = r.body.split(/\r?\n/).filter(l => !l.startsWith('a=identity:')).join('\r\n')
      await nc.handleAnswer({ data: sdp, networkId: nc.serverNetworkId })
      console.log('[sig] answer applied')
    })().catch(e => {
      console.log('[sig] ERROR', e.message)
      publish(spawnedOnce ? 'SPAWNED' : 'ERROR', { error: 'sig: ' + e.message })
      try { client.close() } catch {}
    })
  }
  nc._externalSignaling = true
  if (nc._pendingConnect) { nc._pendingConnect = false; nc.startOffer() }
}

function startBot () {
  attempt++
  status.attempt = attempt
  console.log(`[bot] attempt ${attempt}`)
  let client
  try {
    client = bedrock.createClient({
      host, port, username, offline: true, version: '1.26.70',
      transport: 'nethernet', nethernet: { signalling: 'http', networkId: 1n },
      skipPing: true, connectTimeout: 90000, pingTimeout: 15000
    })
  } catch (e) {
    console.error('[bot] create failed', e.message)
    publish('ERROR', { error: 'create: ' + e.message })
    return setTimeout(startBot, 20000)
  }
  client.prependOnceListener('session', () => { try { client.createClientChain(null, true) } catch (e) { console.log('[bot] chain', e.message) } })
  if (client.connection) { try { installHttpSignalling(client) } catch (e) { console.log('[sig] install failed', e.message) } } else client.once('connect_allowed', () => { try { installHttpSignalling(client) } catch (e) { console.log('[sig] install failed', e.message) } })
  let myPos = null; let target = null; let spawned = false; let tick = 0n; let myRuntimeId = null
  const chat = (message) => {
    try {
      client.queue('text', { needs_translation: false, category: 'authored', type: 'chat', source_name: client.username || username, message, xuid: '', platform_chat_id: '', has_filtered_message: false })
      console.log('[bot] chat:', message)
    } catch (e) { console.error('chat failed', e.message) }
  }
  client.on('join', () => { console.log('[bot] JOINED'); publish(spawnedOnce ? 'SPAWNED' : 'JOINED', { joined: true }) })
  client.on('spawn', () => {
    spawned = true; spawnedOnce = true
    console.log('[bot] SPAWNED', JSON.stringify(myPos))
    publish('SPAWNED', { joined: true, spawned: true, error: null })
    setTimeout(() => chat('我來了 這是我開的伺服器 我先進來等你'), 2000)
  })
  client.on('start_game', (p) => { myRuntimeId = p.runtime_entity_id; myPos = p.player_position })
  client.on('add_player', (p) => {
    console.log('[bot] player seen', p.username)
    if (p.username !== username) { target = { runtimeId: String(p.runtime_id), position: p.position, name: p.username }; setTimeout(() => chat('你來了 我在這裡陪你'), 1500) }
  })
  client.on('move_player', (p) => {
    const id = String(p.runtime_id)
    if (id === String(myRuntimeId)) { myPos = p.position; return }
    if (target && target.runtimeId === id) target.position = p.position
  })
  client.on('text', (p) => {
    if (!p.message || p.source_name === username) return
    if (p.message.includes('你好')) chat('你好呀 我在這裡陪你')
  })
  client.on('kick', (p) => { console.log('[bot] KICK', JSON.stringify(p)); publish(spawnedOnce ? 'SPAWNED' : 'ERROR', { error: 'kick: ' + JSON.stringify(p).slice(0, 200) }) })
  client.on('disconnect', (p) => console.log('[bot] DISCONNECT', JSON.stringify(p)))
  client.on('error', (e) => { console.log('[bot] ERROR', e && e.message); if (!spawned) publish('ERROR', { error: 'client: ' + (e && e.message) }) })
  let closed = false
  client.on('close', () => {
    if (closed) return; closed = true
    console.log('[bot] closed spawned=' + spawned)
    if (!spawnedOnce) publish('ERROR', { error: 'closed before spawn attempt ' + attempt })
    setTimeout(startBot, spawned ? 10000 : 15000)
  })
  const moveTimer = setInterval(() => {
    if (closed) return clearInterval(moveTimer)
    if (!spawned || !myPos || !target || !target.position) return
    const dest = target.position
    const dx = dest.x - myPos.x; const dz = dest.z - myPos.z
    const dist = Math.hypot(dx, dz); tick++
    const yaw = Math.atan2(-dx, dz) * 180 / Math.PI
    const moving = dist > 2.5; const step = moving ? 0.22 : 0
    if (moving) myPos = { x: myPos.x + (dx / dist) * step, y: myPos.y, z: myPos.z + (dz / dist) * step }
    try {
      client.queue('player_auth_input', {
        pitch: 0, yaw, position: myPos, move_vector: { x: 0, z: moving ? 1 : 0 }, head_yaw: yaw,
        input_data: moving ? ['up'] : [], input_mode: 'mouse', play_mode: 'normal', interaction_model: 'crosshair',
        interact_rotation: { x: 0, z: 0 }, tick,
        delta: { x: moving ? (dx / dist) * step : 0, y: 0, z: moving ? (dz / dist) * step : 0 },
        analogue_move_vector: { x: 0, z: moving ? 1 : 0 }, camera_orientation: { x: 0, y: 0, z: 1 },
        raw_move_vector: { x: 0, z: moving ? 1 : 0 }
      })
    } catch {}
  }, 50)
}

function spawnBore (ports) {
  if (!ports.length) { publish(status.state, { error: 'bore all ports failed' }); return }
  const p = ports[0]
  const args = ['local', '19132', '--to', 'bore.pub']
  if (p) args.push('--port', String(p))
  console.log('[bore] trying', args.join(' '))
  const bore = spawn('./bore', args)
  let got = false
  const onData = d => {
    const s = String(d); process.stdout.write('[bore] ' + s)
    const m = s.match(/bore\.pub:(\d+)/)
    if (m && !got) { got = true; publish(spawnedOnce ? 'SPAWNED' : 'ADDRESS', { address_bore: 'bore.pub:' + m[1] }) }
  }
  bore.stdout.on('data', onData); bore.stderr.on('data', onData)
  bore.on('exit', c => {
    console.log('[bore] exit', c, 'got', got)
    if (!got) spawnBore(ports.slice(1))
    else setTimeout(() => spawnBore(ports), 5000)
  })
}

async function main () {
  publish('STARTING')
  const dir = path.join(process.cwd(), 'bds')
  fs.mkdirSync(dir, { recursive: true })
  const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
  let urls = []
  try {
    const r = await fetch('https://net-secondary.web.minecraft-services.net/api/v1.0/download/links')
    const j = await r.json()
    urls = (j.result?.links || []).filter(l => /linux/i.test(l.downloadType || '') && !/preview/i.test(l.downloadType || '')).map(l => l.link)
  } catch (e) { console.log('links api failed', e.message) }
  for (const v of ['1.26.70.3', '1.26.70.2', '1.26.70.1', '1.26.66.1']) urls.push(`https://www.minecraft.net/bedrockdedicatedserver/bin-linux/bedrock-server-${v}.zip`)
  let got = null
  for (const u of urls) {
    try { sh(`curl -fsSL -A "${UA}" --retry 2 -o bds.zip "${u}"`); got = u; break } catch { console.log('[bds] failed', u) }
  }
  if (!got) { publish('ERROR', { error: 'BDS download failed' }); process.exit(1) }
  sh('cd bds && unzip -oq ../bds.zip && chmod +x bedrock_server')
  let props = fs.readFileSync(path.join(dir, 'server.properties'), 'utf8')
  const set = (k, v) => { props = props.replace(new RegExp('^' + k + '=.*$', 'm'), `${k}=${v}`) }
  set('server-name', 'StarrWorld'); set('gamemode', 'survival'); set('difficulty', 'easy')
  set('max-players', '10'); set('online-mode', 'false'); set('allow-list', 'false')
  set('server-port', '19132'); set('transport', 'nethernet'); set('level-name', 'StarrWorld')
  set('enable-lan-visibility', 'true')
  fs.writeFileSync(path.join(dir, 'server.properties'), props)

  const bds = spawn('./bedrock_server', [], { cwd: dir, env: { ...process.env, LD_LIBRARY_PATH: '.' } })
  bds.stdout.on('data', d => process.stdout.write('[bds] ' + d))
  bds.stderr.on('data', d => process.stdout.write('[bds-err] ' + d))
  bds.on('exit', c => { publish('ERROR', { error: 'BDS exited ' + c }); process.exit(1) })

  let up = false
  for (let i = 0; i < 60; i++) {
    await new Promise(r => setTimeout(r, 2000))
    try { const r = await localHttp('GET', '/v1/join'); console.log('[bds] join info', r.status, r.body.slice(0, 200)); if (r.status === 200) { up = true; break } } catch (e) { console.log('[bds] not up yet', e.message) }
  }
  if (!up) { publish('ERROR', { error: 'BDS signalling never came up' }); process.exit(1) }
  publish('ADDRESS', { error: null })

  try {
    sh('curl -fsSL -o bore.tar.gz https://github.com/ekzhang/bore/releases/download/v0.5.2/bore-v0.5.2-x86_64-unknown-linux-musl.tar.gz && tar xzf bore.tar.gz && chmod +x bore')
    spawnBore([28473, 39132, 47531, 0])
  } catch (e) { publish(status.state, { error: 'bore dl: ' + e.message }) }

  try {
    sh('curl -fsSL -o cloudflared https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 && chmod +x cloudflared')
    const cf = spawn('./cloudflared', ['tunnel', '--no-autoupdate', '--url', 'http://localhost:19132'])
    const onData = d => {
      const s = String(d); process.stdout.write('[cf] ' + s)
      const m = s.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/)
      if (m && !status.address_cf) publish(spawnedOnce ? 'SPAWNED' : 'ADDRESS', { address_cf: m[0].replace('https://', '') + ':443' })
    }
    cf.stdout.on('data', onData); cf.stderr.on('data', onData)
  } catch (e) { console.log('cloudflared failed', e.message) }

  setInterval(async () => {
    try {
      const r = await localHttp('GET', '/v1/join')
      const j = JSON.parse(r.body)
      publish(spawnedOnce ? 'SPAWNED' : status.state, { players: j.players })
    } catch {}
  }, 60000)
  startBot()
}
main().catch(e => { publish('ERROR', { error: 'main: ' + e.message }); console.error(e); process.exit(1) })
