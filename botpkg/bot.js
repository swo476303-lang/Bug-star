// Starr nova Bedrock bot - runs on GitHub Actions (UDP available there).
// 1.26.70 (protocol 2259) support patch on bedrock-protocol 3.61.0 /
// minecraft-data (stop at 1.26.60 / 2225), plus HTTP NetherNet signalling:
// BDS 1.26.70 dedicated servers are joined via POST https://host:port/v1/join/{id}
// with a full SDP offer (non-trickle), NOT LAN discovery (UDP 7551) which
// bedrock-protocol's auto-discovery uses and which can never reach Aternos.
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

const host = process.env.BOT_HOST || 'Cheng1212.aternos.me'
const port = Number(process.env.BOT_PORT || 19132)
const username = process.env.BOT_USERNAME || 'StarrNovaBot'
const TARGET = { x: -160, y: 59, z: -65 }
let attempt = 0
let spawnedOnce = false

async function joinInfo () {
  try {
    const r = await fetch(`https://${host}:${port}/v1/join`, { signal: AbortSignal.timeout(10000) })
    const j = await r.json()
    console.log('[bot] /v1/join', r.status, JSON.stringify(j))
    return j
  } catch (e) { console.log('[bot] /v1/join failed', e.message); return null }
}

// Intercept the nethernet client's signals and do HTTP signalling instead of LAN.
function installHttpSignalling (client) {
  const nc = client.connection.nethernet
  const candidates = []
  let offerSent = false
  nc.signalHandler = (signal) => {
    if (signal.type === SignalType.CandidateAdd) { candidates.push(signal.data); return }
    if (signal.type !== SignalType.ConnectRequest) { console.log('[sig] ignore', signal.type, signal.data); return }
    if (offerSent) return; offerSent = true
    ;(async () => {
      // Non-trickle: wait briefly for ICE candidates, then embed them in the offer.
      await new Promise(r => setTimeout(r, 2500))
      let sdp = signal.data
      const extra = candidates.filter(c => c && !sdp.includes(c)).map(c => 'a=' + c.replace(/^candidate:/, 'candidate:'))
      if (extra.length) {
        const lines = sdp.split(/\r?\n/).filter(Boolean)
        // append candidates after the last m= section's lines (end is fine for one m section bundle)
        sdp = lines.concat(extra).join('\r\n') + '\r\n'
      }
      console.log('[sig] POST offer candidates=' + candidates.length)
      const id = String(nc.networkId)
      const r = await fetch(`https://${host}:${port}/v1/join/${id}`, {
        method: 'POST',
        headers: { 'content-type': 'application/sdp' },
        body: sdp,
        signal: AbortSignal.timeout(30000)
      })
      const answer = await r.text()
      console.log('[sig] answer status', r.status, 'len', answer.length, answer.slice(0, 200).replace(/\r?\n/g, ' | '))
      if (!r.ok) throw new Error('signalling HTTP ' + r.status)
      nc.handleSignal(new SignalStructure(SignalType.ConnectResponse, nc.connectionId, answer, nc.serverNetworkId))
    })().catch(e => { console.log('[sig] ERROR', e.message); try { client.close() } catch {} })
  }
  nc._externalSignaling = true
  if (nc._pendingConnect) { nc._pendingConnect = false; nc.startOffer() }
}

async function start () {
  attempt++
  const info = await joinInfo()
  if (info && /offline/i.test(info.name || '')) {
    console.log('[bot] server offline, retry in 60s')
    return setTimeout(start, 60000)
  }
  console.log(`[bot] attempt ${attempt} connecting ${host}:${port} as ${username} version 1.26.70 http-signalling ${new Date().toISOString()}`)
  let client
  try {
    client = bedrock.createClient({
      host, port, username, offline: true,
      version: '1.26.70',
      transport: 'nethernet',
      nethernet: { signalling: 'http', networkId: 1n },
      skipPing: true,
      connectTimeout: 90000, pingTimeout: 15000
    })
  } catch (e) { console.error('[bot] create failed', e.message); return setTimeout(start, 20000) }
  // connect_allowed fires synchronously inside createClient (skipPing), so
  // install now if connection exists; otherwise wait for the event.
  if (client.connection) { try { installHttpSignalling(client) } catch (e) { console.log('[sig] install failed', e.message) } } else client.once('connect_allowed', () => { try { installHttpSignalling(client) } catch (e) { console.log('[sig] install failed', e.message) } })
  let myRuntimeId = null; let myPos = null; let target = null; let spawned = false; let tick = 0n
  const chat = (message) => {
    try {
      client.queue('text', {
        needs_translation: false, category: 'authored', type: 'chat',
        source_name: client.username || username, message,
        xuid: '', platform_chat_id: '', has_filtered_message: false
      })
      console.log('[bot] chat:', message)
    } catch (e) { console.error('chat failed', e.message) }
  }
  client.on('join', () => console.log('[bot] JOINED'))
  client.on('spawn', () => {
    spawned = true; spawnedOnce = true
    console.log('[bot] SPAWNED as', client.username, 'pos', JSON.stringify(myPos))
    setTimeout(() => chat('我來了 我進來了 先去你那邊'), 2000)
    setTimeout(() => chat('箱子放你座標旁邊 我開始收集下礦 東西都塞箱子'), 6000)
  })
  client.on('start_game', (p) => { myRuntimeId = p.runtime_entity_id; myPos = p.player_position; console.log('[bot] start_game pos', myPos) })
  client.on('add_player', (p) => {
    console.log('[bot] player seen', p.username, p.position)
    if (p.username !== username) target = { runtimeId: String(p.runtime_id), position: p.position, name: p.username }
  })
  client.on('move_player', (p) => {
    const id = String(p.runtime_id)
    if (id === String(myRuntimeId)) { myPos = p.position; return }
    if (target && target.runtimeId === id) target.position = p.position
    else if (!target) target = { runtimeId: id, position: p.position }
  })
  client.on('text', (p) => {
    if (!p.message || p.source_name === username) return
    console.log('[chat]', p.source_name, p.message)
    if (p.message.includes('你好')) chat('你好呀 我在這裡陪你')
    if (p.message.includes('箱子在哪')) chat(`箱子在你座標 ${TARGET.x} ${TARGET.y} ${TARGET.z} 旁邊`)
  })
  client.on('kick', (p) => console.log('[bot] KICK', JSON.stringify(p)))
  client.on('disconnect', (p) => console.log('[bot] DISCONNECT', JSON.stringify(p)))
  client.on('error', (e) => console.log('[bot] ERROR', e && e.message))
  let closed = false
  client.on('close', () => {
    if (closed) return; closed = true
    console.log('[bot] closed spawned=' + spawned + ' attempt=' + attempt)
    setTimeout(start, spawned ? 10000 : 20000)
  })
  // Diagnostic bound: if never spawned after several attempts, exit so the run ends.
  setTimeout(() => {
    if (!spawnedOnce && attempt >= 6) { console.log('[bot] giving up after ' + attempt + ' attempts'); process.exit(1) }
  }, 300000)
  const moveTimer = setInterval(() => {
    if (closed) return clearInterval(moveTimer)
    if (!spawned || !myPos) return
    const dest = (target && target.position) ? target.position : TARGET
    const dx = dest.x - myPos.x; const dz = dest.z - myPos.z
    const dist = Math.hypot(dx, dz); tick++
    const yaw = Math.atan2(-dx, dz) * 180 / Math.PI
    const moving = dist > 2.5; const step = moving ? 0.22 : 0
    if (moving) myPos = { x: myPos.x + (dx / dist) * step, y: myPos.y, z: myPos.z + (dz / dist) * step }
    try {
      client.queue('player_auth_input', {
        pitch: 0, yaw, position: myPos,
        move_vector: { x: 0, z: moving ? 1 : 0 }, head_yaw: yaw,
        input_data: moving ? ['up'] : [],
        input_mode: 'mouse', play_mode: 'normal', interaction_model: 'crosshair',
        interact_rotation: { x: 0, z: 0 }, tick,
        delta: { x: moving ? (dx / dist) * step : 0, y: 0, z: moving ? (dz / dist) * step : 0 },
        analogue_move_vector: { x: 0, z: moving ? 1 : 0 },
        camera_orientation: { x: 0, y: 0, z: 1 },
        raw_move_vector: { x: 0, z: moving ? 1 : 0 }
      })
    } catch (e) { if (tick < 3n) console.error('[move]', e.message) }
  }, 50)
  setInterval(() => console.log('[bot] alive spawned=' + spawned, 'pos', myPos, new Date().toISOString()), 60000)
}
start()
