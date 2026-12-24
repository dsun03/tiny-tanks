/**
 * Import maps from a Tiny Tanks map editor save into the server's level vault.
 *
 * The map editor saves maps in the browser (Ruffle keeps them in localStorage,
 * key "<site>//#tinytanks/maps"). Each saved map already holds its AI
 * waypoints, so the maps go straight into the vault - nobody needs to load or
 * publish them in the editor.
 *
 * Get the save: on the site, open the browser console (F12) and run
 *   copy(localStorage.getItem("www.multiplayer.gg//#tinytanks/maps"))
 * then paste the text into a file.
 *
 * Usage (stop the game server first - it keeps the vault in memory):
 *   node relay/import-maps.mjs <save file>                  list the maps, change nothing
 *   node relay/import-maps.mjs <save file> --write          add the maps to the vault
 *
 * Options:
 *   --only="Heist,Hockey"   import only these maps (by name)
 *   --ctf="Hockey"          these maps are Capture the Flag maps (others are normal)
 *   --update                replace maps that are already in the vault
 *                           (same name and author) instead of skipping them
 *
 * Env: DATA=relay/data/tiny-tanks.json  PORT=8787
 */
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { resolve } from 'node:path'

const DATA = resolve(process.env.DATA || 'relay/data/tiny-tanks.json')
const PORT = Number(process.env.PORT) || 8787

// -- AMF3 (the format of Flash save files) -------------------------------------

class Amf3 {
  constructor(buf, pos) {
    this.b = buf
    this.p = pos
    this.strings = []
    this.objects = []
    this.traits = []
  }

  u8() {
    return this.b[this.p++]
  }

  u29() {
    let v = 0
    for (let i = 0; i < 3; i++) {
      const c = this.u8()
      v = (v << 7) | (c & 0x7f)
      if (!(c & 0x80)) return v
    }
    return (v << 8) | this.u8()
  }

  string() {
    const r = this.u29()
    if (!(r & 1)) return this.strings[r >> 1]
    const n = r >> 1
    const s = this.b.toString('utf8', this.p, this.p + n)
    this.p += n
    if (s) this.strings.push(s)
    return s
  }

  value() {
    const t = this.u8()
    switch (t) {
      case 0: return undefined
      case 1: return null
      case 2: return false
      case 3: return true
      case 4: {
        const v = this.u29()
        return v & 0x10000000 ? v - 0x20000000 : v
      }
      case 5: {
        const v = this.b.readDoubleBE(this.p)
        this.p += 8
        return v
      }
      case 6: return this.string()
      case 9: {
        const r = this.u29()
        if (!(r & 1)) return this.objects[r >> 1]
        const arr = []
        this.objects.push(arr)
        while (this.string() !== '') this.value() // associative part: not used by map saves
        for (let i = 0; i < r >> 1; i++) arr.push(this.value())
        return arr
      }
      case 10: {
        const r = this.u29()
        if (!(r & 1)) return this.objects[r >> 1]
        const obj = {}
        this.objects.push(obj)
        let trait
        if (!(r & 2)) {
          trait = this.traits[r >> 2]
        } else {
          trait = { ext: !!(r & 4), dyn: !!(r & 8), cls: this.string(), names: [] }
          for (let i = 0; i < r >> 4; i++) trait.names.push(this.string())
          this.traits.push(trait)
        }
        if (trait.ext) throw new Error(`unsupported externalizable object ${trait.cls}`)
        for (const name of trait.names) obj[name] = this.value()
        if (trait.dyn) {
          for (let k = this.string(); k !== ''; k = this.string()) obj[k] = this.value()
        }
        return obj
      }
      default:
        throw new Error(`unsupported AMF3 type ${t} at byte ${this.p - 1}`)
    }
  }
}

/** Decode a base64 .sol (as Ruffle stores it) into its top-level values. */
export function readSave(text) {
  const buf = Buffer.from(text.trim().replace(/^"|"$/g, ''), 'base64')
  if (buf.toString('latin1', 6, 10) !== 'TCSO') throw new Error('this is not a Flash save (no TCSO header)')
  let p = 16
  p += 2 + buf.readUInt16BE(p) // save name
  p += 4 // AMF version
  const r = new Amf3(buf, p)
  const out = {}
  while (r.p < buf.length) {
    const key = r.string()
    out[key] = r.value()
    r.p++ // trailing 0
  }
  return out
}

// -- saved map -> vault map ------------------------------------------------------

/** String(v) as ActionScript 3 writes it (arrays join with ",", points as "(x=.., y=..)"). */
function as3String(v) {
  if (Array.isArray(v)) return v.map(as3String).join(',')
  if (v === null || v === undefined) return ''
  if (typeof v === 'object') return 'x' in v && 'y' in v ? `(x=${as3String(v.x)}, y=${as3String(v.y)})` : '[object Object]'
  return String(v)
}

/**
 * A saved map is [name, author, size, level, camera, spawns, waypoints, flags].
 * The vault format is what the game's uploadLevelToVault sends.
 */
export function toVaultMap(saved) {
  const [name, author, size, level, , spawns, waypoints, flags] = saved
  const join = (list) => (list || []).map(as3String).join('@')
  return {
    name: String(name),
    author: String(author),
    size: size === 'Small' ? '0' : size === 'Large' ? '1' : '2',
    players: String((spawns || []).filter((s) => Array.isArray(s) && s[2] !== -1).length),
    mapdata: `${join(level)}#${join(spawns)}#${join(flags?.[0])}@${join(flags?.[1])}`,
    aidata: join(waypoints),
  }
}

// -- command line ------------------------------------------------------------------

function option(name) {
  const arg = process.argv.find((a) => a.startsWith(`--${name}=`))
  return arg ? arg.slice(name.length + 3).split(',').map((s) => s.trim()).filter(Boolean) : null
}

function serverRunning() {
  return new Promise((done) => {
    const socket = connect(PORT, '127.0.0.1')
    socket.once('connect', () => { socket.destroy(); done(true) })
    socket.once('error', () => done(false))
  })
}

async function main() {
  const file = process.argv.slice(2).find((a) => !a.startsWith('--'))
  if (!file) {
    console.log('usage: node relay/import-maps.mjs <save file> [--write] [--only="A,B"] [--ctf="A"] [--update]')
    process.exit(1)
  }
  const write = process.argv.includes('--write')
  const update = process.argv.includes('--update')
  const only = option('only')
  const ctf = option('ctf') || []

  const saved = readSave(readFileSync(file, 'utf8')).maparray || []
  const state = JSON.parse(readFileSync(DATA, 'utf8'))
  const vault = state.backend
  let changes = 0

  for (const map of saved.map(toVaultMap)) {
    if (only && !only.includes(map.name)) {
      console.log(`  leave out  ${map.name} by ${map.author}`)
      continue
    }
    const gametype = ctf.includes(map.name) ? '2' : '0'
    const type = gametype === '2' ? 'CTF' : 'normal'
    const existing = vault.maps.find((m) => m.name === map.name && m.author === map.author)
    if (existing && !update) {
      console.log(`  skip       ${map.name} by ${map.author} (already in the vault as map ${existing.id}; --update replaces it)`)
      continue
    }
    if (existing) {
      Object.assign(existing, map, { gametype })
      console.log(`  replace    ${map.name} by ${map.author} (map ${existing.id}, ${type})`)
    } else {
      const id = vault.nextMapId++
      vault.maps.push({ id, ...map, gametype, special: '0', thumbsup: 0, thumbsdown: 0, date: Date.now() })
      console.log(`  add        ${map.name} by ${map.author} (map ${id}, ${type}, ${map.players} spawns)`)
    }
    changes++
  }

  if (!write) {
    console.log(`\n${changes} change(s). Nothing written: run again with --write to change the vault.`)
    return
  }
  if (!changes) {
    console.log('\nNothing to change.')
    return
  }
  if (await serverRunning()) {
    console.log(`\nThe game server is running on port ${PORT}. Stop it first (Ctrl+C): it would overwrite the vault.`)
    process.exit(1)
  }
  const backup = `${DATA}.before-import-${new Date().toISOString().replace(/[:.]/g, '-')}`
  copyFileSync(DATA, backup)
  writeFileSync(DATA, JSON.stringify(state, null, 2))
  console.log(`\n${changes} change(s) written to ${DATA}\nbackup: ${backup}`)
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  main().catch((err) => {
    console.error(err.message)
    process.exit(1)
  })
}
