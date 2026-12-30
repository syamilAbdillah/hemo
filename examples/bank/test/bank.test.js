// The whole thing in workerd, the runtime of Cloudflare Workers, with real Durable Objects, D1 and queues.
import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, test } from "node:test"
import { connect } from "hemo/client"
import { sign } from "hemo/token"
import { run, SECRET } from "./run.js"

let mf, dir, teller, ann, tell
const told = []

const start = async () => { mf = await run(dir) }

const token = (id, roles, seconds = 600) => sign(SECRET, { id, roles }, seconds)

async function ask(auth, method, path, { key, body } = {}) {
  const res = await mf.dispatchFetch(`http://bank.test${path}`, {
    method, headers: { ...(auth && { authorization: `Bearer ${auth}` }), ...(key && { "idempotency-key": key }) }, body: body && JSON.stringify(body),
  })
  return { status: res.status, body: await res.json() }
}

let n = 0
const send = (kind, body, key = `k${++n}`, auth = teller) => ask(auth, "POST", `/commands/${kind}`, { key, body })
const get = async (path, auth = teller) => (await ask(auth, "GET", path)).body

/** Until `check` gives something true, for at most ten seconds. */
async function until(check) {
  const end = Date.now() + 10_000
  while (true) {
    const got = await check()
    if (got) return got
    if (Date.now() > end) assert.fail(`it never came true: ${check}`)
    await new Promise((r) => setTimeout(r, 25))
  }
}

async function account(id, amount) {
  assert.equal((await send("account", { Open: { id, owner: id } })).status, 200)
  const { status, body } = await send("account", { Deposit: { id, amount } })
  assert.equal(status, 200)
  return `${body.stream}:${body.version}`
}
const balance = async (id) => (await get(`/state/account?id=${id}`)).state.balance

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "bank-"))
  teller = await token("t", ["teller"])
  ann = await token("ann", [])
  tell = createServer((req, res) => {
    told.push({ key: req.headers["idempotency-key"], auth: req.headers.authorization })
    res.writeHead(told.length === 1 ? 500 : 200).end("fine")
  }).listen(0, "127.0.0.1")
  await start()
})
after(async () => {
  await mf?.dispose()
  tell?.close()
  await rm(dir, { recursive: true, force: true })
})

test("a command is decided once, and a rejection has its reason", async () => {
  const open = { Open: { id: "once", owner: "once" } }
  const first = await send("account", open, "same")
  assert.deepEqual(first, { status: 200, body: { stream: "account/once", version: 1, all: [] } })
  assert.deepEqual(await send("account", open, "same"), first)
  assert.equal((await send("account", { Deposit: { id: "once", amount: 5 } }, "same")).body.error, "id_reused")
  const no = await send("account", { Withdraw: { id: "once", amount: 1 } })
  assert.equal(no.status, 422)
  assert.deepEqual(JSON.parse(no.body.rejection), { Insufficient: { balance: 0 } })
})

test("commands at the same moment are all counted", async () => {
  await account("busy", 100)
  const all = await Promise.all(Array.from({ length: 50 }, () => send("account", { Withdraw: { id: "busy", amount: 3 } })))
  assert.equal(all.filter((x) => x.status === 200).length, 33)
  assert.equal(await balance("busy"), 1)
})

test("a projection shows what was written, once", async () => {
  const mark = await account("sum", 100)
  for (let i = 0; i < 60; i++) await send("account", { Withdraw: { id: "sum", amount: 1 } })
  const rows = await until(async () => { const r = await ask(teller, "GET", `/queries/summary?id=sum&at_least=${mark.replace(/\d+$/, "62")}`); return r.status === 200 && r.body })
  assert.deepEqual(rows, [{ total_in: 100, total_out: 60, movements: 61 }])
  assert.equal((await ask(teller, "GET", "/queries/summary?id=sum&at_least=account/sum:63")).status, 409)
})

test("a projection is built anew from history", async () => {
  await account("again", 7)
  await until(async () => (await get("/queries/summary?id=again")).length)
  const db = await mf.getD1Database("DB")
  await db.batch(["DELETE FROM summaries", "DELETE FROM hemo_progress"].map((x) => db.prepare(x)))
  const poked = (await ask(teller, "POST", "/poke")).body
  assert.ok(poked.poked > 0 && poked.after === null)
  assert.deepEqual(await until(async () => { const r = await get("/queries/summary?id=again"); return r.length && r }), [{ total_in: 7, total_out: 0, movements: 1 }])
  // The same answer as before in a table that was never emptied.
  assert.deepEqual(await until(async () => { const r = await get("/queries/summary?id=busy"); return r.length && r }), [{ total_in: 100, total_out: 99, movements: 34 }])
})

test("a transfer is on both accounts or on none, and frees them", async () => {
  await account("from", 100)
  await account("to", 1)
  const ok = await send("transfer", { from: "from", to: "to", amount: 30 }, "pay")
  assert.deepEqual([ok.status, ok.body.all], [200, [{ stream: "account/from", version: 3 }, { stream: "account/to", version: 3 }]])
  assert.deepEqual(await send("transfer", { from: "from", to: "to", amount: 30 }, "pay"), ok)
  assert.deepEqual(JSON.parse((await send("transfer", { from: "from", to: "nobody", amount: 20 })).body.rejection), "NotOpen")
  assert.deepEqual([await balance("from"), await balance("to")], [70, 31])
  // In a circle, all at once: whoever waits for whom, it ends.
  await account("third", 100)
  const ring = ["from", "to", "third"]
  const all = await Promise.all(Array.from({ length: 30 }, (_, i) => send("transfer", { from: ring[i % 3], to: ring[(i + 1) % 3], amount: 1 })))
  assert.ok(all.every((x) => x.status === 200), JSON.stringify(all.find((x) => x.status !== 200)))
  assert.deepEqual([await balance("from"), await balance("to"), await balance("third")], [70, 31, 100])
})

test("a view shows what was written to whom it is for, and nobody else", async () => {
  const mark = await account("vic", 100)
  const vic = await token("vic", [])
  const path = `/state/statement?id=vic&at_least=${mark}`
  const page = await until(async () => { const r = await ask(vic, "GET", path); return r.status === 200 && r.body })
  assert.deepEqual(page.state, { owner: "vic", open: true, balance: 100, movements: 1, address: null })
  assert.equal((await ask(ann, "GET", "/state/statement?id=vic")).status, 403)
  assert.equal((await ask(undefined, "GET", "/state/statement?id=vic")).status, 401)
  assert.equal((await ask(vic, "GET", "/state/account?id=vic")).status, 403)
  assert.equal((await ask(vic, "GET", "/state/statement?id=vic&at_least=account/vic:3")).body.error, "not_yet")
  const wealth = await until(async () => { const r = await ask(vic, "GET", `/state/wealth?id=vic&at_least=${mark}`); return r.status === 200 && r.body })
  assert.deepEqual(wealth.state, { accounts: [{ account: "vic", balance: 100 }], sum: 100 })
})

test("an address is stored only sealed, and forgotten everywhere with its key", async () => {
  await account("sue", 5)
  const sue = await token("sue", [])
  const move = { Move: { id: "sue", address: { subject: "sue", plain: 'Main St 1, "Ü"' } } }
  const moved = await send("account", move, "move", sue)
  assert.equal(moved.status, 200)
  // Sent again it is the same command, although it is sealed again.
  assert.deepEqual(await send("account", move, "move", sue), moved)
  assert.deepEqual(JSON.parse((await send("account", { Move: { id: "sue", address: { subject: "ann", plain: "x" } } }, undefined, sue)).body.rejection), "NotTheOwner")
  const see = async () => (await ask(sue, "GET", "/state/statement?id=sue")).body.state?.address
  assert.deepEqual(await until(see), { subject: "sue", plain: 'Main St 1, "Ü"' })
  const raw = await (await mf.getDurableObjectNamespace("HEMO")).getByName("account/sue").call("account/sue", { Events: { after: 2, limit: 1, who: null } })
  assert.ok(raw.body.includes('"sealed":"') && !raw.body.includes("Main"))
  assert.equal((await ask(sue, "DELETE", "/keys?subject=sue")).status, 403)
  assert.equal((await ask(teller, "DELETE", "/keys?subject=sue")).status, 200)
  assert.deepEqual(await see(), { subject: "sue", plain: null })
})

test("a rewrite reaches what was made from the events", async () => {
  await account("rae", 50)
  const paid = await send("transfer", { from: "rae", to: "to", amount: 5, memo: "secret" })
  const memos = async () => { const r = await ask(teller, "GET", "/events/statement?id=rae"); return JSON.stringify(r.body) }
  await until(async () => (await memos()).includes("secret"))
  assert.equal((await ask(teller, "POST", "/rewrites/account/forget-memos?id=rae", { key: "forget", body: "to" })).status, 200)
  await until(async () => (await memos()).includes('"to to: "'))
  assert.ok(!JSON.stringify(await get("/events/account?id=rae")).includes("secret"))
  assert.equal(paid.status, 200)
  assert.deepEqual(await until(async () => { const r = await get("/queries/summary?id=rae"); return r[0]?.movements === 2 && r }), [{ total_in: 50, total_out: 5, movements: 2 }])
})

test("a long history is rolled up into the archive", async () => {
  await account("old", 1000)
  for (let i = 0; i < 20; i++) await Promise.all(Array.from({ length: 11 }, () => send("account", { Withdraw: { id: "old", amount: 1 } })))
  const events = await until(async () => { const { items } = await get("/events/account?id=old&limit=1000"); return items.length < 50 && items })
  assert.ok(events[0].event.BroughtForward)
  const bucket = await mf.getR2Bucket("ARCHIVE")
  const { objects } = await bucket.list({ prefix: "account/old@" })
  const lines = (await Promise.all(objects.map(async (x) => (await (await bucket.get(x.key)).text()).trim().split("\n")))).flat()
  assert.equal(lines.length, 200)
  assert.equal(await balance("old"), 780)
  await until(async () => (await get("/state/statement?id=old")).state?.balance === 780)
})

test("the typed client sends, waits, follows, and is told no", async () => {
  await account("cat", 100)
  await account("cy", 1)
  let lost = 0
  const auth = await token("cat", [])
  const bank = connect("http://bank.test", {
    token: () => auth,
    // Every other answer is lost on the way.
    fetch: async (url, init) => { const res = await mf.dispatchFetch(url, init); if (init.method === "POST" && lost++ % 2 === 0) { await res.text(); throw new Error("lost") } return res },
    WebSocket: class {
      constructor(url, protocols) {
        this.on = {}
        mf.dispatchFetch(url.replace("ws", "http"), { headers: { upgrade: "websocket", "sec-websocket-protocol": protocols.join(", ") } }).then((res) => {
          if (!res.webSocket) return this.on.close({ code: 1006 })
          this.socket = res.webSocket
          for (const x of ["message", "close"]) this.socket.addEventListener(x, (e) => this.on[x](e))
          this.socket.accept()
          this.on.open()
        })
      }
      addEventListener(name, f) { this.on[name] = f }
      close(code) { this.socket?.close(code) }
    },
  })
  const seen = [], ends = []
  const stop = bank.watch("statement", "cat", (x) => seen.push(x.state.balance))
  bank.watch("statement", "cy", () => ends.push("no"), { onEnd: (e) => ends.push(e.error) })
  const paid = await bank.send("transfer", { from: "cat", to: "cy", amount: 40 })
  assert.equal(paid.ok, true)
  assert.equal((await bank.state("statement", "cat", { atLeast: paid.all[0] })).state.balance, 60)
  assert.deepEqual(await bank.send("transfer", { from: "cat", to: "cy", amount: 61 }), { ok: false, rejected: { Insufficient: { balance: 60 } } })
  await assert.rejects(bank.send("transfer", { from: "cy", to: "cat", amount: 1 }), { status: 403, error: "not_allowed" })
  await until(() => seen.at(-1) === 60 && ends.length)
  assert.deepEqual(ends, ["not_allowed"])
  stop()
})

test("a new projection or view is given its history without being asked", async () => {
  await until(async () => (await get("/status")).backfilling.length === 0)
  const db = await mf.getD1Database("DB")
  // As if this version had just been deployed, with a projection that is new.
  await db.batch(["DELETE FROM hemo_consumers"].map((x) => db.prepare(x)))
  await mf.dispose()
  await start()
  await get("/health")
  await until(async () => (await get("/status")).backfilling.length === 0)
})

test("a saga survives a restart, calls another system until it answers, and does each step once", async () => {
  await account("tina", 100)
  await account("tom", 100)
  const url = `http://127.0.0.1:${tell.address().port}/`
  await send("trip", { Start: { id: "bali", input: JSON.stringify({ a: "tina", b: "tom", each: 40, confirm_within_ms: 60_000, tell: url }) } })
  await until(async () => (await balance("tom")) === 60)
  await mf.dispose()
  await start()
  assert.equal((await send("trip", { Log: { id: "bali", entry: { name: "signal:confirm", value: '"mom"' } } })).status, 200)
  const { state } = await until(async () => { const s = await get("/state/trip?id=bali"); return s.state.phase === "Done" && s })
  assert.equal(state.result, '"confirmed by mom"')
  assert.equal(told.length, 2)
  assert.ok(told[0].key && told[0].key === told[1].key && told[1].auth === "Bearer key")
  assert.deepEqual([await balance("tina"), await balance("tom")], [60, 60])
})

test("a saga whose alarm rings undoes what it did", async () => {
  await account("una", 50)
  await account("uwe", 50)
  await send("trip", { Start: { id: "oslo", input: JSON.stringify({ a: "una", b: "uwe", each: 20, confirm_within_ms: 300, tell: "" }) } })
  await until(async () => (await get("/state/trip?id=oslo")).state.phase === "Failed")
  assert.deepEqual([await balance("una"), await balance("uwe")], [50, 50])
})

test("a command can be sent later, or taken back", async () => {
  await account("later", 1)
  const at = Date.now() + 400
  for (const [key, amount] of [["yes", 10], ["no", 1000]]) assert.equal((await ask(teller, "POST", `/commands/account?at=${at}`, { key, body: { Deposit: { id: "later", amount } } })).body, true)
  assert.equal((await ask(teller, "DELETE", "/commands/account?id=later", { key: "no" })).body, true)
  assert.equal(await balance("later"), 1)
  await until(async () => (await balance("later")) === 11)
})

test("a WebSocket gets history, then news, to whoever may see it", async () => {
  await account("ann", 10)
  await until(async () => (await get("/state/statement?id=ann")).version === 2)
  const open = (auth, id) => mf.dispatchFetch(`http://bank.test/events/statement/watch?id=${id}&after=1`, { headers: { upgrade: "websocket", "sec-websocket-protocol": `hemo, ${auth}` } })
  const no = await open(ann, "from")
  let code
  no.webSocket?.addEventListener("close", (e) => { code = e.code })
  no.webSocket?.accept()
  await until(() => code === 4003)
  const res = await open(ann, "ann")
  assert.equal(res.status, 101)
  const got = []
  res.webSocket.addEventListener("message", (m) => got.push(JSON.parse(m.data)))
  res.webSocket.accept()
  await until(() => got.length === 1)
  await send("account", { Withdraw: { id: "ann", amount: 4 } }, "w", ann)
  await until(() => got.length === 2)
  assert.deepEqual(got.map((x) => [x.meta.seq, x.event]), [[2, { In: { amount: 10, what: "deposit" } }], [3, { Out: { amount: 4, what: "withdrawal" } }]])
  assert.equal(got[1].meta.actor, "ann")
  res.webSocket.close(1000)
})

test("an erased instance is gone everywhere, and can start anew", async () => {
  await account("gone", 5)
  await until(async () => (await get("/queries/summary?id=gone")).length)
  assert.equal((await ask(teller, "DELETE", "/instances/account?id=gone")).status, 202)
  await until(async () => (await get("/state/account?id=gone")).version === 0)
  assert.deepEqual(await get("/queries/summary?id=gone"), [])
  const db = await mf.getD1Database("DB")
  assert.equal(await db.prepare("SELECT COUNT(*) AS n FROM hemo_instances WHERE stream = 'account/gone'").first("n"), 0)
  assert.equal((await get("/state/statement?id=gone")).version, 0)
  assert.equal(await db.prepare("SELECT COUNT(*) AS n FROM hemo_progress WHERE stream = 'account/gone'").first("n"), 0)
  await account("gone", 6)
  assert.deepEqual(await until(async () => { const r = await get("/queries/summary?id=gone"); return r.length && r }), [{ total_in: 6, total_out: 0, movements: 1 }])
})

test("a token that is not right opens nothing", async () => {
  const [head, claims, tag] = ann.split(".")
  const forged = Buffer.from(JSON.stringify({ sub: "t", roles: ["teller"], exp: 9999999999 })).toString("base64url")
  for (const bad of ["x", `${head}.${forged}.${tag}`, `${Buffer.from('{"alg":"none"}').toString("base64url")}.${claims}.`, await token("ann", [], -1)]) {
    assert.equal((await ask(bad, "GET", "/state/account?id=ann")).status, 401)
  }
  assert.equal((await ask(undefined, "GET", "/state/account?id=ann")).status, 401)
  assert.equal((await ask(ann, "GET", "/state/account?id=from")).status, 403)
  assert.equal((await ask(ann, "GET", "/health")).status, 200)
})

test("a command that breaks the model records nothing, and hurts nobody else", async () => {
  // More than a row can hold: the storage throws in the middle of the transaction.
  const big = await send("order", { Place: { id: "big", account: "x".repeat(9_000_000), amount: 1 } }, "big")
  assert.equal(big.status, 500)
  assert.equal((await get("/state/order?id=big")).version, 0)
  assert.equal((await send("order", { Place: { id: "big", account: "nobody", amount: 1 } }, "big")).status, 200)
  await until(async () => (await get("/state/order?id=big")).state.status === "Cancelled")
})

test("everyone is up to date in the end", async () => {
  await until(async () => (await get("/status/account?id=from")).consumers.every((c) => c.behind === 0 && c.attempts === 0))
})
