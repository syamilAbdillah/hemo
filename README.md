# Hemo

Event-sourced aggregates, decisions, policies, views, projections and sagas for Blood, on Cloudflare. Inspired by
[Alchemy Domain](https://alchemy.run/domain/).

You write the domain as pure functions in Blood. It runs as WebAssembly inside Durable Objects: no servers, no
database to look after, no workers to supervise.

| In the model | On Cloudflare |
|---|---|
| An instance of an aggregate, or a run of a saga | A Durable Object of its own, with its events in its SQLite storage |
| A scheduled command, `After`, `sleep`, a retry | The object's alarm |
| A view | An object for each id, which can be watched and says who may see it |
| A decision over several instances | An object for each command, which locks them, decides and tells them |
| A policy | Runs in the source's object, and calls the target's |
| A projection | Tables in D1 |
| Events that were rolled up | Files in R2 |
| `queue`, for anything outside the model | A Cloudflare Queue |
| The HTTP API | A Worker. Watching is a WebSocket that hibernates |

What is here:

- `hemo/`: the framework, all of it pure. Start with `core.blood`, the traits a domain implements.
- `hemo_worker/`: runs a model in a Worker. `host.blood` is the WebAssembly side, `hemo.js` the JavaScript side,
  which decides nothing. `client.js` is a client for browsers and Node.
- `examples/bank/`: accounts with statements and transfers, orders, and a trip that is booked by a saga with undo.

> **Status: experimental.** Blood is pre-alpha. Read [Limits](#limits) before you trust it with anything.

## Try the example

You need Blood 0.0.26, Clang with `wasm-ld`, and Node.

```sh
cd examples/bank
npm install
echo 'HEMO_SECRET="at least 32 characters, only for this machine"' > .dev.vars
npm run dev
```

```sh
TOKEN=$(node --env-file=.dev.vars -e 'import("hemo/token").then(async (t) => console.log(await t.sign(process.env.HEMO_SECRET, { id: "me", roles: ["teller"] }, 3600)))')
post() { curl -s localhost:8787$1 -H "authorization: Bearer $TOKEN" -H "idempotency-key: $2" -d "$3"; echo; }
post /commands/account c1 '{"Open":{"id":"ann","owner":"ann"}}'
post /commands/account c2 '{"Deposit":{"id":"ann","amount":100}}'
post /commands/account c3 '{"Open":{"id":"bob","owner":"bob"}}'
post /commands/transfer c4 '{"from":"ann","to":"bob","amount":30}'
curl -s "localhost:8787/state/statement?id=ann" -H "authorization: Bearer $TOKEN"
curl -s "localhost:8787/queries/summary?id=ann" -H "authorization: Bearer $TOKEN"
```

To deploy it: `npx wrangler d1 create bank`, put the id in `wrangler.jsonc`, then `npx wrangler queues create bank-audit`,
`npx wrangler r2 bucket create bank-archive`, `npx wrangler secret put HEMO_SECRET` and `npm run deploy`. The tables make themselves.

## Your own

Keep the domain in a package that depends on `hemo` only, so that it is tested natively and fast. A second
package is the WebAssembly, and has one line:

```blood
@export("hemo_call") pub fn call(size: u32) { provide { hemo_worker.Host, hemo_worker.Durable } { hemo_worker.serve(Bank {}, size) } }
```

```blood
Package {
    name: "bank_wasm"
    caps: []
    ffi: Ffi { symbols: ["hemo_call"] }
    deps: [
        Dep { name: "bank", caps: [] }
        Dep { name: "hemo", source: .Git { url: "https://github.com/syamilAbdillah/hemo", branch: "main", path: "hemo" }, caps: [] }
        Dep { name: "hemo_worker", source: .Git { url: "https://github.com/syamilAbdillah/hemo", branch: "main", path: "hemo_worker" }, caps: [], allow_ffi: true }
    ]
}
```

The Worker is a few lines too, with `npm install github:syamilAbdillah/hemo`:

```js
import bank from "./bank.wasm"
import { hemo } from "hemo"

const { Instance, worker } = hemo(bank)
export { Instance }
export default worker
```

`examples/bank/wrangler.jsonc` has the bindings: `HEMO`, `DB`, and your queues and buckets. Keep `package.json` and `node_modules`
outside the folders of your Blood packages, since Blood refuses the links in them.

## The parts

| To | Use | In |
|---|---|---|
| Decide commands | `Aggregate`, with `invariant` and `transition` | `core.blood` |
| Say which instance a command is for | `@derive(hemo.Keyed)`, its field `id` | `keyed.blood` |
| Decide over several instances at once | `Decision` | `together.blood` |
| React, now or later, or call another system | `Policy` | `core.blood` |
| Show someone what is theirs, live | `View` with a `Feed` | `view.blood` |
| Answer questions over many instances | `Projection` | `core.blood` |
| Correct or forget what was recorded | `Rewrite`, `Sealed` | `core.blood` |
| Keep long histories short | `roll_up`, `roll_up_after`, `archive` of `Aggregate` | `core.blood` |
| Hand events to the outside | `Wire.queue` | `model.blood` |
| Run long procedures with undo, signals, sleep and HTTP calls | `Saga` | `saga.blood` |
| Record without deciding | `Log` | `log.blood` |
| Put it together, once | `Model` | `model.blood` |
| Say who may do what, and answer queries | `Site` | `site.blood` |
| Test | `story`, `explore`, `local`, `Relation` with `simulate` | `testing.blood` |

The HTTP API is listed at the top of `site.blood`. Tokens are JSON Web Tokens (HS256), signed with `HEMO_SECRET`.
For any other kind, such as those of Cloudflare Access, pass `hemo(bank, { authenticate })`.

## Views

A view is a read model with an object for each id. A feed says which ids an event concerns, and what to tell them;
the view folds that into a state, and says who may read it:

```blood
impl hemo.Feed<State, Event, Line> for ToStatement {
    fn name(_f: Self) -> str { "to_statement" }
    fn route(_f: Self, e: Event, _s: State, m: hemo.Meta) -> Vec<(str, Line)> { match e { .Deposited(n) => [(m.id(), Line.In { amount: n })], _ => [] } }
}
impl hemo.View<Page, Line> for Statement {
    fn kind(_v: Self) -> str { "statement" }
    fn initial(_v: Self) -> Page { Page { owner: "", balance: 0 } }
    fn evolve(_v: Self, s: Page, e: Line, _m: hemo.Meta) -> Page { .. }
    fn may_read(_v: Self, who: hemo.Who, _id: str, s: Page) -> bool { who.id != "" && who.id == s.owner }
}
```

The source lists the feed with `w.feed(ToStatement {}, hemo.view(Statement {}))`, the model the view with
`p.view(Statement {})`. `may_read` is asked for every read and, while someone watches, for every change. Without one,
nobody may read. One view can take feeds from several aggregates, and can feed other views.

## Decisions

A policy reacts afterwards. When several instances must agree at the same moment, use a decision:

```blood
impl hemo.Decision<Transfer, Rejection> for Transfers {
    fn kind(_d: Self) -> str { "transfer" }
    fn reads(_d: Self, c: Transfer, mut r: hemo.Reads) { r.add(ACCOUNT, c.from); r.add(ACCOUNT, c.to) }
    fn decide(_d: Self, mut t: hemo.Together, c: Transfer, _ctx: hemo.Ctx) -> Result<(), Rejection> {
        t.send(ACCOUNT, Command.Send { .. })?
        t.send(ACCOUNT, Command.Receive { .. })
    }
}
```

Either all of them record what it comes to, or none does. While it runs, other commands to these instances wait, for
at most 10 seconds, and then get 503 `busy`: send them again with the same key. Reads do not wait, so for a moment one
instance can show the outcome and another not yet. An instance that every decision reads becomes a bottleneck.

## Projections

A projection says which SQL an event comes down to:

```blood
fn project(_p: Self, e: Event, m: hemo.Meta) -> Vec<hemo.Stmt> {
    match e { .Deposited(n) => [hemo.sql("UPDATE totals SET money = money + ? WHERE id = ?", [.Int(n), hemo.text(m.id())])], _ => [] }
}
```

The statements run in one D1 transaction with a note of how far the instance is, so every event counts exactly once
and adding is enough. Events come in order within an instance and in any order between instances: keep a row for each
instance, and add rows up in the query.

To read your own write, add `&at_least=STREAM:VERSION` from the answer to the command, and ask again on 409 `not_yet`.

## Forgetting

Give personal data the type `hemo.Sealed`. A client sends and gets `{"subject": "ann", "plain": "1 Main St"}`; what is
stored, in every event, view, table, queue and archive, is encrypted with a key for that subject.
`DELETE /keys?subject=ann` forgets the key, and with it all of that at once: `plain` is `null` from then on. The model
cannot look inside, only at whether two values of one subject are the same. If the subject sends something new it gets
a new key.

For what was not sealed, or never should have been recorded, write a `Rewrite`, list it with `w.rewrite(..)`, and send
`POST /rewrites/{kind}/{name}?id=`. It changes or empties events in place, after checking that the invariant still
holds, and puts views and projections right. What policies, queues and sagas did stays done, and events that were
rolled up are out of its reach.

## Long histories

With `roll_up_after(_) -> 200`, one event stands for all before it once there are 200 more. `roll_up` makes that event
from the state. It is folded back first, and if the state is not the same, nothing goes. The old events move to the R2
bucket named by `archive`, as JSON Lines; **if `archive` is empty they are deleted**. Consumers see every event before it
goes. A projection or view that is added later starts from the roll-up, so it has to know what to do with one.

## The client

The types in Blood are the only place where the domain is described. `hemo-types` reads them from the compiled model:

```sh
npx hemo-types bank.wasm > contract.d.ts
```

```ts
import { connect } from "hemo/client"
import type { Contract } from "./contract"

const bank = connect<Contract>("https://bank.example", { token: () => session.token })
const paid = await bank.send("transfer", { from: "ann", to: "bob", amount: 5 })
if (paid.ok) console.log((await bank.state("statement", "ann", { atLeast: paid })).state.balance)
else console.log(paid.rejected)
const stop = bank.watch("statement", "ann", (now) => render(now.state))
```

It sends a command again, with the same key, until there is an answer, waits for `atLeast`, and connects a WebSocket
again where it was. Nothing is checked while it runs: the server does that. The rows of `query` have no types.

## Guarantees

| | |
|---|---|
| Commands to one instance | One at a time, each against the latest state |
| A repeated command id | Decided once; the same answer again for 30 days |
| Events, state, receipt, timers | One transaction |
| A decision | All instances or none, once, also when something stops in the middle |
| Views | Each entry exactly once, those from one instance in order |
| Policies, scheduled commands, saga steps that send, and their undos | Each command decided exactly once |
| Projections | Each event exactly once |
| Queues, `Step.Fetch` and `Flow.fetch` | At least once: skip by `stream` and `seq`, or honour the `Idempotency-Key` |
| Order | By `seq` within an instance; none between instances. An event that fails holds back the rest for that consumer only |

"Exactly once" for commands rests on receipts, so something would have to be stuck for 30 days and then succeed twice.
`at_least` on a view of a view covers the first step only.

What fails is tried again after 1 second, then 2, up to every hour, until it works. Nothing is given up on, so after you
deploy a fix it goes on by itself, and `POST /poke/{kind}?id=` makes it go on now.

## Changing things

| Change | How |
|---|---|
| State or `evolve`, of an aggregate or a view | Raise `state_version`; states are folded again when next used |
| Event | Add a variant, an `Option` field or a field with a default. Nothing else |
| A new projection or feed | Deploy. The first request has every instance give it its history; `GET /status` says when that is done |
| What a projection or feed computes | A new name, with new tables or a new view. Move readers, then delete the old one |
| Build a projection anew in place | Empty its tables, delete its rows from `hemo_progress`, then `POST /poke`, again with the `after` it says until that is `null` |
| A policy's steps | Give the policy a new name if events may be waiting |
| A saga's function | Only when none is running, or under a new name |

A new policy or queue starts with the first event after an instance meets it, a new projection or feed with the first there is.

`DELETE /instances/{kind}?id=` erases an instance: policies and queues finish first, then its rows, its entries in views and its storage go.
What other instances, queues, archives and logs know of it stays. Cloudflare can restore Durable Objects and D1 for up to
30 days, and that goes for the keys of `Sealed` values too.

## Watching over it

Every failure is one JSON line in Workers Logs, with a key `hemo`. `GET /status/{kind}?id=` says how far each
consumer of an instance is, and what the last error was.

For metrics and traces of your own, `hemo(bank, { observe: (what, env) => .. })` hears of every call and every job, with
the instance, the outcome and the time it took.

## Limits

- Blood is pre-alpha.
- One instance does one thing at a time and holds at most 10 GB. State and pending timers are written with every
  command, so keep them small. An event or a state can be a few MB at most, and an event for a queue 128 KB.
- A trap in the code of a policy or projection, such as an overflow, undoes the command that led to it, with status
  500. A policy that only returns something its target rejects does not.
- A decision cannot be sent with `?at=`. A policy can send one later, with `After`.
- A rewrite reads the whole history of an instance at once, so roll up long ones.
- `invariant` and `transition` are checked while it runs, and by `explore` in tests up to a bound. Nothing proves them.
- Numbers go through JavaScript: in the client, a `u64` beyond 2^53 loses digits. In the arguments and rows of SQL they are exact up to 2^53.
- There is no list of instances but the table `hemo_instances` in D1. For any other question over instances, make a projection.

## Testing

`blood test` runs the domain and the framework natively, in memory. `npm test` in `examples/bank` runs the real
Worker in workerd with Durable Objects, D1, R2 and queues, and the client against it. It also kills the runtime again and again under load, and
checks that every amount still adds up, in the projection too.

## License

[MIT](LICENSE).
