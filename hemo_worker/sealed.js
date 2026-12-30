// Personal data that is only stored encrypted, with a key for each person. Without the key, what is in the
// history, archives, queues and backups cannot be read.
//
// A client sends and gets `{"subject": "ann", "plain": "1 Main St"}`. The model and everything that stores
// something see `{"subject": "ann", "sealed": ".."}`: the type `hemo.Sealed`. These go by the text, since going
// through JavaScript numbers would lose digits. A quote inside a JSON string is escaped, so they cannot be fooled.
const encoder = new TextEncoder()
const STRING = String.raw`"(?:[^"\\]|\\.)*"`
const PLAIN = new RegExp(String.raw`\{\s*"subject"\s*:\s*(${STRING})\s*,\s*"plain"\s*:\s*(${STRING})\s*\}`, "g")
const SEALED = new RegExp(String.raw`\{"subject":(${STRING}),"sealed":"([A-Za-z0-9+/=]*)"\}`, "g")

const base64 = (bytes) => { let s = ""; for (const b of bytes) s += String.fromCharCode(b); return btoa(s) }
const unbase64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0))

async function replace(text, pattern, keyFor, make, change) {
  const found = [...text.matchAll(pattern)]
  if (!found.length) return text
  const keys = new Map()
  for (const [, subject] of found) if (!keys.has(subject)) keys.set(subject, keyFor(JSON.parse(subject), make))
  const all = await Promise.all(found.map(async ([, subject, value]) => change(subject, value, await keys.get(subject))))
  let i = 0
  return text.replace(pattern, () => all[i++])
}

/** As it will look sealed, for whoever only has to read the rest. */
export const masked = (text) => text.replace(PLAIN, (_, subject) => `{"subject":${subject},"sealed":""}`)

/** `keyFor(subject, make)` answers with 32 bytes, or null. */
export const seal = (text, keyFor) => replace(text, PLAIN, keyFor, true, async (subject, value, key) => {
  // The same value gives the same text, so that a command that is sent again is the same command. That shows
  // which of one person's values are equal, and nothing else. A subject is sealed in too: it cannot be swapped.
  const data = encoder.encode(JSON.parse(value))
  const mac = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  const label = encoder.encode(`${subject}\n`)
  const all = new Uint8Array(label.length + data.length)
  all.set(label)
  all.set(data, label.length)
  const iv = new Uint8Array(await crypto.subtle.sign("HMAC", mac, all)).slice(0, 12)
  const box = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: label }, await cipher(mac, ["encrypt"]), data))
  const out = new Uint8Array(12 + box.length)
  out.set(iv)
  out.set(box, 12)
  return `{"subject":${subject},"sealed":"${base64(out)}"}`
})

/** What cannot be opened becomes `null`. */
export const open = (text, keyFor) => replace(text, SEALED, keyFor, false, async (subject, value, key) => {
  let plain = null
  if (key) {
    try {
      const mac = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
      const all = unbase64(value)
      plain = new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: all.slice(0, 12), additionalData: encoder.encode(`${subject}\n`) }, await cipher(mac, ["decrypt"]), all.slice(12)))
    } catch { /* It was sealed with a key that is gone. */ }
  }
  return `{"subject":${subject},"plain":${JSON.stringify(plain)}}`
})

/** A key of its own for AES, made from the one for HMAC. */
const cipher = async (mac, uses) => await crypto.subtle.importKey("raw", await crypto.subtle.sign("HMAC", mac, encoder.encode("hemo aes")), "AES-GCM", false, uses)
