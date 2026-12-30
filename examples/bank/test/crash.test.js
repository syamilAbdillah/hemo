// Kills the runtime again and again while money moves, and checks that none is lost or made.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { sign } from "hemo/token"
import { run, SECRET } from "./run.js"

const IDS = ["a", "b", "c", "d", "e"]
const KILLS = 8
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

test("no money is lost or made while the runtime dies", { timeout: 90_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "bank-crash-"))
  const teller = await sign(SECRET, { id: "t", roles: ["teller"] }, 600)
  let mf = await run(dir)
  let stop = false
  let sent = 0
  /** Like a good client: the same key until there is an answer. */
  const ask = async (method, path, key, body) => {
    while (true) {
      try {
        const res = await mf.dispatchFetch(`http://bank.test${path}`, { method, headers: { authorization: `Bearer ${teller}`, "idempotency-key": key }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(3000) })
        const answer = await res.json()
        if (res.status < 500) return answer
      } catch { /* It is dead, or was while it answered. */ }
      await sleep(20)
    }
  }
  const send = (kind, key, body) => ask("POST", `/commands/${kind}`, key, body)
  const get = (path) => ask("GET", path, "-")
  try {
    for (const id of IDS) { await send("account", "open", { Open: { id, owner: id } }); await send("account", "fund", { Deposit: { id, amount: 1000 } }) }
    const client = async (c) => {
      for (let i = 0; !stop; i++) {
        const id = IDS[(c + i) % 5], to = i % 7 === 0 ? "nobody" : IDS[(c + i * 3 + 1) % 5]
        if (i % 5 === 0) await send("trip", "s", { Start: { id: `${c}-${i}`, input: JSON.stringify({ a: id, b: to, each: 1, confirm_within_ms: 500, tell: "" }) } })
        else if (to !== id) await send("transfer", `${c}-${i}`, { from: id, to, amount: 1 + (i % 9) })
        sent++
      }
    }
    const clients = Array.from({ length: 6 }, (_, c) => client(c))
    for (let k = 0; k < KILLS; k++) {
      await sleep(600 + k * 70)
      for (const pid of execFileSync("pgrep", ["-P", String(process.pid), "workerd"]).toString().trim().split("\n")) process.kill(Number(pid), "SIGKILL")
      await mf.dispose().catch(() => {})
      mf = await run(dir)
    }
    stop = true
    await Promise.all(clients)

    // Nobody pokes anything: the alarms must find what was lost.
    const db = await mf.getD1Database("DB")
    const end = Date.now() + 45_000
    let sum, rows
    while (true) {
      sum = 0
      let seen = 0, owned = 0, lines = 0
      for (const id of IDS) {
        sum += (await get(`/state/account?id=${id}`)).state.balance
        const { state } = await get(`/state/statement?id=${id}`)
        seen += state.balance
        lines += state.movements
        owned += (await get(`/state/wealth?id=${id}`)).state.sum
      }
      rows = await db.prepare("SELECT SUM(total_in) - SUM(total_out) AS sum, SUM(movements) AS n FROM summaries").first()
      rows = { ...rows, seen, owned, lines }
      if ([sum, rows.sum, seen, owned].every((x) => x === 5000) && rows.n === lines) break
      assert.ok(Date.now() < end, `after ${sent} commands accounts hold ${sum}; it looks like ${JSON.stringify(rows)}`)
      await sleep(250)
    }
    // And it stays that way.
    await sleep(1500)
    let again = 0
    for (const id of IDS) again += (await get(`/state/account?id=${id}`)).state.balance
    assert.equal(again, 5000)
    console.log(`${sent} commands, ${rows.n} movements, ${KILLS} kills`)
  } finally {
    stop = true
    await mf.dispose().catch(() => {})
    await rm(dir, { recursive: true, force: true })
  }
})
