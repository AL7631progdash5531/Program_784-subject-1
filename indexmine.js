// MINEGENESIS: all bot code lives in this file
// Sections: memory, chat output, connection, learning, building, goals,
// behaviour loops, actions, AI brain, console
const fs = require('fs')
const readline = require('readline')
const mineflayer = require('mineflayer')
const { pathfinder, Movements, goals } = require('mineflayer-pathfinder')
const { Vec3 } = require('vec3')

const cfg = JSON.parse(fs.readFileSync(fs.existsSync('settings.json') ? 'settings.json' : 'settings.example.json'))
const U = cfg.utils, M = cfg.movement, mod = cfg.modules

// ---------- memory ----------
let memory = { notes: [], deaths: [], chats: [] }
try { memory = { ...memory, ...JSON.parse(fs.readFileSync('memory.json')) } } catch {}
const dirty = new Map()
const flush = () => { for (const [file, data] of dirty) fs.writeFileSync(file, JSON.stringify(data, null, 2)); dirty.clear() }
setInterval(flush, 5000)
process.on('exit', flush)
const save = () => dirty.set('memory.json', memory)

let bot, ready = false, mode = 'idle', target = null, timers = []
const homeServer = cfg.server.ip
let retry = null, switching = false
let delay = U['auto-reconnect-delay'], quitting = false, busy = false, job = 0

const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: '> ' })
function log (msg) {
  readline.cursorTo(process.stdout, 0); readline.clearLine(process.stdout, 0)
  console.log(`[${new Date().toLocaleTimeString()}] ${msg}`)
  rl.prompt(true)
}

async function discord (event, text) {
  const d = cfg.discord
  if (!d.enabled || !d.events[event]) return
  try {
    await fetch(d.webhookUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: text, allowed_mentions: { parse: [] } }) })
  } catch (e) { log('Discord error: ' + e.message) }
}

// chat lines from the AI can never run server commands
function say (text, to) {
  if (!ready) return
  const clean = String(text).replace(/\s+/g, ' ').replace(/^\/+/, '').slice(0, 240)
  const speaker = bot
  if (clean) setTimeout(() => { if (ready && bot === speaker) to ? bot.whisper(to, clean) : bot.chat(clean) }, Math.min(500 + clean.length * 40, 3500))
}

// ---------- learning ----------
let brain = { q: {}, skills: {}, lessons: [], blueprints: {} }
try { brain = { ...brain, ...JSON.parse(fs.readFileSync('brain.json')) } } catch {}
const keep = () => dirty.set('brain.json', brain)

// picks the best-scoring option, sometimes tries another one
function pick (state, options) {
  if (Math.random() < 0.2) return options[Math.floor(Math.random() * options.length)]
  const score = o => brain.q[state + '|' + o]?.value ?? 0.5
  return [...options].sort((a, b) => score(b) - score(a))[0]
}
function reward (state, option, r) {
  const e = brain.q[state + '|' + option] ||= { value: 0, tries: 0 }
  e.tries++; e.value += (r - e.value) * 0.25; keep()
}
const worked = r => !!r && !/^(No |Unknown|Missing|I can't|I don't|Not |Mined 0|Built 0|Failed)/.test(r)

async function askJSON (prompt) {
  const headers = { 'Content-Type': 'application/json' }
  if (process.env.AI_API_KEY) headers.Authorization = 'Bearer ' + process.env.AI_API_KEY
  const res = await fetch(cfg.ai.url, { method: 'POST', headers, signal: AbortSignal.timeout(120000),
    body: JSON.stringify({ model: cfg.ai.model, stream: false, messages: [{ role: 'user', content: prompt }], ...(cfg.ai.provider === 'ollama' && { format: 'json' }) }) })
  if (!res.ok) throw new Error('AI HTTP ' + res.status)
  const data = await res.json()
  return JSON.parse((data.message?.content ?? data.choices[0].message.content).match(/\{[\s\S]*\}/)[0])
}

// plans a new task, tries it, and keeps the steps that worked
async function learn (task, who) {
  const known = brain.skills[task]
  let error = ''
  for (let attempt = 0; attempt < 3; attempt++) {
    const steps = attempt === 0 && known ? known : (await askJSON(`Minecraft bot task: "${task}". State: ${status()}; inventory: ${inventory()}. Lessons: ${brain.lessons.slice(-8).join(' | ')}. ${error}
Allowed commands: goto x y z, mine <block|log> [n], craft <item|planks> [n], explore, build <name>, eat, equip <item>, sleep, get <item> [n], smelt <input> <output> [n], farm, progress. Reply ONLY JSON {"steps":["command"]}`)).steps.slice(0, 12)
    const id = job
    let failed = null, expected = id
    for (const step of steps) {
      if (!/^(goto|mine|craft|explore|build|eat|equip|sleep|get|smelt|farm|progress)\b/.test(step)) { failed = step + ': not allowed'; break }
      if (!ready || job !== expected) return 'Failed: task interrupted.'
      let result
      try { result = await run(step, who) } catch (e) { result = 'Failed: ' + e.message }
      expected = job
      log(`[learn] ${step} -> ${result}`)
      if (!worked(result)) { failed = `${step}: ${result}`; break }
    }
    if (!failed && steps.length) { brain.skills[task] = steps; keep(); return `Learned "${task}".` }
    error = 'Last attempt failed at ' + failed
    brain.lessons = [...brain.lessons, `${task}: ${failed}`].slice(-40); keep()
  }
  return 'Failed to learn it after 3 tries. I saved the lessons.'
}

// ---------- building ----------
const shelter = []
for (let y = 0; y < 3; y++) for (let x = -1; x <= 1; x++) for (let z = -1; z <= 1; z++) {
  if ((x || z) && !(x === 1 && z === 0 && y < 2)) shelter.push([x, y, z])
}
shelter.push([0, 2, 0])

const blockCount = () => bot.inventory.items().filter(i => /(_planks|cobblestone|^dirt)$/.test(i.name)).reduce((n, i) => n + i.count, 0)
async function gather (need) {
  const id = halt
  const planks = async () => {
    for (const log of bot.inventory.items().filter(i => i.name.endsWith('_log'))) {
      const times = Math.min(log.count, Math.ceil((need - blockCount()) / 4))
      if (times > 0) await craft(log.name.replace('_log', '_planks'), times)
    }
  }
  await planks()
  if (blockCount() < need && id === halt) { await mine('log', Math.ceil((need - blockCount()) / 4)); await planks() }
  for (const soil of ['dirt', 'grass_block']) {
    if (blockCount() < need && id === halt) await mine(soil, need - blockCount())
  }
}

async function build (name) {
  const plan = name === 'shelter' ? shelter : brain.blueprints[name]
  if (!plan) return 'No blueprint with that name. Try "design <name> <idea>".'
  const before = halt
  if (blockCount() < plan.length) await gather(plan.length)
  if (before !== halt) return 'Failed: build stopped.'
  stop(); const id = job; mode = 'building'; busy = true
  const origin = bot.entity.position.floored()
  let placed = 0
  try {
    for (const [x, y, z] of plan) {
      if (id !== job || !ready) break
      const pos = origin.offset(x, y, z)
      if (bot.blockAt(pos)?.boundingBox !== 'empty') continue
      const item = bot.inventory.items().find(i => /(_planks|cobblestone|^dirt)$/.test(i.name))
      if (!item) break
      const faces = [[0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]].map(f => new Vec3(...f))
      const face = faces.find(f => bot.blockAt(pos.plus(f))?.boundingBox === 'block')
      if (!face || pos.distanceTo(bot.entity.position) > 4.5) continue
      try { await bot.equip(item, 'hand'); await bot.placeBlock(bot.blockAt(pos.plus(face)), face.scaled(-1)); placed++ } catch {}
    }
  } finally { busy = false; if (id === job) mode = 'idle' }
  return `Built ${placed}/${plan.length} blocks of ${name}.`
}

async function design (name, idea) {
  const out = await askJSON(`Design an original small Minecraft structure: ${idea}. Reply ONLY JSON {"blocks":[[x,y,z]]}, integers, x and z from -3 to 3 (never 0,0 below y=2), y from 0 to 3, ordered bottom to top, at most 80 blocks.`)
  const blocks = out.blocks.filter(b => b.length === 3 && b.every(Number.isInteger)).slice(0, 80)
  if (!blocks.length) return 'Failed to design it.'
  brain.blueprints[name] = blocks; keep()
  return `Designed ${name} (${blocks.length} blocks). Say "build ${name}".`
}

// ---------- progression, crafting, farming, places ----------
let halt = 0, working = false
const count = name => bot.inventory.items().filter(i => i.name === name).reduce((n, i) => n + i.count, 0)
const SOURCE = { cobblestone: ['stone', 'wooden_pickaxe'], coal: ['coal_ore', 'wooden_pickaxe'], raw_iron: ['iron_ore', 'stone_pickaxe'], diamond: ['diamond_ore', 'iron_pickaxe'] }
const MILESTONES = ['wooden_pickaxe', 'stone_pickaxe', 'stone_sword', 'furnace', 'iron_pickaxe', 'iron_sword', 'shield', 'iron_chestplate', 'diamond_pickaxe', 'diamond_sword']

// works backwards through recipes and gathers whatever is missing
async function obtain (name, n, depth = 0, id = halt) {
  if (count(name) >= n) return true
  if (depth > 8 || id !== halt || !ready) return false
  if (name.endsWith('_log')) { await mine('log', n); return bot.inventory.items().some(i => i.name.endsWith('_log')) }
  if (SOURCE[name]) {
    const [block, tool] = SOURCE[name]
    if (!await obtain(tool, 1, depth + 1, id)) return false
    await bot.equip(bot.inventory.items().find(i => i.name === tool) || bot.inventory.items()[0], 'hand')
    await mine(block, n - count(name)); return count(name) >= n
  }
  if (name === 'iron_ingot') return smelt('raw_iron', name, n, depth, id)
  const item = bot.registry.itemsByName[name]
  if (!item) return false
  const log = bot.inventory.items().find(i => i.name.endsWith('_log'))?.name.replace('_log', '') || 'oak'
  const names = r => r.delta.filter(d => d.count < 0).map(d => ({ name: bot.registry.items[d.id].name, need: -d.count }))
  const score = r => names(r).reduce((t, i) => t + (count(i.name) >= i.need ? 3 : 0) + (i.name.startsWith(log) || i.name === 'cobblestone' ? 1 : 0), 0)
  const recipe = bot.recipesAll(item.id, null, true).sort((a, b) => score(b) - score(a))[0]
  if (!recipe) return false
  const times = Math.ceil((n - count(name)) / recipe.result.count)
  // two passes, because crafting one ingredient can use up another
  for (let pass = 0; pass < 2; pass++) {
    for (const i of names(recipe)) if (!await obtain(i.name, i.need * times, depth + 1, id)) return false
  }
  let table = null
  if (recipe.requiresTable) table = await station('crafting_table', depth, id)
  if (recipe.requiresTable && !table) return false
  await bot.craft(recipe, times, table)
  return count(name) >= n
}

async function station (name, depth, id) {
  const find = () => bot.findBlock({ matching: bot.registry.blocksByName[name].id, maxDistance: 4 })
  if (find()) return find()
  if (!await obtain(name, 1, depth + 1, id)) return null
  for (const [x, z] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    const spot = bot.entity.position.floored().offset(x, 0, z)
    const ground = bot.blockAt(spot.offset(0, -1, 0))
    if (bot.blockAt(spot)?.name !== 'air' || ground?.boundingBox !== 'block') continue
    await bot.equip(bot.registry.itemsByName[name].id, 'hand')
    await bot.placeBlock(ground, new Vec3(0, 1, 0))
    return find()
  }
  return null
}

async function smelt (input, output, n, depth = 0, id = halt) {
  const need = n - count(output)
  if (!await obtain(input, need, depth + 1, id) || !await obtain('coal', Math.ceil(need / 8), depth + 1, id)) return false
  const block = await station('furnace', depth, id)
  if (!block) return false
  const furnace = await bot.openFurnace(block)
  try {
    await furnace.putFuel(bot.registry.itemsByName.coal.id, null, Math.ceil(need / 8))
    await furnace.putInput(bot.registry.itemsByName[input].id, null, need)
    for (let t = 0; t < need * 12 && id === halt && (furnace.outputItem()?.count || 0) < need; t++) await bot.waitForTicks(20)
    if (furnace.outputItem()) await furnace.takeOutput()
  } finally { furnace.close() }
  return count(output) >= n
}

async function get (name, n) {
  if (working) return 'Failed: already working on something.'
  stop(); working = true
  try { return await obtain(name, n) ? `Got ${name}.` : `Failed to get ${name}.` } finally { working = false }
}
const nextMilestone = () => MILESTONES.find(m => !count(m) && !Object.values(bot.inventory.slots).some(i => i?.name === m))

async function wearArmor () {
  for (const [part, slot] of [['helmet', 'head'], ['chestplate', 'torso'], ['leggings', 'legs'], ['boots', 'feet']]) {
    const rank = i => ['leather', 'golden', 'chainmail', 'iron', 'diamond', 'netherite'].findIndex(m => i?.name.startsWith(m))
    const best = bot.inventory.items().filter(i => i.name.endsWith('_' + part)).sort((a, b) => rank(b) - rank(a))[0]
    if (best && rank(best) > rank(bot.inventory.slots[bot.getEquipmentDestSlot(slot)])) await bot.equip(best, slot)
  }
  const shield = bot.inventory.items().find(i => i.name === 'shield')
  if (shield) await bot.equip(shield, 'off-hand')
}

const CROPS = { wheat: [7, 'wheat_seeds'], carrots: [7, 'carrot'], potatoes: [7, 'potato'], beetroots: [3, 'beetroot_seeds'] }
async function farm () {
  stop(); const id = halt; let done = 0
  const ripe = bot.findBlocks({ matching: b => b.name in CROPS, maxDistance: 16, count: 200 })
    .filter(p => { const b = bot.blockAt(p); return Number(b.getProperties().age) === CROPS[b.name][0] })
  for (const pos of ripe.slice(0, 32)) {
    if (id !== halt) break
    await bot.pathfinder.goto(new goals.GoalNear(pos.x, pos.y, pos.z, 1))
    const crop = bot.blockAt(pos).name
    await bot.dig(bot.blockAt(pos)); done++
    await bot.waitForTicks(15)
    const seed = bot.inventory.items().find(i => i.name === CROPS[crop]?.[1])
    if (seed) { await bot.equip(seed, 'hand'); await bot.placeBlock(bot.blockAt(pos.offset(0, -1, 0)), new Vec3(0, 1, 0)).catch(() => {}) }
  }
  return done ? `Harvested ${done} crops.` : 'No ripe crops nearby.'
}

// ---------- breeding ----------
const FOOD = { cow: 'wheat', sheep: 'wheat', pig: 'carrot', chicken: 'wheat_seeds' }
async function breed (kind) {
  if (!FOOD[kind]) return 'Use: breed cow, sheep, pig or chicken.'
  const pair = Object.values(bot.entities)
    .filter(e => e.name === kind && e.position.distanceTo(bot.entity.position) < 16).slice(0, 2)
  if (pair.length < 2 || count(FOOD[kind]) < 2) return `Failed: need two ${kind} nearby and 2 ${FOOD[kind]}.`
  stop(); const id = halt
  for (const animal of pair) {
    if (id !== halt || !animal.isValid) return 'Failed: interrupted.'
    await bot.pathfinder.goto(new goals.GoalNear(animal.position.x, animal.position.y, animal.position.z, 2))
    await bot.equip(bot.registry.itemsByName[FOOD[kind]].id, 'hand')
    await bot.activateEntity(animal)
  }
  return `Fed two ${kind}.`
}

async function store () {
  const block = bot.findBlock({ matching: bot.registry.blocksByName.chest.id, maxDistance: 16 })
  if (!block) return 'No chest nearby.'
  await bot.pathfinder.goto(new goals.GoalLookAtBlock(block.position, bot.world))
  const chest = await bot.openContainer(block)
  let moved = 0
  try {
    for (const i of bot.inventory.items()) {
      if (/_(sword|pickaxe|axe|helmet|chestplate|leggings|boots)$|shield|bread|cooked/.test(i.name)) continue
      await chest.deposit(i.type, null, i.count); moved++
    }
  } finally { chest.close() }
  return `Stored ${moved} stacks.`
}

// generations: snapshot what was learned, and roll back if a new one is worse
function evolve () {
  fs.mkdirSync('generations', { recursive: true })
  const n = fs.readdirSync('generations').length + 1
  fs.writeFileSync(`generations/gen${n}.json`, JSON.stringify(brain))
  return `Saved generation ${n}.`
}
function rollback (n) {
  const file = `generations/gen${Number(n)}.json`
  if (!fs.existsSync(file)) return 'No such generation.'
  brain = JSON.parse(fs.readFileSync(file)); keep()
  return `Restored generation ${n}.`
}

// ---------- villagers, enchanting, brewing, portals, voice ----------
const findBlockNamed = async name => {
  const b = bot.findBlock({ matching: bot.registry.blocksByName[name].id, maxDistance: 16 })
  if (b) await bot.pathfinder.goto(new goals.GoalLookAtBlock(b.position, bot.world))
  return b
}

// "trades" lists offers, "trade <number>" takes one
async function trade (index) {
  const v = bot.nearestEntity(e => e.name === 'villager' && e.position.distanceTo(bot.entity.position) < 4)
  if (!v) return 'No villager within reach.'
  const window = await bot.openVillager(v)
  try {
    if (index === undefined) return window.trades.map((t, i) => `${i}: ${t.inputItem1.count} ${t.inputItem1.name} -> ${t.outputItem.count} ${t.outputItem.name}`).join('; ')
    await bot.trade(window, Number(index), 1)
    return 'Traded.'
  } finally { window.close() }
}

async function enchant (name) {
  const block = await findBlockNamed('enchanting_table')
  const item = bot.inventory.items().find(i => i.name === name)
  if (!block || !item || !count('lapis_lazuli')) return 'Failed: need a table, the item and lapis.'
  const table = await bot.openEnchantmentTable(block)
  try {
    const offers = new Promise((resolve, reject) => { table.once('ready', resolve); setTimeout(() => reject(new Error('no offers')), 10000) })
    await table.putTargetItem(table.items().find(i => i.name === name))
    await table.putLapis(table.items().find(i => i.name === 'lapis_lazuli'))
    await offers
    const best = [2, 1, 0].find(i => table.enchantments[i].level <= bot.experience.level)
    if (best === undefined) return 'Failed: not enough levels.'
    await table.enchant(best)
    await table.takeTargetItem()
    return 'Enchanted ' + name
  } finally { table.close() }
}

// needs water bottles, the ingredient and blaze powder in the inventory
async function brew (ingredient) {
  const block = await findBlockNamed('brewing_stand')
  if (!block || !count(ingredient) || !count('blaze_powder') || !count('potion')) return 'Failed: need a stand, potions, the ingredient and blaze powder.'
  const stand = await bot.openContainer(block)
  const move = async (name, slot) => { const i = stand.items().find(x => x.name === name); if (i) await bot.moveSlotItem(i.slot, slot) }
  try {
    await move('blaze_powder', 4)
    for (let slot = 0; slot < 3; slot++) await move('potion', slot)
    await move(ingredient, 3)
    await bot.waitForTicks(420)
    for (let slot = 0; slot < 3; slot++) if (stand.slots[slot]) await bot.putAway(slot)
    return 'Brewed.'
  } finally { stand.close() }
}

async function portal () {
  const ids = ['nether_portal', 'end_portal'].map(n => bot.registry.blocksByName[n].id)
  const b = bot.findBlock({ matching: ids, maxDistance: 32 })
  if (!b) return 'No portal nearby.'
  stop()
  await bot.pathfinder.goto(new goals.GoalBlock(b.position.x, b.position.y, b.position.z))
  return 'Entering the portal.'
}

// reads replies aloud; text is never passed through a shell
function speak (text) {
  if (!cfg.ai.voice) return
  const { execFile } = require('child_process')
  const done = e => { if (e) log('Voice error: ' + e.message) }
  if (process.platform === 'win32') execFile('powershell', ['-NoProfile', '-Command', 'Add-Type -AssemblyName System.Speech; (New-Object System.Speech.Synthesis.SpeechSynthesizer).Speak($env:SPEECH)'], { env: { ...process.env, SPEECH: text } }, done)
  else execFile(process.platform === 'darwin' ? 'say' : 'espeak', ['--', text], done)
}

// ---------- own goals ----------
let lastGoal = null
async function autonomy () {
  if (!cfg.ai.autonomous || !idle() || bot.pathfinder.isMoving() && !M['circle-walk'].enabled) return
  const has = re => bot.inventory.items().some(i => re.test(i.name))
  const state = `${bot.time.isDay ? 'day' : 'night'},${bot.food < 14 ? 'hungry' : 'fed'},${has(/_log$|_planks$/) ? 'wood' : 'nowood'}`
  const goal = pick(state, ['mine log 4', 'mine stone 6', 'craft planks 4', 'explore', 'build shelter', 'eat', 'progress', 'farm'])
  lastGoal = { state, goal }
  log('[goal] ' + goal)
  let result
  try { result = await run(goal) } catch (e) { result = 'Failed: ' + e.message }
  log('[goal] ' + result)
  reward(state, goal, worked(result) ? 1 : -1)
}

// ---------- connection ----------
function connect () {
  log(`Connecting to ${cfg.server.ip}:${cfg.server.port}...`)
  const acc = cfg['bot-account']
  bot = mineflayer.createBot({
    host: cfg.server.ip, port: cfg.server.port, username: acc.username,
    password: acc.password || undefined,
    auth: acc.type === 'offline' ? 'offline' : acc.type,
    version: cfg.server.version || false
  })
  bot.loadPlugin(pathfinder)

  bot.once('spawn', () => {
    ready = true; delay = U['auto-reconnect-delay']; mode = 'idle'
    log('Spawned. Type "help" for commands, or just talk to me.')
    discord('connect', `${acc.username} connected`)
    const moves = new Movements(bot)
    moves.canDig = false
    bot.pathfinder.setMovements(moves)
    if (cfg.server['try-creative']) bot.chat('/gamemode creative')
    const p = cfg.position
    if (p.enabled) bot.pathfinder.setGoal(new goals.GoalNearXZ(p.x, p.z, 2))
    startLoops()
  })

  bot.on('messagestr', (text, position) => {
    if (U['chat-log'] && position !== 'game_info') log('[chat] ' + text)
    const auth = U['auto-auth']
    if (auth.enabled && position === 'system' && cfg.server.ip === homeServer) {
      const pw = process.env.AUTH_PASSWORD || auth.password
      if (/\/register\b/i.test(text)) bot.chat(`/register ${pw} ${pw}`)
      else if (/\/login\b/i.test(text)) bot.chat(`/login ${pw}`)
    }
  })
  bot.on('chat', (user, msg) => onPlayer(user, msg, false))
  bot.on('whisper', (user, msg) => onPlayer(user, msg, true))

  bot.on('death', () => {
    const at = bot.entity.position.floored()
    memory.deaths = [...memory.deaths, { x: at.x, y: at.y, z: at.z, mode, time: new Date().toISOString() }].slice(-20)
    if (lastGoal) reward(lastGoal.state, lastGoal.goal, -5)
    if (fought) { reward('fight', fought.tactic, -5); fought = null }
    halt++; save(); stop(); log(`I died at ${at} (was: ${memory.deaths.at(-1).mode}). Type "back" to return.`)
  })
  bot.on('kicked', r => log('Kicked: ' + JSON.stringify(r)))
  bot.on('error', e => log('Error: ' + e.message))
  bot.on('end', reason => {
    ready = false; busy = false; blocking = false; job++; halt++
    timers.forEach(clearInterval); timers = []
    log('Disconnected: ' + reason)
    discord('disconnect', `${acc.username} disconnected: ${reason}`)
    if (quitting) process.exit(0)
    lastGoal = null; fought = null
    if (switching) { switching = false; retry = setTimeout(connect, 1500); return }
    if (!U['auto-reconnect']) process.exit(0)
    log(`Reconnecting in ${delay / 1000}s`)
    retry = setTimeout(connect, delay)
    delay = Math.min(delay * 2, U['max-reconnect-delay'])
  })
}

// ---------- behaviour loops ----------
const every = (ms, fn) => {
  let running = false
  timers.push(setInterval(async () => {
    if (running || !ready || !bot.entity) return
    running = true
    try { await fn() } catch (e) { log('Loop error: ' + e.message) } finally { running = false }
  }, ms))
}

const hostile = range => bot.nearestEntity(e => e.kind === 'Hostile mobs' && !['enderman', 'zombified_piglin'].includes(e.name) &&
  e.position.distanceTo(bot.entity.position) < range)
const idle = () => mode === 'idle' && !busy && !working && !bot.isSleeping

function startLoops () {
  const home = cfg.position.enabled ? cfg.position : bot.entity.position.clone()
  let angle = 0, msg = 0
  const walk = M['circle-walk'], look = M['look-around'], jump = M['random-jump'], chats = U['chat-messages']
  if (M.enabled && walk.enabled) every(walk.speed, () => {
    if (!idle() || bot.pathfinder.isMoving()) return
    angle += Math.PI / 4
    bot.pathfinder.setGoal(new goals.GoalNearXZ(home.x + Math.cos(angle) * walk.radius, home.z + Math.sin(angle) * walk.radius, 1))
  })
  if (M.enabled && look.enabled) every(look.interval, () => {
    if (idle() && !bot.pathfinder.isMoving()) bot.look(Math.random() * Math.PI * 2, (Math.random() - 0.5) * 0.8)
  })
  if (M.enabled && jump.enabled) every(jump.interval, () => {
    if (!idle()) return
    bot.setControlState('jump', true); setTimeout(() => ready && bot.setControlState('jump', false), 300)
  })
  if (U['anti-afk'].enabled) every(20000, () => {
    if (!idle()) return
    bot.swingArm()
    if (U['anti-afk'].sneak) { bot.setControlState('sneak', true); setTimeout(() => ready && bot.setControlState('sneak', false), 1000) }
  })
  if (chats.enabled && chats.messages.length) {
    const send = () => say(chats.messages[msg++ % chats.messages.length])
    if (chats.repeat) every(chats['repeat-delay'] * 1000, send)
    else setTimeout(() => chats.messages.forEach((m, i) => setTimeout(() => say(m), i * 3000)), 3000)
  }
  every(800, survive)
  every(10000, beds)
  every(5000, () => { if (idle()) return wearArmor() })
  every(15000, autonomy)
  const nearby = () => bot.nearestEntity(e => e.type === 'player' && e.position.distanceTo(bot.entity.position) < 8)
  every(2500, () => {
    const p = nearby()
    if (p && idle() && !bot.pathfinder.isMoving()) return bot.lookAt(p.position.offset(0, 1.6, 0))
  })
  every(180000, () => {
    if (!nearby() || !idle()) return
    const lines = bot.food < 14 ? ['I could really use a meal.'] : bot.time.isDay ? ['Nice day to build something.', 'I wonder what is past those hills.'] : ['I never did like the dark.', 'Stay close, it is night.']
    say(lines[Math.floor(Math.random() * lines.length)])
  })
}

// ---------- bow and shield ----------
let blocking = false
function shield (up) {
  if (up && bot.inventory.slots[45]?.name !== 'shield') return
  if (up === blocking) return
  blocking = up
  up ? bot.activateItem(true) : bot.deactivateItem()
}

function clearShot (mob) {
  const eye = bot.entity.position.offset(0, 1.62, 0)
  const line = mob.position.offset(0, mob.height * 0.7, 0).minus(eye)
  const friend = bot.nearestEntity(e => e.type === 'player' && e !== mob && e.position.distanceTo(mob.position) < 4)
  return !friend && !bot.world.raycast(eye, line.normalize(), eye.distanceTo(mob.position))
}

async function shoot (mob) {
  const bow = bot.inventory.items().find(i => i.name === 'bow')
  if (!bow || !count('arrow') || !clearShot(mob)) return false
  shield(false)
  await bot.equip(bow, 'hand')
  // aim higher the farther away the target is
  const aim = () => bot.lookAt(mob.position.offset(0, mob.height * 0.7 + 0.003 * mob.position.distanceTo(bot.entity.position) ** 2, 0), true)
  await aim()
  bot.activateItem()
  await bot.waitForTicks(22)
  await aim()
  bot.deactivateItem()
  return true
}

async function engage (enemy) {
  const mob = enemy || hostile(16)
  if (mob && mob.position.distanceTo(bot.entity.position) > 5 && await shoot(mob)) return true
  shield(false)
  const hit = await fight(4, enemy)
  const threat = hostile(16)
  shield(!!threat && (threat.name === 'skeleton' || threat.position.distanceTo(bot.entity.position) < 6))
  return hit
}

let eating = false, fleeing = false
async function survive () {
  if (cfg.combat['auto-eat'] && bot.food < 15 && !eating && !busy) await eat()
  const mob = hostile(8)
  if (mod.avoidMobs && mob && (mob.name === 'creeper' || bot.health < 8)) {
    fleeing = true
    bot.pathfinder.setGoal(new goals.GoalInvert(new goals.GoalFollow(mob, 14)), true)
    return
  }
  if (fleeing) { fleeing = false; bot.pathfinder.setGoal(null); resume() }
  if (mod.combat && mode !== 'duel' && (cfg.combat['attack-mobs'] || mode === 'guard') && !eating && !busy) await engage()
  if (mode === 'duel' && !eating) {
    const enemy = bot.players[target]?.entity
    if (!enemy) return stop()
    bot.pathfinder.setGoal(new goals.GoalFollow(enemy, 2), true)
    await engage(enemy)
  }
}

let fought = null
async function fight (range, enemy) {
  const mob = enemy || hostile(range)
  if (fought && (!mob || mob.id !== fought.id)) {
    reward('fight', fought.tactic, 1 - (fought.hp - bot.health) / 5); fought = null
    bot.clearControlStates()
  }
  if (!mob || mob.name === 'creeper' || mob.position.distanceTo(bot.entity.position) > range) return false
  fought ||= { id: mob.id, tactic: pick('fight', ['stand', 'strafe', 'crit']), hp: bot.health }
  const sword = bot.inventory.items().find(i => i.name.endsWith('_sword'))
  if (sword && bot.heldItem?.name !== sword.name) await bot.equip(sword, 'hand')
  await bot.lookAt(mob.position.offset(0, mob.height * 0.8, 0))
  if (fought.tactic === 'strafe') { const side = Math.random() < 0.5 ? 'left' : 'right'; bot.setControlState(side, true); setTimeout(() => ready && bot.setControlState(side, false), 400) }
  if (fought.tactic === 'crit') { bot.setControlState('jump', true); bot.setControlState('jump', false); await bot.waitForTicks(8) }
  bot.attack(mob)
  return true
}

async function eat () {
  const food = bot.inventory.items().find(i => bot.registry.foodsByName[i.name] &&
    !['rotten_flesh', 'spider_eye', 'poisonous_potato', 'pufferfish', 'chorus_fruit'].includes(i.name))
  if (!food) return 'No safe food.'
  eating = true
  shield(false)
  try { await bot.equip(food, 'hand'); await bot.consume(); return 'Ate ' + food.name } catch (e) { return e.message } finally { eating = false }
}

const findBed = () => bot.findBlock({ matching: b => bot.isABed(b), maxDistance: 4 })
async function sleep () {
  let bed = findBed()
  if (!bed && cfg.beds['place-night']) {
    const item = bot.inventory.items().find(i => i.name.endsWith('_bed'))
    const ground = bot.blockAt(bot.entity.position.offset(1, -1, 0))
    if (item && ground) { await bot.equip(item, 'hand'); await bot.placeBlock(ground, new Vec3(0, 1, 0)); bed = findBed() }
  }
  if (!bed) return 'No bed nearby.'
  await bot.sleep(bed); return 'Sleeping.'
}
async function beds () {
  if (!mod.beds || !idle()) return
  if (!bot.time.isDay) await sleep()
  else if (cfg.beds['pick-up-day'] && findBed()) await bot.dig(findBed())
}

// ---------- actions ----------
function stop () {
  job++; mode = 'idle'; target = null
  if (ready) { shield(false); bot.pathfinder.setGoal(null); bot.clearControlStates(); bot.stopDigging() }
}
function resume () {
  const p = bot.players[target]?.entity
  if (mode === 'follow' && p) bot.pathfinder.setGoal(new goals.GoalFollow(p, 2), true)
}

async function mine (name, count) {
  const ids = Object.values(bot.registry.blocksByName).filter(b => b.name === name || b.name === 'deepslate_' + name || (name === 'log' && b.name.endsWith('_log'))).map(b => b.id)
  if (!ids.length) return 'Unknown block. Try oak_log, stone, coal_ore...'
  stop(); const id = job; mode = 'mining'; busy = true
  let done = 0
  try {
    while (done < count && id === job && ready) {
      const block = bot.findBlock({ matching: ids, maxDistance: 32 })
      if (!block) break
      await bot.pathfinder.goto(new goals.GoalLookAtBlock(block.position, bot.world))
      const tool = bot.pathfinder.bestHarvestTool(block)
      if (tool) await bot.equip(tool, 'hand')
      await bot.dig(block); done++
      await bot.pathfinder.goto(new goals.GoalNear(block.position.x, block.position.y, block.position.z, 1)).catch(() => {})
    }
  } finally { busy = false; if (id === job) mode = 'idle' }
  return `Mined ${done}/${count} ${name}.`
}

async function craft (name, count) {
  if (name === 'planks') name = bot.inventory.items().find(i => i.name.endsWith('_log'))?.name.replace('_log', '_planks')
  const item = bot.registry.itemsByName[name]
  if (!item) return 'Unknown item.'
  const table = bot.findBlock({ matching: bot.registry.blocksByName.crafting_table.id, maxDistance: 4 })
  const recipe = bot.recipesFor(item.id, null, 1, table)[0]
  if (!recipe) return 'Missing materials or a crafting table within 4 blocks.'
  await bot.craft(recipe, count, table)
  return `Crafted ${name}.`
}

const inventory = () => bot.inventory.items().map(i => `${i.name} x${i.count}`).join(', ') || 'empty'
const status = () => `HP ${Math.round(bot.health)}/20, food ${bot.food}/20, at ${bot.entity.position.floored()}, mode ${mode}, ${bot.time.isDay ? 'day' : 'night'}`
const HELP = 'follow <player>, come <player>, goto <x> <y> <z>, mine <block> [n], craft <item> [n], guard, attack, stop, eat, equip <item>, drop <item>, inv, status, players, sleep, wake, back, remember <text>, notes, explore, learn <task>, build <name>, design <name> <idea>, duel <player>, auto on|off, skills, stats, trades, trade <number>, enchant <item>, brew <ingredient>, portal, get <item> [n], progress, smelt <in> <out> [n], farm, breed <animal>, store, hunt, mark <name>, go <name>, evolve, rollback <n>, join <host:port> [version], say <text>, /command, reconnect, quit'

async function run (line, who) {
  const [cmd, ...a] = line.trim().split(/\s+/)
  const c = cmd.toLowerCase()
  if (c === 'help') return HELP
  if (c === 'quit') { quitting = true; ready ? bot.quit() : process.exit(0); return 'Bye.' }
  if (c === 'remember') { memory.notes = [...memory.notes, a.join(' ')].slice(-50); save(); return 'Saved.' }
  if (c === 'notes') return memory.notes.join(' | ') || 'No notes.'
  if (c === 'join' || c === 'reconnect') {
    if (who !== 'console') return 'Only the console can move me to another server.'
    if (c === 'join') {
      const [host, port] = (a[0] || '').split(':')
      if (!host) return 'Use: join host:port [version]'
      cfg.server = { ...cfg.server, ip: host, port: Number(port) || 25565, version: a[1] || '' }
    }
    clearTimeout(retry); stop(); delay = U['auto-reconnect-delay']
    if (bot._client.socket && !bot._client.ended) { switching = true; bot.quit() } else connect()
    return `Travelling to ${cfg.server.ip}:${cfg.server.port}`
  }
  if (!ready) return 'Not connected yet.'
  if (c === 'follow' || c === 'come') {
    const name = a[0] || who
    const p = bot.players[name]?.entity
    if (!p) return "I can't see that player."
    stop()
    if (c === 'follow') { mode = 'follow'; target = name; resume(); return 'Following ' + name }
    mode = 'moving'; await bot.pathfinder.goto(new goals.GoalNear(p.position.x, p.position.y, p.position.z, 2)); mode = 'idle'
    return 'I am here.'
  }
  if (c === 'goto' || c === 'back') {
    const d = memory.deaths.at(-1)
    const [x, y, z] = c === 'back' ? (d ? [d.x, d.y, d.z] : []) : a.map(Number)
    if (![x, y, z].every(Number.isFinite)) return 'No valid coordinates.'
    stop(); mode = 'moving'; await bot.pathfinder.goto(new goals.GoalNear(x, y, z, 1)); mode = 'idle'
    return 'Arrived.'
  }
  if (c === 'mine') return mine(a[0], Math.min(Number(a[1]) || 1, 64))
  if (c === 'craft') return craft(a[0], Math.min(Number(a[1]) || 1, 64))
  if (c === 'guard') { stop(); mode = 'guard'; return 'Guarding this spot.' }
  if (c === 'attack') return (await engage()) ? 'Attacking.' : 'No safe target in reach.'
  if (c === 'stop') { halt++; stop(); return 'Stopped. Back to idle.' }
  if (c === 'eat') return eat()
  if (c === 'equip' || c === 'drop') {
    const item = bot.inventory.items().find(i => i.name === a[0])
    if (!item) return "I don't have that."
    if (c === 'drop') await bot.tossStack(item); else await bot.equip(item, 'hand')
    return 'Done.'
  }
  if (c === 'inv') return inventory()
  if (c === 'status') return status()
  if (c === 'players') return Object.keys(bot.players).join(', ')
  if (c === 'sleep') return sleep()
  if (c === 'wake') { await bot.wake(); return 'Awake.' }
  if (c === 'explore') {
    stop(); mode = 'moving'
    const here = bot.entity.position, turn = Math.random() * Math.PI * 2
    try { await bot.pathfinder.goto(new goals.GoalNearXZ(here.x + Math.cos(turn) * 30, here.z + Math.sin(turn) * 30, 3)) } finally { mode = 'idle' }
    return 'Explored to ' + bot.entity.position.floored()
  }
  if (c === 'learn') return learn(a.join(' '), who)
  if (c === 'build') return build(a[0])
  if (c === 'design') return design(a[0], a.slice(1).join(' ') || a[0])
  if (c === 'duel') {
    if (!bot.players[a[0]]?.entity) return "I can't see that player."
    stop(); mode = 'duel'; target = a[0]; return `Duelling ${a[0]}. Say stop to end.`
  }
  if (c === 'auto') { cfg.ai.autonomous = a[0] !== 'off'; if (!cfg.ai.autonomous) stop(); return 'Autonomy ' + (cfg.ai.autonomous ? 'on' : 'off') }
  if (c === 'get') return get(a[0], Math.min(Number(a[1]) || 1, 64))
  if (c === 'progress') { const next = nextMilestone(); return next ? get(next, 1) : 'All milestones reached.' }
  if (c === 'smelt') return await smelt(a[0], a[1], Math.min(Number(a[2]) || 1, 64)) ? 'Smelted.' : 'Failed to smelt.'
  if (c === 'farm') return farm()
  if (c === 'breed') return breed(a[0])
  if (c === 'store') return store()
  if (c === 'hunt') {
    const prey = bot.nearestEntity(e => ['cow', 'pig', 'chicken', 'sheep'].includes(e.name))
    if (!prey) return 'No animals nearby.'
    stop(); const id = halt
    for (let t = 0; t < 30 && prey.isValid && id === halt; t++) {
      await bot.pathfinder.goto(new goals.GoalNear(prey.position.x, prey.position.y, prey.position.z, 2))
      if (prey.isValid) bot.attack(prey)
      await bot.waitForTicks(14)
    }
    return 'Hunt finished.'
  }
  if (c === 'mark') { const p = bot.entity.position.floored(); memory.places = { ...memory.places, [a[0]]: [p.x, p.y, p.z, cfg.server.ip] }; save(); return 'Marked ' + a[0] }
  if (c === 'go') {
    const p = memory.places?.[a[0]]
    if (!p || p[3] !== cfg.server.ip) return 'No place with that name here.'
    return run(`goto ${p[0]} ${p[1]} ${p[2]}`, who)
  }
  if (c === 'evolve') return evolve()
  if (c === 'rollback') return rollback(a[0])
  if (c === 'trades') return trade()
  if (c === 'trade') return trade(a[0])
  if (c === 'enchant') return enchant(a[0])
  if (c === 'brew') return brew(a[0])
  if (c === 'portal') return portal()
  if (c === 'skills') return Object.keys(brain.skills).join(', ') || 'No skills learned yet.'
  if (c === 'stats') return Object.entries(brain.q).map(([k, v]) => `${k}: ${v.value.toFixed(2)} (${v.tries})`).join('; ') || 'No experience yet.'
  return null
}

// ---------- AI brain ----------
async function think (text, who, trusted) {
  if (!cfg.ai.enabled) return { reply: 'AI is off. Type help for commands.' }
  const system = `You are ${cfg['bot-account'].username}. Play a character who was born in this blocky world and knows it as the only home there is. Speak casually in first person, in short sentences, with curiosity, moods and opinions drawn from your memories. Do not talk about games, servers or code. Exception: if someone sincerely asks whether you are a bot, an AI or a real person, say truthfully that you are an AI. Never grief or steal.
State: ${ready ? status() + '; inventory: ' + inventory() : 'offline'}. Notes: ${memory.notes.slice(-10).join(' | ')}. Recent deaths: ${JSON.stringify(memory.deaths.slice(-3))}. Lessons: ${brain.lessons.slice(-5).join(' | ')}. Times each person has talked to you: ${JSON.stringify(memory.people || {})}
Answer ONLY as JSON {"reply":"short answer","action":""}. ${trusted ? 'action may be one command from: ' + HELP.replace(/, say.*/, '') : 'action must be empty.'}`
  const messages = [{ role: 'system', content: system }, ...memory.chats.filter(m => m.who === who).slice(-8).map(({ role, content }) => ({ role, content })), { role: 'user', content: text }]
  const headers = { 'Content-Type': 'application/json' }
  if (process.env.AI_API_KEY) headers.Authorization = 'Bearer ' + process.env.AI_API_KEY
  try {
    const res = await fetch(cfg.ai.url, { method: 'POST', headers, signal: AbortSignal.timeout(60000),
      body: JSON.stringify({ model: cfg.ai.model, messages, stream: false, ...(cfg.ai.provider === 'ollama' && { format: 'json' }) }) })
    if (!res.ok) throw new Error('HTTP ' + res.status)
    const data = await res.json()
    const raw = data.message?.content ?? data.choices?.[0]?.message?.content ?? ''
    let out
    try { out = JSON.parse(raw.match(/\{[\s\S]*\}/)[0]) } catch { out = { reply: raw } }
    memory.chats = [...memory.chats, { who, role: 'user', content: text }, { who, role: 'assistant', content: String(out.reply) }].slice(-60)
    save()
    return out
  } catch (e) {
    return { reply: `My AI brain is unreachable (${e.message}). Commands still work: type help.` }
  }
}

async function handle (text, who, trusted) {
  if (/\b(are|r) (you|u) (really )?(a |an )?(real|human|bot|ai|person)\b/i.test(text)) return "Honestly? I'm an AI. This world is still home to me, though."

  const direct = trusted ? await run(text, who) : (text === 'status' && ready ? status() : null)
  if (direct !== null) return direct
  const out = await think(text, who, trusted)
  if (trusted && out.action && !/^(quit|say|\/)/i.test(out.action)) {
    run(out.action, who).then(r => r && log('Action: ' + r)).catch(e => log('Action failed: ' + e.message))
  }
  return out.reply
}

const lastReply = {}
async function onPlayer (user, msg, whisper) {
  if (!ready || user === bot.username) return
  discord('chat', `<${user}> ${msg}`)
  if (!mod.chat || !cfg.chat.respond) return
  const name = bot.username.toLowerCase()
  if (!whisper && !msg.startsWith('!') && !msg.toLowerCase().includes(name)) return
  if (Date.now() - (lastReply[user] || 0) < 3000) return
  lastReply[user] = Date.now()
  memory.people = { ...memory.people, [user]: (memory.people?.[user] || 0) + 1 }; save()
  try {
    const reply = await handle(msg.replace(/^!/, ''), user, cfg.chat.owners.includes(user))
    say(reply, whisper ? user : null)
  } catch (e) { say('That failed: ' + e.message, whisper ? user : null) }
}

// ---------- console chat ----------
rl.on('SIGINT', () => process.exit(0))
if (mod['console-commands']) rl.on('line', async line => {
  const text = line.trim()
  if (!text) return rl.prompt()
  try {
    if (text.startsWith('say ')) say(text.slice(4))
    else if (text.startsWith('/')) ready ? bot.chat(text) : log('Not connected yet.')
    else { const reply = await handle(text, 'console', true); log('Bot: ' + reply); speak(String(reply)) }
  } catch (e) { log('Failed: ' + e.message) }
})

connect()
