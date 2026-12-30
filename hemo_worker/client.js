// A client for the HTTP API, for browsers and Node. `hemo-types` makes the types for it:
//
//   import { connect } from "hemo/client"
//   import type { Contract } from "./contract"
//   const bank = connect<Contract>("https://bank.example", { token: () => session.token })
//   const paid = await bank.send("transfer", { from: "ann", to: "bob", amount: 5 })
//   if (paid.ok) console.log(await bank.state("statement", "ann", { atLeast: paid }))

/** Something other than the domain said no: `error` is what `Problem` in `object.blood` lists, or `unreachable`. */
export class HemoError extends Error {
  constructor(status, error, detail = "") {
    super(detail ? `${error}: ${detail}` : error)
    this.status = status
    this.error = error
    this.detail = detail
  }
}

const TOKEN_ENDED = 4001
const NOT_ALLOWED = 4003
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const marks = (atLeast) => [atLeast ?? []].flat().flatMap((x) => (x.all?.length ? x.all : [x])).map((x) => ["at_least", `${x.stream}:${x.version}`])

/**
 * @param options.token the token, or a function that gets one, asked for every request
 * @param options.timeout how long to go on trying, in milliseconds
 */
export function connect(url, { token, timeout = 15_000, fetch = globalThis.fetch.bind(globalThis), WebSocket = globalThis.WebSocket } = {}) {
  const base = url.replace(/\/$/, "")
  const bearer = async () => (typeof token === "function" ? await token() : token)

  /** Tries again while that is safe and can help. */
  async function call(method, path, params = [], { key, body } = {}) {
    const query = new URLSearchParams(params.filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)]))
    const end = Date.now() + timeout
    for (let wait = 50; ; wait = Math.min(wait * 2, 2000)) {
      let failed
      try {
        const auth = await bearer()
        const res = await fetch(`${base}${path}${query.size ? `?${query}` : ""}`, {
          method, body: body === undefined ? undefined : JSON.stringify(body),
          headers: { ...(auth && { authorization: `Bearer ${auth}` }), ...(key && { "idempotency-key": key }) },
          signal: AbortSignal.timeout(Math.max(end - Date.now(), 1)),
        })
        const answer = await res.json()
        if (res.ok || res.status === 422) return { status: res.status, answer }
        failed = new HemoError(res.status, answer.error, answer.detail)
        if (res.status !== 429 && res.status !== 503 && answer.error !== "not_yet") throw failed
      } catch (e) {
        if (e === failed) throw e
        failed = new HemoError(0, "unreachable", String(e?.message ?? e))
      }
      if (Date.now() + wait > end) throw failed
      await sleep(wait)
    }
  }

  /** Follows a WebSocket, through lost connections. */
  function follow(what, kind, id, take, { after = 0, onEnd = () => {} } = {}) {
    let stopped = false, socket, at = after, wait = 100
    const end = (e) => { if (!stopped) { stopped = true; onEnd(e) } }
    const open = async () => {
      if (stopped) return
      let opened = false
      try {
        const auth = await bearer()
        if (stopped) return
        const path = `/${what}/${encodeURIComponent(kind)}/watch?${new URLSearchParams({ id, after: String(at) })}`
        socket = new WebSocket(`${base.replace(/^http/, "ws")}${path}`, auth ? ["hemo", auth] : [])
      } catch { return void setTimeout(open, wait) }
      socket.addEventListener("open", () => { opened = true; wait = 100 })
      socket.addEventListener("message", ({ data }) => {
        if (stopped) return
        const x = JSON.parse(data)
        if (what === "events") at = x.meta.seq
        take(x)
      })
      socket.addEventListener("close", async ({ code }) => {
        if (stopped) return
        if (code === NOT_ALLOWED) return end(new HemoError(403, "not_allowed"))
        if (!opened) {
          // A browser does not say why it could not connect. This does.
          try { await call("GET", `/state/${encodeURIComponent(kind)}`, [["id", id]]) } catch (e) { if (e.status >= 400 && e.status < 500) return end(e) }
        }
        setTimeout(open, code === TOKEN_ENDED ? 0 : wait)
        wait = Math.min(wait * 2, 10_000)
      })
    }
    open()
    return () => { stopped = true; socket?.close(1000) }
  }

  return {
    async send(kind, command, { key = crypto.randomUUID(), at } = {}) {
      const { status, answer } = await call("POST", `/commands/${encodeURIComponent(kind)}`, [["at", at]], { key, body: command })
      if (status === 422) return { ok: false, rejected: JSON.parse(answer.rejection) }
      return at === undefined ? { ok: true, ...answer } : { ok: true, scheduled: answer }
    },
    unschedule: async (kind, id, key) => (await call("DELETE", `/commands/${encodeURIComponent(kind)}`, [["id", id]], { key })).answer,
    state: async (kind, id, { atLeast } = {}) => (await call("GET", `/state/${encodeURIComponent(kind)}`, [["id", id], ...marks(atLeast)])).answer,
    events: async (kind, id, { after, limit, atLeast } = {}) => (await call("GET", `/events/${encodeURIComponent(kind)}`, [["id", id], ["after", after], ["limit", limit], ...marks(atLeast)])).answer,
    query: async (name, params = {}, { atLeast } = {}) => (await call("GET", `/queries/${encodeURIComponent(name)}`, [...Object.entries(params), ...marks(atLeast)])).answer,
    watch: (kind, id, take, options) => follow("state", kind, id, take, options),
    watchEvents: (kind, id, take, options) => follow("events", kind, id, take, options),
  }
}
