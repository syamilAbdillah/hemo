// Tokens that say who somebody is. Runs in a Worker and in Node.
const decoder = new TextDecoder()
const encoder = new TextEncoder()
const base64url = (bytes) => btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "")
const unbase64url = (s) => Uint8Array.from(atob(s.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0))

async function hmac(secret) {
  if (typeof secret !== "string" || secret.length < 32) throw new Error("HEMO_SECRET must have at least 32 characters")
  return await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"])
}

/** A JSON Web Token (HS256) for a user. It cannot be taken back before it ends, so keep `seconds` small. */
export async function sign(secret, { id, roles = [] }, seconds) {
  const part = (x) => base64url(encoder.encode(JSON.stringify(x)))
  const text = `${part({ alg: "HS256", typ: "JWT" })}.${part({ sub: id, roles, exp: Math.floor(Date.now() / 1000) + seconds })}`
  return `${text}.${base64url(new Uint8Array(await crypto.subtle.sign("HMAC", await hmac(secret), encoder.encode(text))))}`
}

/** Who a token of `sign` belongs to, or null. */
export async function verify(secret, token) {
  const key = await hmac(secret)
  try {
    const [head, claims, tag, more] = token.split(".")
    if (more !== undefined || JSON.parse(decoder.decode(unbase64url(head))).alg !== "HS256") return null
    if (!(await crypto.subtle.verify("HMAC", key, unbase64url(tag), encoder.encode(`${head}.${claims}`)))) return null
    const { sub, roles, exp } = JSON.parse(decoder.decode(unbase64url(claims)))
    if (typeof sub !== "string" || sub === "" || typeof exp !== "number" || exp * 1000 <= Date.now()) return null
    return { id: sub, roles: Array.isArray(roles) ? roles.map(String) : [], until_ms: exp * 1000 }
  } catch {
    return null
  }
}
