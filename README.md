# Hemo

Event-sourced aggregates, policies, projections and sagas for Blood, on Cloudflare. Inspired by
[Alchemy Domain](https://alchemy.run/domain/).

You write the domain as pure functions in Blood. It runs as WebAssembly inside Durable Objects: no servers, no
database to look after, no workers to supervise.

| In the model | On Cloudflare |
|---|---|
| An instance of an aggregate, or a run of a saga | A Durable Object of its own, with its events in its SQLite storage |
| A scheduled command, `After`, `sleep`, a retry | The object's alarm |
| A policy | Runs in the source's object, and calls the target's |
| A projection | Tables in D1 |
| `queue`, for anything outside the model | A Cloudflare Queue |
| The HTTP API | A Worker. Watching is a WebSocket that hibernates |

What is here:

- `hemo/`: the framework, all of it pure. Start with `core.blood`, the traits a domain implements.
- `hemo_worker/`: runs a model in a Worker. `host.blood` is the WebAssembly side, `hemo.js` the JavaScript side,
  which decides nothing.
- `examples/bank/`: accounts with transfers, orders, and a trip that is booked by a saga with undo.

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
post /commands/account c1 '{"Open":{"id":"ann"}}'
post /commands/account c2 '{"Deposit":{"id":"ann","amount":100}}'
curl -s "localhost:8787/queries/summary?id=ann&at_least=account/ann:2" -H "authorization: Bearer $TOKEN"
```

To deploy it: `npx wrangler d1 create bank`, put the id in `wrangler.jsonc`, then `npx wrangler queues create bank-audit`,
`npx wrangler secret put HEMO_SECRET` and `npm run deploy`. The tables make themselves.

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

`examples/bank/wrangler.jsonc` has the bindings: `HEMO`, `DB` and your queues. Keep `package.json` and `node_modules`
outside the folders of your Blood packages, since Blood refuses the links in them.

## The parts

| To | Use | In |
|---|---|---|
| Decide commands | `Aggregate`, with `invariant` and `transition` | `core.blood` |
| Say which instance a command is for | `@derive(hemo.Keyed)`, its field `id` | `keyed.blood` |
| React, now or later | `Policy` | `core.blood` |
| Build read models | `Projection` | `core.blood` |
| Hand events to the outside | `Wire.queue` | `model.blood` |
| Run long procedures with undo, signals, sleep and HTTP calls | `Saga` | `saga.blood` |
| Record without deciding | `Log` | `log.blood` |
| Put it together, once | `Model` | `model.blood` |
| Say who may do what, and answer queries | `Site` | `site.blood` |
| Test | `story`, `explore`, `local`, `Relation` with `simulate` | `testing.blood` |

The HTTP API is listed at the top of `site.blood`. Tokens are JSON Web Tokens (HS256), signed with `HEMO_SECRET`.
For any other kind, such as those of Cloudflare Access, pass `hemo(bank, { authenticate })`.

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

## Guarantees

| | |
|---|---|
| Commands to one instance | One at a time, each against the latest state |
| A repeated command id | Decided once; the same answer again for 30 days |
| Events, state, receipt, timers | One transaction |
| Policies, scheduled commands, saga steps that send, and their undos | Each command decided exactly once |
| Projections | Each event exactly once |
| Queues, and `Flow.fetch` | At least once: skip by `stream` and `seq`, or honour the `Idempotency-Key` |
| Order | By `seq` within an instance; none between instances. An event that fails holds back the rest for that consumer only |

"Exactly once" for commands rests on receipts, so something would have to be stuck for 30 days and then succeed twice.
There is no transaction over several instances: use a policy, or a saga with undo.

What fails is tried again after 1 second, then 2, up to every hour, until it works. Nothing is given up on, so after you
deploy a fix it goes on by itself, and `POST /poke/{kind}?id=` makes it go on now.

## Changing things

| Change | How |
|---|---|
| State or `evolve` | Raise `state_version`; states are folded again when next used |
| Event | Add a variant, an `Option` field or a field with a default. Nothing else |
| A new projection | Deploy, then `POST /poke` until `after` is `null`, so that instances that sleep hear of it |
| What a projection computes | A new name with new tables, as above. Move readers, then delete the old one |
| Build a projection anew in place | Empty its tables, delete its rows from `hemo_progress`, then `POST /poke` as above |
| A policy's steps | Give the policy a new name if events may be waiting |
| A saga's function | Only when none is running, or under a new name |

A new policy or queue starts with the first event after an instance meets it, a new projection with the first ever.

`DELETE /instances/{kind}?id=` erases an instance: policies and queues finish first, then its rows and its storage go.
What other instances, queues and logs know of it stays, and Cloudflare can restore both kinds of storage for up to 30 days.

## Watching over it

Every failure is one JSON line in Workers Logs, with a key `hemo`. `GET /status/{kind}?id=` says how far each
consumer of an instance is, and what the last error was.

## Limits

- Blood is pre-alpha.
- One instance does one thing at a time and holds at most 10 GB. State and pending timers are written with every
  command, so keep them small. An event or a state can be a few MB at most, and an event for a queue 128 KB.
- A trap in the code of a policy or projection, such as an overflow, undoes the command that led to it, with status
  500. A policy that only returns something its target rejects does not.
- Numbers go through JavaScript: in the arguments and rows of SQL they are exact up to 2^53.
- There is no list of instances but the table `hemo_instances` in D1. For any other question over instances, make a projection.

## Testing

`blood test` runs the domain and the framework natively, in memory. `npm test` in `examples/bank` runs the real
Worker in workerd with Durable Objects, D1 and queues. It also kills the runtime again and again under load, and
checks that every amount still adds up, in the projection too.

## License

[MIT](LICENSE).
