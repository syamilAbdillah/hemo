# Hemo

Event-sourced aggregates, views and policies for Blood, on Postgres. Inspired by
[Alchemy Domain](https://alchemy.run/domain/), without Durable Objects.

Two packages to install:

- `hemo/`: the framework. Start with `core.blood`, the traits a domain implements.
- `hemo_web/`: any model as an HTTP API, and a typed client for it. Optional.

And one to read, `examples/bank/`:

- `account/`: an aggregate, views, policies, a query, a compaction and a cross-account decision.
- `shop/`: an order that is paid from an account, a decision over both, and a saga with undo.
- `main.blood`, `site.blood`: all of it as a program. Run `./domain` for its commands.

> **Status: experimental.** Blood is pre-alpha and its cryptography is unaudited. Read [Limits](#limits)
> before you trust it with anything.

## Install

Paste this into your `package.blood`, then run `blood pkg lock`. Blood gives a package from outside
only the access you list, which is why the grants are there. `pg` is for the connection settings.

```blood
    deps: [
        Dep { name: "hemo", source: .Git { url: "https://github.com/syamilAbdillah/hemo", tag: "v0.1.0", path: "hemo" }, caps: [.Clock, .Fs, .Net, .Random] }
        Dep { name: "pg", source: .Blood, caps: [.Clock, .Fs, .Net, .Random] }
    ]
    grants: [
        Grant { via: ["pg", "tls"], caps: [.Fs] }
        Grant { via: ["pg", "tls.io"], caps: [.Fs, .Net] }
    ]
```

For HTTP, add these too:

```blood
        Dep { name: "hemo_web", source: .Git { url: "https://github.com/syamilAbdillah/hemo", tag: "v0.1.0", path: "hemo_web" }, caps: [.Clock, .Fs, .Net, .Process, .Random, .Scheduler] }

        Grant { via: ["hemo_web", "http"], caps: [.Clock, .Fs, .Net, .Process, .Random, .Scheduler] }
        Grant { via: ["hemo_web", "http", "schedule"], caps: [.Clock] }
```

In a workspace, the grants go in `workspace.blood`.

## Try the example

```sh
blood build domain.main -o examples/bank/domain && cd examples/bank
export DATABASE_URL="postgres://user@127.0.0.1:5432/mydb?sslmode=disable"
./domain migrate && ./domain install
./domain worker &
./domain open ann c1
./domain deposit ann c2 100
./domain show ann
```

## The parts

| To | Use | In |
|---|---|---|
| Decide commands | `Aggregate`, with `invariant` and `transition` | `core.blood` |
| Say which instance a command is for | `@derive(hemo.Keyed)`, its field `id` | `keyed.blood` |
| Send, get an answer back, import old history | `send`, `call` (`Replies`), `import_history` | `runtime.blood` |
| Decide over several instances | `Decision` for one type, `transact` for any | `core.blood`, `runtime.blood` |
| Read | `state`, `read`, `list`, `watch`, `events`, `Query` | `read.blood` |
| Read your own write | `read_after`, `wait_for` | `read.blood` |
| Build read models, with events of their own | `View`, `Emitter` | `core.blood` |
| React, now or later | `Policy` | `core.blood` |
| Run long procedures with undo, signals and sleep | `saga`, `run_saga` | `saga.blood` |
| Act outside the database | `consume`, `consume_batch` on a `tap` | `work.blood` |
| Record without deciding | `Log` | `log.blood` |
| Correct, erase or shorten history | `rewrite`, `erase`, `compact` | `history.blood` |
| Make personal data unreadable | `seal`, `open_sealed`, `shred` | `vault.blood` |
| Put it together, once | `Model` | `model.blood` |
| Measure and trace | `EventStore.Observed`, `metrics` | `observe.blood` |
| Test | `story`, `explore`, `Relation` with `simulate` | `testing.blood` |

Calls to other systems are Blood services: declare one, and provide the real layer or a fake.

## Guarantees

| | |
|---|---|
| Commands to one instance | One at a time, each against the latest state |
| A repeated command id | Decided once; the same answer again until its receipt is pruned |
| Events, states, receipt, deliveries | One transaction |
| Views | Each event counted exactly once |
| Policies and scheduled commands | Each command decided exactly once |
| Saga steps that send commands, and their undos | Each decided exactly once |
| `consume` and `Flow.step`, for outside effects | At least once: pass the stream and number, or `f.key(..)`, on as the idempotency key |
| Order | By `seq` within a stream and key; none between streams |

They hold as long as Postgres keeps what it confirmed. For the loss of a disk, use synchronous
replication. A sender must repeat a command with the same id until it gets an answer.

## Deploying

1. `domain migrate`
2. Roll out the new version everywhere, workers too.
3. `domain install`

Order matters in step 3: from then on, a process that does not know a new consumer cannot send
commands, since its events would be lost. Run all three before the first command ever, as policies
only see events committed after they are installed.

| Change | How |
|---|---|
| State or `evolve` | Raise `state_version`; states are folded again when next used |
| Event | Add a variant, an `Option` field or a field with a default. Nothing else |
| What a view computes | Add it under a new name, install, move readers, `uninstall` the old one, then delete its code |
| A policy's steps | Give the policy a new name if events may be waiting |
| A saga's function | Only when none is running, or under a new name: finished steps are remembered by name and order |
| Remove a consumer | `uninstall` it first, then delete the code |

## Running

- Run several workers under a supervisor that restarts them.
- Alert when `domain status` exits with 1 (something is parked) or `oldest_s` keeps growing.
- After fixing the cause, `revive` a key or `revive-timer` a command.
- `serve` listens on this machine only and speaks plain HTTP: put a proxy with TLS in front.
- `serve` stops when the database is gone, so a supervisor must restart it too.
- Schedule `domain prune DAYS`. Keep more days than any client may take to repeat a command.
- Connect directly or through a session pooler; `LISTEN` does not work with transaction pooling.

## Limits

- Blood is pre-alpha, and its TLS and password authentication are unaudited. Keep the database on the
  same host or a private network, and let something else encrypt the connection.
- The Postgres client has no read timeout. If the network drops silently, a worker can hang until it
  is restarted; its work moves to others when the lease ends.
- One connection per process, so one command or request at a time. Run more processes, or add a pool.
- The encryption in `vault.blood` uses Blood's own unaudited cryptography.
- Sessions are signed, not stored: one cannot be taken back before it ends.
- Watching is server-sent events that look at the database every 200 ms, not WebSocket. A browser's
  `EventSource` cannot send the token, so read the stream with `fetch`.
- `rewrite` and `erase` do not reach database backups, logs, commands that wait for their time, or
  what was already sent elsewhere. While a shared view is rebuilt, its keys read as missing.
- `simulate` tests a `Relation`; nothing checks it in production.
- A view with one key for everything is updated by one worker at a time, and stops if one event fails.

## Testing

`blood test` runs everything in memory. Set `TEST_DATABASE_URL` to a throwaway database to run the store
contract on Postgres too. `examples/bank/crash.sh` needs `blood build domain.main -o examples/bank/domain`
and Postgres' own tools: it starts a throwaway server, runs the store contract on it, then kills workers
and the server under load and checks that every amount still adds up.

## License

[MIT](LICENSE)
