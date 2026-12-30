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

const PROGRESS = `CREATE TABLE IF NOT EXISTS hemo_progress (projection TEXT NOT NULL, stream TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY (projection, stream)) WITHOUT ROWID`
const DIRECTORY = `CREATE TABLE IF NOT EXISTS hemo_instances (stream TEXT PRIMARY KEY) WITHOUT ROWID`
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
/** An `Arg`, as D1 wants it. */
const plain = (arg) => (arg === "Null" ? null : Object.values(arg)[0].value)
const prepare = (db, { sql, args }) => db.prepare(sql).bind(...args.map(plain))

/**
 * @param module the program, imported from its .wasm file
 * @param options.authenticate `async (token, env) => ({ id, roles, until_ms }) | null`, in place of
 *   `verify`
 */
export function hemo(module, options = {}) {
  const model = load(module)
  const authenticate = options.authenticate ?? ((token, env) => verify(env.HEMO_SECRET, token))

  let tables
  /** Makes the tables, once in the life of an isolate. */
  const ready = (db) => (tables ??= db
    .batch([PROGRESS, DIRECTORY, ...model("Tables").answer].map((x) => db.prepare(x)))
    .catch((e) => { tables = undefined; throw e }))

  class Instance extends DurableObject {
    #lanes = new Set()
    #stream

    /** Asks the model, in one transaction. */
    #ask(stream, op) {
      const { storage } = this.ctx
      const { answer, wiped } = storage.transactionSync(() => {
        const out = model({ Object: { stream, now_ms: Date.now(), op } }, storage.kv)
        if (out.answer.changed && !out.wiped && this.#stream !== stream) storage.kv.put("stream", stream)
        return out
      })
      if (wiped) {
        this.#stream = undefined
        storage.deleteAlarm()
        storage.deleteAll()
        for (const ws of this.ctx.getWebSockets()) ws.close(1000, "erased")
        return answer
      }
      if (!answer.changed) return answer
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
        try {
          outcome = await this.#work(stream, job.work)
        } catch (e) {
          outcome = failed(String(e?.message ?? e))
        }
        this.#lanes.delete(job.lane)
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
      if (kind === "Fetch") return await request(w, env)
      if (kind === "Queue") {
        const queue = env[w.binding]
        if (!queue) return failed(`there is no queue called ${w.binding}`)
        await queue.sendBatch(w.messages.map((x) => ({ body: JSON.parse(x) })))
        return "Ok"
      }
      const db = env.DB
      await ready(db)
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
    call(stream, op) {
      try {
        const { status, body } = this.#ask(stream, op)
        return { status, body }
      } catch (e) {
        // The model trapped, or wrote too much. Nothing was recorded, and it would be the same again.
        report({ broken: "call", stream, why: String(e?.stack ?? e) })
        return { status: 500, body: JSON.stringify({ error: "failed", detail: "", rejection: null }) }
      }
    }

    alarm() {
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

    /** A WebSocket that gets every event after `after`. */
    fetch(req) {
      const { stream, after, until_ms } = JSON.parse(req.headers.get("hemo-watch"))
      const [client, server] = Object.values(new WebSocketPair())
      this.ctx.acceptWebSocket(server)
      server.serializeAttachment({ at: after, until_ms })
      this.#show(stream, [server])
      const protocol = req.headers.get("sec-websocket-protocol")
      return new Response(null, { status: 101, webSocket: client, headers: protocol ? { "sec-websocket-protocol": "hemo" } : {} })
    }

    webSocketMessage() {}

    webSocketClose(ws, code) {
      try { ws.close(code === 1005 || code === 1006 ? 1000 : code) } catch { /* It is closed already. */ }
    }

    /** Sends each socket what it does not have yet. */
    #show(stream, sockets = this.ctx.getWebSockets()) {
      for (const ws of sockets) {
        try {
          let { at, until_ms } = ws.deserializeAttachment()
          if (until_ms && until_ms <= Date.now()) { ws.close(TOKEN_ENDED, "sign in again"); continue }
          while (true) {
            const { body } = this.#ask(stream, { Events: { after: at, limit: 100 } })
            const { items, version } = JSON.parse(body)
            for (const x of items) { ws.send(JSON.stringify(x)); at = x.meta.seq }
            if (items.length === 0 || at >= version) break
          }
          ws.serializeAttachment({ at, until_ms })
        } catch (e) {
          // The client comes back with the last number it got.
          report({ broken: "watch", stream, why: String(e) })
          try { ws.close(1011) } catch { /* It is closed already. */ }
        }
      }
    }
  }

  async function answer(req, env) {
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
    const { answer: plan } = model({
      Call: { call: {
        method: req.method, path, params: { all: [...url.searchParams].map(([name, value]) => ({ name, value })) },
        key: req.headers.get("idempotency-key") ?? "", body: req.method === "POST" ? await req.text() : "",
        who: { id: who.id, roles: who.roles ?? [], until_ms: who.until_ms ?? 0 },
      } },
    })
    const [kind, p] = Object.entries(plan)[0]
    if (kind === "Answer") return json(p.reply.status, p.reply.body)
    if (kind === "Object") {
      const { status, body } = await env.HEMO.getByName(p.stream).call(p.stream, p.op)
      return json(status, body, status === 503 ? { "retry-after": "1" } : {})
    }
    if (kind === "Watch") {
      if (!watch) return problem(426, "bad_request", "this is a WebSocket")
      const headers = new Headers({ upgrade: "websocket", "hemo-watch": JSON.stringify(p) })
      if (offered[0] === "hemo") headers.set("sec-websocket-protocol", "hemo")
      return await env.HEMO.getByName(p.stream).fetch("https://instance/", { headers })
    }
    await ready(env.DB)
    if (kind === "Read") {
      if (p.first && (await env.HEMO.getByName(p.first.stream).call(p.first.stream, p.first.op)).body !== "true") {
        return problem(409, "not_yet", "", { "retry-after": "1" })
      }
      const { results } = await prepare(env.DB, p.statement).all()
      return json(200, JSON.stringify(results))
    }
    const { results } = await env.DB.prepare("SELECT stream FROM hemo_instances WHERE stream > ? ORDER BY stream LIMIT ?").bind(p.after, POKE_PAGE).all()
    await Promise.all(results.map(({ stream }) => env.HEMO.getByName(stream).call(stream, "Poke")))
    return json(200, JSON.stringify({ poked: results.length, after: results.length === POKE_PAGE ? results.at(-1).stream : null }))
  }

  const worker = {
    async fetch(req, env) {
      try {
        return await answer(req, env)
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
