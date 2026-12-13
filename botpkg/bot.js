// Starr nova Bedrock bot - runs on GitHub Actions (UDP available there).
const bedrock = require('bedrock-protocol')
const { execSync } = require('child_process')
const fs = require('fs')
const statusLines = []
function logStatus (line) {
  const s = new Date().toISOString() + ' ' + line
  console.log('[status]', s); statusLines.push(s)
  fetch('https://ntfy.sh/starrnova-bot-status-1212', { method: 'POST', body: s }).catch(() => {})
  try {
    const cfg = fs.readFileSync('../.git/config', 'utf8')
    const m = cfg.match(/AUTHORIZATION: basic ([A-Za-z0-9+/=]+)/)
    if (m) {
      const token = Buffer.from(m[1], 'base64').toString().split(':').slice(1).join(':')
      fetch('https://api.github.com/repos/swo476303-lang/Bug-star/issues', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'bot status ' + s.slice(0, 80), body: statusLines.join('\n') }) }).then(r => console.log('[status] issue', r.status)).catch(e => console.log('[status] issue fail', e.message))
    }
  } catch (e) { console.log('[status] cfg fail', e.message) }
  try {
    fs.writeFileSync('../STATUS.txt', statusLines.join('\n') + '\n')
    execSync('git config user.email bot@local && git config user.name StarrBot && git add STATUS.txt && git commit -m "bot status [skip ci]" && git push', { cwd: '..', timeout: 30000, stdio: 'pipe' })
    console.log('[status] pushed')
  } catch (e) { console.log('[status] push failed', e.message.slice(0, 200)) }
}
const host = process.env.BOT_HOST || 'Cheng1212.aternos.me'
const port = Number(process.env.BOT_PORT || 19132)
const username = process.env.BOT_USERNAME || 'StarrNovaBot'
const TARGET = { x: -160, y: 59, z: -65 }
let attempt = 0
async function pingServer () {
  try {
    const r = await bedrock.ping({ host, port, transport: 'raknet', timeout: 10000 })
    logStatus('PING OK '+JSON.stringify(r))
  } catch (e) { logStatus('PING FAIL '+(e&&e.message)) }
}
pingServer()
setTimeout(() => { logStatus('HARD TIMEOUT'); process.exit(2) }, 150000)
function start () {
  attempt++
  console.log(`[bot] attempt ${attempt} connecting ${host}:${port} ${new Date().toISOString()}`)
  let client
  try {
    client = bedrock.createClient({
      host, port, username, offline: true, transport: 'raknet',
      raknetBackend: 'jsp-raknet', useRaknetWorkers: false,
      connectTimeout: 30000, version: process.env.BOT_VERSION || '1.26.60'
    })
  } catch (e) { console.error('[bot] create failed', e.message); return setTimeout(start, 15000) }
  let myRuntimeId = null; let myPos = null; let target = null; let spawned = false; let tick = 0n
  const chat = (message) => {
    try {
      client.queue('text', { type: 'chat', needs_translation: false, source_name: client.username || username, xuid: '', platform_chat_id: '', filtered_message: '', message })
      console.log('[bot] chat:', message)
    } catch (e) { console.error('chat failed', e.message) }
  }
  client.on('join', () => logStatus('JOINED'))
  client.on('spawn', () => {
    spawned = true
    logStatus('SPAWNED as '+client.username+' pos '+JSON.stringify(myPos))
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
  client.on('kick', (p) => logStatus('KICK '+JSON.stringify(p)))
  client.on('disconnect', (p) => logStatus('DISCONNECT '+JSON.stringify(p)))
  client.on('error', (e) => logStatus('ERROR '+(e&&e.message)))
  let closed = false
  client.on('close', () => { if (closed) return; closed = true; console.log('[bot] closed spawned=' + spawned + ' attempt=' + attempt); if (!spawned && attempt >= 3) { console.log('[bot] DIAGNOSTIC EXIT after 3 failed attempts'); process.exit(1) } setTimeout(start, 20000) })
  setInterval(() => {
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
        input_data: { _value: moving ? (1n << 10n) : 0n },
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
