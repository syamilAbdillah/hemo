// Made by hemo-types. Do not edit.
export type Contract = {
  account: {
    sort: "Aggregate"
    state: { owner: string; status: "New" | "Open" | "Closed"; funded: boolean; balance: number }
    command: { Open: { id: string; owner: string } } | { Move: { id: string; address: { subject: string; plain: string | null } } } | { Deposit: { id: string; amount: number } } | { Withdraw: { id: string; amount: number } } | { Send: { id: string; to: string; amount: number; memo: string } } | { Receive: { id: string; from: string; amount: number; memo: string } } | { Refund: { id: string; amount: number } } | { CloseUnfunded: { id: string } }
    event: { Opened: { owner: string } } | { Moved: { address: { subject: string; plain: string | null } } } | { Deposited: { amount: number } } | { Withdrew: { amount: number } } | { Sent: { to: string; amount: number; memo: string } } | { Received: { from: string; amount: number; memo: string } } | { Refunded: { amount: number } } | "ClosedUnfunded" | { BroughtForward: { state: { owner: string; status: "New" | "Open" | "Closed"; funded: boolean; balance: number } } }
    rejection: "AlreadyOpen" | "NotTheOwner" | "NotOpen" | "InvalidAmount" | { Insufficient: { balance: number } } | "Funded"
  }
  statement: {
    sort: "View"
    state: { owner: string; open: boolean; balance: number; movements: number; address: { subject: string; plain: string | null } | null }
    command: never
    event: { Opened: { owner: string } } | { Address: { address: { subject: string; plain: string | null } } } | { In: { amount: number; what: string } } | { Out: { amount: number; what: string } } | "Closed"
    rejection: "None"
  }
  wealth: {
    sort: "View"
    state: { accounts: Array<{ account: string; balance: number }>; sum: number }
    command: never
    event: { account: string; balance: number }
    rejection: "None"
  }
  transfer: {
    sort: "Decision"
    state: "None"
    command: { from: string; to: string; amount: number; memo?: string }
    event: "None"
    rejection: "AlreadyOpen" | "NotTheOwner" | "NotOpen" | "InvalidAmount" | { Insufficient: { balance: number } } | "Funded"
  }
  order: {
    sort: "Aggregate"
    state: { status: "New" | "Placed" | "Paid" | "Cancelled" }
    command: { Place: { id: string; account: string; amount: number } } | { MarkPaid: { id: string } } | { Cancel: { id: string } }
    event: { Placed: { id: string; account: string; amount: number } } | "Paid" | "Cancelled"
    rejection: "AlreadyPlaced" | "NotPlaced"
  }
  trip: {
    sort: "Saga"
    state: { phase: "None" | "Running" | "Undoing" | "Done" | "Failed"; input: string; root: string; log: Array<{ name: string; value: string }>; undos: number; result: string }
    command: { Start: { id: string; input: string } } | { Log: { id: string; entry: { name: string; value: string } } } | { Finish: { id: string; output: string } } | { GiveUp: { id: string; why: string; undos: number } } | { Undone: { id: string; left: number } }
    event: { Started: { input: string } } | { Logged: { entry: { name: string; value: string } } } | { Finished: { output: string } } | { GaveUp: { why: string; undos: number } } | { Undone: { left: number } }
    rejection: "InUse" | "NotRunning"
  }
}
