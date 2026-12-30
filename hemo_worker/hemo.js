// The JavaScript side of `host.blood`: a Worker that asks the model what to do, and does it.
//
//   import bank from "./bank.wasm"
//   import { hemo } from "hemo"
//   const { Instance, worker } = hemo(bank)
//   export { Instance }
//   export default worker
//
// It needs three bindings: HEMO, the Durable Object `Instance`; DB, a D1 database; and the secret
// HEMO_SECRET, of at least 32 characters, that signs the tokens of `token.js`. Nothing is decided here.
import { DurableObject } from "cloudflare:workers"
import { masked, open, seal } from "./sealed.js"
import { verify } from "./token.js"

const decoder = new TextDecoder()
const encoder = new TextEncoder()
const FETCH_MS = 30_000
/** What a saga may keep of an answer. */
const MAX_ANSWER = 128 * 1024
/** Instances in one page of `POST /poke`. */
const POKE_PAGE = 100
/** Memory a model may hold on to between calls. */
const MAX_MEMORY = 32 * 1024 * 1024
/** Closes a WebSocket whose token has ended. */
const TOKEN_ENDED = 4001
/** Closes the WebSocket of someone who may not read this any more. */
const NOT_ALLOWED = 4003
/** How long a command waits for the decision that has its instance. */
const WAIT_MS = 10_000
/** Code from before a deployment can still run for a while, and list instances. */
const LATE_MS = 5 * 60_000
/** Names no kind can have. */
const BACKFILL = "~backfill"
const KEYS = "~key/"

const PROGRESS = `CREATE TABLE IF NOT EXISTS hemo_progress (projection TEXT NOT NULL, stream TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY (projection, stream)) WITHOUT ROWID`
const DIRECTORY = `CREATE TABLE IF NOT EXISTS hemo_instances (id INTEGER PRIMARY KEY AUTOINCREMENT, stream TEXT NOT NULL UNIQUE)`
// The projections and feeds that every instance has met.
const CONSUMERS = `CREATE TABLE IF NOT EXISTS hemo_consumers (name TEXT PRIMARY KEY) WITHOUT ROWID`
// Fails, and the whole batch with it, unless the row says `from`; no row counts as 0.
const ADVANCE = `INSERT INTO hemo_progress (projection, stream, seq)
  VALUES (?1, ?2, CASE WHEN ?3 = 0 OR EXISTS (SELECT 1 FROM hemo_progress WHERE projection = ?1 AND stream = ?2) THEN ?4 END)
  ON CONFLICT (projection, stream) DO UPDATE SET seq = CASE WHEN hemo_progress.seq = ?3 THEN ?4 END`

/** One WebAssembly instance for everyone in the isolate: a call never waits, so they cannot overlap. */
function load(module) {
  let wasm
  let kv, input, value, output, wiped
  const bytes = (at, size) => new Uint8Array(wasm.memory.buffer, at >>> 0, size >>> 0)
  const text = (at, size) => decoder.decode(bytes(at, size))
  const env = {
    hemo_input: (at, size) => bytes(at, size).set(input),
    hemo_output: (at, size) => { output = text(at, size) },
    hemo_get: (at, size) => {
      const found = kv.get(text(at, size))
      if (found === undefined) return -1
      value = encoder.encode(found)
      return value.length
    },
    hemo_take: (at, size) => bytes(at, size).set(value),
    hemo_put: (key, keySize, at, size) => { kv.put(text(key, keySize), text(at, size)) },
    hemo_drop: (at, size) => { kv.delete(text(at, size)) },
    hemo_wipe: () => { wiped = true },
  }
  return (question, storage) => {
    if (!wasm) {
      wasm = new WebAssembly.Instance(module, { env }).exports
      wasm.__wasm_call_ctors?.()
    }
    kv = storage
    input = encoder.encode(JSON.stringify(question))
    output = undefined
    wiped = false
    try {
      wasm.hemo_call(input.length)
      return { answer: JSON.parse(output), wiped }
    } catch (e) {
      // After a trap its memory can be in any state.
      wasm = undefined
      throw e
    } finally {
      kv = value = undefined
      if (wasm && wasm.memory.buffer.byteLength > MAX_MEMORY) wasm = undefined
    }
  }
}

const json = (status, body, headers) => new Response(body, { status, headers: { "content-type": "application/json", ...headers } })
const problem = (status, error, detail = "", headers) => json(status, JSON.stringify({ error, detail, rejection: null }), headers)
const report = (what) => console.error(JSON.stringify({ hemo: what }))
const failed = (why) => ({ Failed: { why } })
/** Gets the keys of `sealed.js`. */
const keys = (env) => (subject, make) => env.HEMO.getByName(KEYS + subject).key({ make })
/** To tell whether a state is the one that was sent last. */
const hash = (text) => { let h = 5381; for (let i = 0; i < text.length; i++) h = (h * 33) ^ text.charCodeAt(i) | 0; return `${text.length}:${h}` }
/** An `Arg`, as D1 wants it. */
const plain = (arg) => (arg === "Null" ? null : Object.values(arg)[0].value)
const prepare = (db, { sql, args }) => db.prepare(sql).bind(...args.map(plain))

/**
 * @param module the program, imported from its .wasm file
 * @param options.authenticate `async (token, env) => ({ id, roles, until_ms }) | null`, in place of
 *   `verify`
 * @param options.observe `(what, env) => {}`, called for every call to an instance and every job, with how it
 *   went and how long it took. For metrics and traces of your own. It must not throw.
 */
export function hemo(module, options = {}) {
  const model = load(module)
  const authenticate = options.authenticate ?? ((token, env) => verify(env.HEMO_SECRET, token))

  const observe = options.observe ?? (() => {})

  let prepared = false
  /** Makes the tables, and has new projections and feeds given their history. Once in the life of an isolate. */
  async function ready(env) {
    if (prepared) return
    const { tables, history } = model("Setup").answer
    await env.DB.batch([PROGRESS, DIRECTORY, CONSUMERS, ...tables].map((x) => env.DB.prepare(x)))
    const fresh = await unmet(env, history)
    if (fresh.length) await env.HEMO.getByName(BACKFILL).backfill(fresh)
    prepared = true
  }
  async function unmet({ DB }, history) {
    const { results } = await DB.prepare("SELECT name FROM hemo_consumers").all()
    const met = new Set(results.map((x) => x.name))
    return history.filter((x) => !met.has(x))
  }

  class Instance extends DurableObject {
    #lanes = new Set()
    #stream
    /** Those who wait for a decision, by calling again when anything changes. */
    #waiting = []
    #sending = new Map()

    /** Asks the model, in one transaction. */
    #ask(stream, op) {
      const { storage } = this.ctx
      const { answer, wiped } = storage.transactionSync(() => {
        const out = model({ Object: { stream, now_ms: Date.now(), op } }, storage.kv)
        if (out.answer.changed && !out.wiped && this.#stream !== stream) storage.kv.put("stream", stream)
        return out
      })
      if (wiped) {
        for (const go of this.#waiting.splice(0)) go()
        this.#stream = undefined
        storage.deleteAlarm()
        storage.deleteAll()
        for (const ws of this.ctx.getWebSockets()) ws.close(1000, "erased")
        return answer
      }
      if (!answer.changed) return answer
      for (const go of this.#waiting.splice(0)) go()
      this.#stream = stream
      // No await since the transaction, so the alarm is stored with it or not at all.
      if (answer.wake_ms == null) storage.deleteAlarm()
      else storage.setAlarm(answer.wake_ms)
      for (const job of answer.jobs) this.#start(stream, job)
      this.#show(stream)
      return answer
    }

    #start(stream, job) {
      if (this.#lanes.has(job.lane)) return
      this.#lanes.add(job.lane)
      this.ctx.waitUntil((async () => {
        let outcome
        const from = Date.now()
        try {
          outcome = await this.#work(stream, job.work)
        } catch (e) {
          outcome = failed(String(e?.message ?? e))
        }
        this.#lanes.delete(job.lane)
        observe({ job: job.lane, stream, ok: !outcome.Failed, ms: Date.now() - from }, this.env)
        if (outcome.Failed) report({ failed: job.lane, stream, why: outcome.Failed.why })
        try {
          this.#ask(stream, { Done: { task: job.task, outcome } })
        } catch (e) {
          // The alarm asks for the job again.
          report({ broken: job.lane, stream, why: String(e) })
        }
      })())
    }

    async #work(stream, work) {
      const { env } = this
      const [kind, w] = typeof work === "string" ? [work] : Object.entries(work)[0]
      if (kind === "Send") {
        const { stream: to, ...rest } = w
        const { status, body } = await env.HEMO.getByName(to).call(to, { Send: { ...rest, final: true } })
        if (status === 200) return "Ok"
        return status === 422 ? { Rejected: { why: JSON.parse(body).rejection } } : failed(`${to}: ${body}`)
      }
      if (kind === "Ask") {
        const all = await Promise.all(w.all.map((x) => env.HEMO.getByName(x.stream).call(x.stream, x.op)))
        const bad = all.findIndex((x) => x.status !== 200)
        return bad < 0 ? { Answered: { response: all[0] } } : failed(`${w.all[bad].stream}: ${all[bad].body}`)
      }
      if (kind === "Fetch") return await request({ ...w, request: { ...w.request, body: await open(w.request.body, keys(env)) } }, env)
      if (kind === "Archive") {
        const bucket = env[w.binding]
        if (!bucket) return failed(`there is no bucket called ${w.binding}`)
        await bucket.put(w.key, w.lines.join("\n") + "\n", { httpMetadata: { contentType: "application/jsonl" } })
        return "Ok"
      }
      if (kind === "Queue") {
        const queue = env[w.binding]
        if (!queue) return failed(`there is no queue called ${w.binding}`)
        await queue.sendBatch(w.messages.map((x) => ({ body: JSON.parse(x) })))
        return "Ok"
      }
      const db = env.DB
      await ready(env)
      if (kind === "List") await db.prepare("INSERT INTO hemo_instances (stream) VALUES (?) ON CONFLICT DO NOTHING").bind(stream).run()
      if (kind === "Unlist") await db.prepare("DELETE FROM hemo_instances WHERE stream = ?").bind(stream).run()
      if (kind === "Erased") {
        await db.batch([...w.statements.map((x) => prepare(db, x)), db.prepare("DELETE FROM hemo_progress WHERE projection = ? AND stream = ?").bind(w.projection, stream)])
      }
      if (kind === "Sql") {
        try {
          await db.batch([db.prepare(ADVANCE).bind(w.projection, stream, w.from, w.to), ...w.statements.map((x) => prepare(db, x))])
        } catch (e) {
          if (!String(e?.message).includes("hemo_progress.seq")) throw e
          const row = await db.prepare("SELECT seq FROM hemo_progress WHERE projection = ? AND stream = ?").bind(w.projection, stream).first()
          return { Behind: { seq: row?.seq ?? 0 } }
        }
      }
      return "Ok"
    }

    /** `op` as in `object.blood`. For the Worker, and for other objects. */
    async call(stream, op) {
      const from = Date.now()
      const answer = await this.#answer(stream, op, from + WAIT_MS)
      observe({ call: typeof op === "string" ? op : Object.keys(op)[0], stream, status: answer.status, root: op.Send?.root || op.Send?.command_id, ms: Date.now() - from }, this.env)
      return answer
    }

    async #answer(stream, op, end) {
      try {
        while (true) {
          const { status, body } = this.#ask(stream, op)
          if (status !== 423) return { status, body }
          // A decision has it, or is still being made. Sent again, the command gets what came of it.
          const left = end - Date.now()
          if (left <= 0) return { status: 503, body: JSON.stringify({ error: "busy", detail: "", rejection: null }) }
          let timer
          await Promise.race([new Promise((go) => { this.#waiting.push(go) }), new Promise((go) => { timer = setTimeout(go, left) })])
          clearTimeout(timer)
        }
      } catch (e) {
        // The model trapped, or wrote too much. Nothing was recorded, and it would be the same again.
        report({ broken: "call", stream, why: String(e?.stack ?? e) })
        return { status: 500, body: JSON.stringify({ error: "failed", detail: "", rejection: null }) }
      }
    }

    async alarm() {
      const job = this.ctx.storage.kv.get("backfill")
      if (job) return await this.#backfill(job)
      const stream = this.#stream ?? this.ctx.storage.kv.get("stream")
      if (!stream) return
      try {
        this.#ask(stream, "Wake")
      } catch (e) {
        // Thrown further, it would be tried six times and then never again.
        report({ broken: "alarm", stream, why: String(e) })
        this.ctx.storage.setAlarm(Date.now() + 60_000)
      }
    }

    /** Has every instance meet `names`, which gives them their history. */
    backfill(names) {
      const { storage } = this.ctx
      const job = storage.kv.get("backfill")
      if (job && !job.late && names.every((x) => job.names.includes(x))) return
      storage.kv.put("backfill", { names: [...new Set([...(job?.names ?? []), ...names])], after: 0, late: false })
      storage.setAlarm(Date.now())
    }

    async #backfill(job) {
      const { storage } = this.ctx
      const { DB, HEMO } = this.env
      const save = (next, ms) => {
        // Someone may have asked for more meanwhile. Then it starts over.
        if (JSON.stringify(storage.kv.get("backfill")) !== JSON.stringify(job)) return storage.setAlarm(Date.now())
        if (next) { storage.kv.put("backfill", next); storage.setAlarm(Date.now() + ms) } else storage.kv.delete("backfill")
      }
      try {
        const { results } = await DB.prepare("SELECT id, stream FROM hemo_instances WHERE id > ? ORDER BY id LIMIT ?").bind(job.after, POKE_PAGE).all()
        const said = await Promise.all(results.map(({ stream }) => HEMO.getByName(stream).call(stream, { Meet: { expect: job.names } })))
        // The deployment has not reached all of them. To meet twice does nothing.
        if (said.some((x) => x.status === 409)) return save(job, 2000)
        said.forEach((x, i) => { if (x.status !== 200) report({ broken: "backfill", stream: results[i].stream, why: x.body }) })
        if (results.length) return save({ ...job, after: results.at(-1).id }, 0)
        if (job.late) return save(undefined)
        await DB.batch(job.names.map((x) => DB.prepare("INSERT INTO hemo_consumers (name) VALUES (?) ON CONFLICT DO NOTHING").bind(x)))
        save({ ...job, late: true }, LATE_MS)
      } catch (e) {
        report({ broken: "backfill", why: String(e) })
        storage.setAlarm(Date.now() + 10_000)
      }
    }

    /** The key of the subject this object is for: made when `make`, forgotten when `forget`. */
    async key({ make = false, forget = false } = {}) {
      const { kv } = this.ctx.storage
      if (forget) { await this.ctx.storage.deleteAll(); return null }
      let key = kv.get("key")
      if (!key && make) { key = crypto.getRandomValues(new Uint8Array(32)); kv.put("key", key) }
      return key ?? null
    }

    /** A WebSocket that gets every event after `after`, or every state. */
    fetch(req) {
      const { stream, after, who, state } = JSON.parse(decodeURIComponent(req.headers.get("hemo-watch")))
      const [client, server] = Object.values(new WebSocketPair())
      this.ctx.acceptWebSocket(server)
      server.serializeAttachment({ at: after, who, state })
      this.#show(stream, [server])
      const protocol = req.headers.get("sec-websocket-protocol")
      return new Response(null, { status: 101, webSocket: client, headers: protocol ? { "sec-websocket-protocol": "hemo" } : {} })
    }

    /** Sealed values are opened on the way out, so sending can take a moment. The order stays. */
    #send(ws, text) {
      if (!text.includes('"sealed"')) { if (!this.#sending.has(ws)) { ws.send(text); return } }
      const before = this.#sending.get(ws) ?? Promise.resolve()
      const mine = before.then(async () => { ws.send(await open(text, keys(this.env))) }).catch(() => { try { ws.close(1011) } catch { /* It is closed already. */ } })
      this.#sending.set(ws, mine)
      this.ctx.waitUntil(mine.then(() => { if (this.#sending.get(ws) === mine) this.#sending.delete(ws) }))
    }

    webSocketMessage() {}

    webSocketClose(ws, code) {
      try { ws.close(code === 1005 || code === 1006 ? 1000 : code) } catch { /* It is closed already. */ }
    }

    /** Sends each socket what it does not have yet. */
    #show(stream, sockets = this.ctx.getWebSockets()) {
      for (const ws of sockets) {
        try {
          const now = ws.deserializeAttachment()
          const { who, state } = now
          let { at } = now
          if (who.until_ms && who.until_ms <= Date.now()) { ws.close(TOKEN_ENDED, "sign in again"); continue }
          const get = (op) => {
            const { status, body } = this.#ask(stream, op)
            if (status === 200) return body
            if (status !== 401 && status !== 403) throw new Error(body)
            ws.close(NOT_ALLOWED, "not allowed")
          }
          if (state) {
            const body = get({ State: { who } })
            if (body === undefined) continue
            const seen = hash(body)
            if (seen === now.seen) continue
            this.#send(ws, body)
            ws.serializeAttachment({ ...now, seen })
            continue
          }
          let body
          while ((body = get({ Events: { after: at, limit: 100, who } })) !== undefined) {
            const { items, version, after } = JSON.parse(body)
            for (const x of items) this.#send(ws, JSON.stringify(x))
            at = after
            if (at >= version) break
          }
          if (body !== undefined) ws.serializeAttachment({ ...now, at })
        } catch (e) {
          // The client comes back with the last number it got.
          report({ broken: "watch", stream, why: String(e) })
          try { ws.close(1011) } catch { /* It is closed already. */ }
        }
      }
    }
  }

  async function answer(req, env, ctx) {
    const url = new URL(req.url)
    const watch = req.headers.get("upgrade")?.toLowerCase() === "websocket"
    // A browser cannot give a WebSocket headers, but it can name protocols: ["hemo", token].
    const offered = (req.headers.get("sec-websocket-protocol") ?? "").split(",").map((x) => x.trim())
    const token = req.headers.get("authorization")?.match(/^Bearer (.+)$/i)?.[1] ?? (watch && offered[0] === "hemo" ? offered[1] : undefined)
    let who = { id: "", roles: [], until_ms: 0 }
    if (token !== undefined) {
      who = await authenticate(token, env)
      if (!who) return problem(401, "not_signed_in")
    }
    let path
    try {
      path = url.pathname.slice(1).split("/").map(decodeURIComponent)
    } catch {
      return problem(400, "bad_request", "the path does not decode")
    }
    if (path[0] === "keys" && path.length === 1 && req.method === "DELETE") {
      // Whoever may manage. The model says so about any other thing of theirs.
      const { answer: may } = model({ Call: { call: { method: "GET", path: ["status"], params: { all: [] }, key: "", body: "", who: { id: who.id, roles: who.roles ?? [], until_ms: 0 } } } })
      if (may !== "Progress") return json(may.Answer.reply.status, may.Answer.reply.body)
      const subject = url.searchParams.get("subject")
      if (!subject) return problem(400, "bad_request", "say whose, with ?subject=")
      await env.HEMO.getByName(KEYS + subject).key({ forget: true })
      return json(200, "true")
    }
    // Any request will do for new projections and feeds to start on their history. None has to wait for it.
    if (!prepared) ctx.waitUntil(ready(env).catch((e) => report({ broken: "setup", why: String(e) })))
    const body = req.method === "POST" ? await req.text() : ""
    const { answer: plan } = model({
      Call: { call: {
        method: req.method, path, params: { all: [...url.searchParams].map(([name, value]) => ({ name, value })) },
        key: req.headers.get("idempotency-key") ?? "", body: masked(body),
        who: { id: who.id, roles: who.roles ?? [], until_ms: who.until_ms ?? 0 },
      } },
    })
    if (plan === "Progress") await ready(env)
    if (plan === "Progress") return json(200, JSON.stringify({ backfilling: await unmet(env, model("Setup").answer.history) }))
    const [kind, p] = Object.entries(plan)[0]
    if (kind === "Answer") return json(p.reply.status, p.reply.body)
    const ask = ({ stream, op }) => env.HEMO.getByName(stream).call(stream, op)
    if (p.first?.length && !(await Promise.all(p.first.map(ask))).every((x) => x.body === "true")) return problem(409, "not_yet", "", { "retry-after": "1" })
    if (kind === "Object") {
      // Only now it is known that they may, and that is when keys are made.
      const [op] = Object.values(p.op)
      for (const part of ["command", "input"]) if (typeof op?.[part] === "string") op[part] = await seal(body, keys(env))
      const { status, body: said } = await ask(p)
      return json(status, await open(said, keys(env)), status === 503 ? { "retry-after": "1" } : {})
    }
    if (kind === "Watch") {
      if (!watch) return problem(426, "bad_request", "this is a WebSocket")
      const headers = new Headers({ upgrade: "websocket", "hemo-watch": encodeURIComponent(JSON.stringify(p)) })
      if (offered[0] === "hemo") headers.set("sec-websocket-protocol", "hemo")
      return await env.HEMO.getByName(p.stream).fetch("https://instance/", { headers })
    }
    await ready(env)
    if (kind === "Read") {
      const { results } = await prepare(env.DB, p.statement).all()
      return json(200, await open(JSON.stringify(results), keys(env)))
    }
    const { results } = await env.DB.prepare("SELECT id, stream FROM hemo_instances WHERE id > ? ORDER BY id LIMIT ?").bind(Number(p.after) || 0, POKE_PAGE).all()
    await Promise.all(results.map(({ stream }) => env.HEMO.getByName(stream).call(stream, "Poke")))
    return json(200, JSON.stringify({ poked: results.length, after: results.length === POKE_PAGE ? results.at(-1).id : null }))
  }

  const worker = {
    async fetch(req, env, ctx) {
      try {
        return await answer(req, env, ctx)
      } catch (e) {
        report({ broken: "request", why: String(e?.stack ?? e) })
        // The object may be moving, or D1 busy. With the same key it is safe to send it again.
        return problem(503, "busy")
      }
    },
  }
  return { Instance, worker }
}

async function request({ key, request: r }, env) {
  const headers = new Headers({ "idempotency-key": key })
  for (const { name, value, secret } of r.headers) {
    if (secret && env[secret] === undefined) return failed(`there is no secret called ${secret}`)
    headers.set(name, value + (secret ? env[secret] : ""))
  }
  const res = await fetch(r.url, { method: r.method, headers, body: r.method === "GET" || r.method === "HEAD" ? undefined : r.body, signal: AbortSignal.timeout(FETCH_MS) })
  const body = await res.text()
  if (res.status === 429 || res.status >= 500) return failed(`${r.url} answered ${res.status}`)
  if (body.length > MAX_ANSWER) return failed(`${r.url} answered with more than ${MAX_ANSWER} bytes`)
  return { Answered: { response: { status: res.status, body } } }
}
