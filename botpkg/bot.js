// Starr nova self-hosted Bedrock server + bot, runs on GitHub Actions.
// Downloads BDS, starts it (online-mode=false, nethernet), exposes the
// NetherNet signalling TCP port via bore.pub + cloudflared quick tunnel,
// publishes the address to ntfy, then the bot joins via localhost.
const { spawn, execSync } = require('child_process')
const fs = require('fs')
const http = require('http')
const crypto = require('crypto')
const path = require('path')

const NTFY = 'https://ntfy.sh/starrnova-mc-9f3k7x2q8w'
let ghToken = null; let ghIssue = null; let pubChain = Promise.resolve()
try {
  const cfg = fs.readFileSync(path.join(process.cwd(), '..', '.git', 'config'), 'utf8')
  const m = cfg.match(/AUTHORIZATION: basic ([A-Za-z0-9+/=]+)/i)
  if (m) ghToken = Buffer.from(m[1], 'base64').toString().split(':').slice(1).join(':')
} catch {}
function publish (msg) {
  console.log('[publish]', msg)
  try { fetch(NTFY, { method: 'POST', body: msg }).catch(() => {}) } catch {}
  if (!ghToken) return
  pubChain = pubChain.then(async () => {
    const headers = { authorization: 'Bearer ' + ghToken, accept: 'application/vnd.github+json', 'content-type': 'application/json', 'user-agent': 'starrbot' }
    try {
      if (!ghIssue) {
        const r = await fetch('https://api.github.com/repos/swo476303-lang/Bug-star/issues', { method: 'POST', headers, body: JSON.stringify({ title: 'server status ' + new Date().toISOString(), body: msg }) })
        const j = await r.json(); ghIssue = j.number; console.log('[publish] issue', r.status, ghIssue)
      } else {
        const r = await fetch(`https://api.github.com/repos/swo476303-lang/Bug-star/issues/${ghIssue}/comments`, { method: 'POST', headers, body: JSON.stringify({ body: msg }) })
        console.log('[publish] comment', r.status)
      }
    } catch (e) { console.log('[publish] gh failed', e.message) }
  })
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
const { SignalStructure, SignalType } = require('nethernet/src/signalling')
const { attachIdentity } = require('nethernet/src/identity')
const idKeys = crypto.generateKeyPairSync('ec', { namedCurve: 'P-384' })
function makeToken () {
  const b64u = b => Buffer.from(b).toString('base64url')
  const cpk = idKeys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
  const now = Math.floor(Date.now() / 1000)
  const header = b64u(JSON.stringify({ alg: 'ES384', typ: 'JWT' }))
  const payload = b64u(JSON.stringify({ cpk, exp: now + 86400, iat: now, iss: 'self', nbf: now - 60, xid: '0', xname: username }))
  const sig = crypto.sign('SHA384', Buffer.from(header + '.' + payload), { key: idKeys.privateKey, dsaEncoding: 'ieee-p1363' })
  return header + '.' + payload + '.' + b64u(sig)
}

const host = '127.0.0.1'
const port = 19132
const username = 'StarrNovaBot'
let attempt = 0
let spawnedOnce = false
let publicAddr = 'starting'

// HTTPS to local BDS signalling (self-signed cert -> ignore)
function localHttps (method, p, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host, port, path: p, method, timeout: 30000, headers: body ? { 'content-type': 'application/sdp' } : {} }, (res) => {
      let d = ''; res.on('data', c => { d += c }); res.on('end', () => resolve({ status: res.statusCode, body: d }))
    })
    req.on('error', reject); req.on('timeout', () => req.destroy(new Error('timeout')))
    if (body) req.write(body)
    req.end()
  })
}

function installHttpSignalling (client) {
  const nc = client.connection.nethernet
  const candidates = []
  let offerSent = false
  nc.signalHandler = (signal) => {
    if (signal.type === SignalType.CandidateAdd) { candidates.push(signal.data); return }
    if (signal.type !== SignalType.ConnectRequest) return
    if (offerSent) return; offerSent = true
    ;(async () => {
      await new Promise(r => setTimeout(r, 2500))
      let sdp = signal.data
      const extra = candidates.filter(c => c && !sdp.includes(c)).map(c => 'a=' + c)
      if (extra.length) sdp = sdp.split(/\r?\n/).filter(Boolean).concat(extra).join('\r\n') + '\r\n'
      try { sdp = attachIdentity(sdp, { privateKey: idKeys.privateKey, token: makeToken(), domain: 'self' }); console.log('[sig] identity attached') } catch (e) { console.log('[sig] identity failed', e.message) }
      const id = String(nc.networkId)
      const r = await localHttps('POST', `/v1/join/${id}`, sdp)
      console.log('[sig] answer', r.status, 'len', r.body.length, r.body.slice(0, 120))
      publish(`bot signalling answer ${r.status} addr=${publicAddr}`)
      if (r.status >= 400) throw new Error('signalling HTTP ' + r.status)
      nc.handleSignal(new SignalStructure(SignalType.ConnectResponse, nc.connectionId, r.body, nc.serverNetworkId))
    })().catch(e => { console.log('[sig] ERROR', e.message); publish('bot sig error ' + e.message); try { client.close() } catch {} })
  }
  nc._externalSignaling = true
  if (nc._pendingConnect) { nc._pendingConnect = false; nc.startOffer() }
}

function startBot () {
  attempt++
  console.log(`[bot] attempt ${attempt}`)
  let client
  try {
    client = bedrock.createClient({
      host, port, username, offline: true, version: '1.26.70',
      transport: 'nethernet', nethernet: { signalling: 'http', networkId: 1n },
      skipPing: true, connectTimeout: 90000, pingTimeout: 15000
    })
  } catch (e) { console.error('[bot] create failed', e.message); return setTimeout(startBot, 20000) }
  if (client.connection) { try { installHttpSignalling(client) } catch (e) { console.log('[sig] install failed', e.message) } } else client.once('connect_allowed', () => { try { installHttpSignalling(client) } catch (e) { console.log('[sig] install failed', e.message) } })
  let myPos = null; let target = null; let spawned = false; let tick = 0n; let myRuntimeId = null
  const chat = (message) => {
    try {
      client.queue('text', { needs_translation: false, category: 'authored', type: 'chat', source_name: client.username || username, message, xuid: '', platform_chat_id: '', has_filtered_message: false })
      console.log('[bot] chat:', message)
    } catch (e) { console.error('chat failed', e.message) }
  }
  client.on('join', () => { console.log('[bot] JOINED'); publish('bot JOINED addr=' + publicAddr) })
  client.on('spawn', () => {
    spawned = true; spawnedOnce = true
    console.log('[bot] SPAWNED', JSON.stringify(myPos))
    publish('bot SPAWNED addr=' + publicAddr)
    setTimeout(() => chat('我來了 這是我開的伺服器 我在這裡陪你'), 2000)
  })
  client.on('start_game', (p) => { myRuntimeId = p.runtime_entity_id; myPos = p.player_position })
  client.on('add_player', (p) => {
    console.log('[bot] player seen', p.username)
    publish('player seen ' + p.username + ' addr=' + publicAddr)
    if (p.username !== username) { target = { runtimeId: String(p.runtime_id), position: p.position, name: p.username }; setTimeout(() => chat('你來了 我在你旁邊'), 1500) }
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
  client.on('kick', (p) => { console.log('[bot] KICK', JSON.stringify(p)); publish('bot KICK ' + JSON.stringify(p).slice(0, 200)) })
  client.on('disconnect', (p) => console.log('[bot] DISCONNECT', JSON.stringify(p)))
  client.on('error', (e) => console.log('[bot] ERROR', e && e.message))
  let closed = false
  client.on('close', () => {
    if (closed) return; closed = true
    console.log('[bot] closed spawned=' + spawned)
    setTimeout(startBot, spawned ? 10000 : 20000)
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

async function main () {
  publish('server starting ' + new Date().toISOString())
  const dir = path.join(process.cwd(), 'bds')
  fs.mkdirSync(dir, { recursive: true })
  const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
  let urls = []
  try {
    const r = await fetch('https://net-secondary.web.minecraft-services.net/api/v1.0/download/links')
    const j = await r.json()
    urls = (j.result?.links || []).filter(l => /linux/i.test(l.downloadType || '') && !/preview/i.test(l.downloadType || '')).map(l => l.link)
    publish('download links ' + JSON.stringify(urls))
  } catch (e) { publish('links api failed ' + e.message) }
  for (const v of ['1.26.70.3', '1.26.70.2', '1.26.70.1', '1.26.66.1']) urls.push(`https://www.minecraft.net/bedrockdedicatedserver/bin-linux/bedrock-server-${v}.zip`)
  let got = null
  for (const u of urls) {
    try {
      sh(`curl -fsSL -A "${UA}" --retry 2 -o bds.zip "${u}"`)
      got = u; break
    } catch { console.log('[bds] failed', u); publish('bds dl failed ' + u) }
  }
  if (!got) { publish('BDS download FAILED'); process.exit(1) }
  publish('BDS downloaded ' + got)
  sh(`cd bds && unzip -oq ../bds.zip && chmod +x bedrock_server`)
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
  bds.on('exit', c => { publish('BDS exited ' + c); process.exit(1) })

  // wait for signalling endpoint
  for (let i = 0; i < 60; i++) {
    await new Promise(r => setTimeout(r, 2000))
    try { const r = await localHttps('GET', '/v1/join'); console.log('[bds] join info', r.status, r.body.slice(0, 200)); if (r.status === 200) break } catch (e) { console.log('[bds] not up yet', e.message) }
  }
  publish('BDS up ' + got)

  // bore TCP tunnel (signalling)
  try {
    sh('curl -fsSL -o bore.tar.gz https://github.com/ekzhang/bore/releases/download/v0.5.2/bore-v0.5.2-x86_64-unknown-linux-musl.tar.gz && tar xzf bore.tar.gz && chmod +x bore')
    const bore = spawn('./bore', ['local', '19132', '--to', 'bore.pub'])
    bore.stdout.on('data', d => { const s = String(d); process.stdout.write('[bore] ' + s); const m = s.match(/bore\.pub:(\d+)/); if (m) { publicAddr = 'bore.pub:' + m[1]; publish('ADDRESS ' + publicAddr) } })
    bore.stderr.on('data', d => { const s = String(d); process.stdout.write('[bore] ' + s); const m = s.match(/bore\.pub:(\d+)/); if (m) { publicAddr = 'bore.pub:' + m[1]; publish('ADDRESS ' + publicAddr) } })
  } catch (e) { publish('bore failed ' + e.message) }

  // cloudflared quick tunnel backup (https signalling on 443)
  try {
    sh('curl -fsSL -o cloudflared https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 && chmod +x cloudflared')
    const cf = spawn('./cloudflared', ['tunnel', '--no-autoupdate', '--url', 'https://localhost:19132'])
    const onData = d => { const s = String(d); process.stdout.write('[cf] ' + s); const m = s.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/); if (m) publish('CFADDRESS ' + m[0].replace('https://', '') + ':443') }
    cf.stdout.on('data', onData); cf.stderr.on('data', onData)
  } catch (e) { publish('cloudflared failed ' + e.message) }

  setInterval(() => publish('alive addr=' + publicAddr + ' spawned=' + spawnedOnce), 300000)
  startBot()
}
main().catch(e => { publish('main error ' + e.message); console.error(e); process.exit(1) })
