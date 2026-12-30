// Only compiled: what the types let through, and what they do not.
import { connect } from "hemo/client"
import type { Contract } from "../contract.js"

export async function check() {
  const bank = connect<Contract>("https://bank.example", { token: () => "t" })
  const paid = await bank.send("transfer", { from: "ann", to: "bob", amount: 5 })
  if (!paid.ok) {
    const why = paid.rejected
    if (typeof why === "object") why.Insufficient.balance.toFixed()
    return
  }
  const { state } = await bank.state("statement", "ann", { atLeast: paid })
  state.balance.toFixed()
  state.address?.plain?.trim()
  bank.watchEvents("statement", "ann", ({ event }) => { if (event !== "Closed" && "In" in event) event.In.what.trim() })
  // @ts-expect-error: amounts are numbers
  await bank.send("transfer", { from: "ann", to: "bob", amount: "5" })
  // @ts-expect-error: nobody sends to a view
  await bank.send("statement", { Opened: { owner: "ann" } })
  // @ts-expect-error: there is no such kind
  await bank.state("nope", "ann")
}
