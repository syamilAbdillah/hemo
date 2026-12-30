// The whole thing in workerd, the runtime of Cloudflare Workers, with real Durable Objects, D1 and queues.
import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, test } from "node:test"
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
  assert.equal((await send("account", { Open: { id } })).status, 200)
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
  const open = { Open: { id: "once" } }
  const first = await send("account", open, "same")
  assert.deepEqual(first, { status: 200, body: { stream: "account/once", version: 1 } })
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

test("a transfer arrives, or comes back", async () => {
  await account("from", 100)
  await account("to", 1)
  await send("account", { Transfer: { id: "from", to: "to", amount: 30 } })
  await send("account", { Transfer: { id: "from", to: "nobody", amount: 20 } })
  await until(async () => (await balance("from")) === 70 && (await balance("to")) === 31)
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
  const open = (auth, id) => mf.dispatchFetch(`http://bank.test/events/account/watch?id=${id}&after=1`, { headers: { upgrade: "websocket", "sec-websocket-protocol": `hemo, ${auth}` } })
  assert.equal((await open(ann, "from")).status, 403)
  const res = await open(ann, "ann")
  assert.equal(res.status, 101)
  const got = []
  res.webSocket.addEventListener("message", (m) => got.push(JSON.parse(m.data)))
  res.webSocket.accept()
  await until(() => got.length === 1)
  await send("account", { Withdraw: { id: "ann", amount: 4 } }, "w", ann)
  await until(() => got.length === 2)
  assert.deepEqual(got.map((x) => [x.meta.seq, x.event]), [[2, { Deposited: { amount: 10 } }], [3, { Withdrew: { amount: 4 } }]])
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
