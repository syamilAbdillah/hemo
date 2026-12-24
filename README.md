# Hemo

Event-sourced aggregates and policies for Blood, on Postgres. Inspired by
[Alchemy Domain](https://alchemy.run/domain/), without Durable Objects.

Hemo stores events and delivers each of them, at least once, to everyone who asked for it. Read models
are yours: in Postgres, DynamoDB, a CSV file or whatever suits the question.

Two packages to install:

- `hemo/`: the framework. Start with `core.blood`, the traits a domain implements.
- `hemo_web/`: any model as an HTTP API, and a typed client for it. Optional.

And one to read, `examples/bank/`:

- `account/`: an aggregate, policies, a projection in a table of its own, a compaction and a move between two accounts in one commit.
- `shop/`: an order that is paid from an account, one that is bought in one commit, and a saga with undo.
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
| Send a command, import old history | `send`, `import_history` | `runtime.blood` |
| Change several instances in one commit | `transact` | `runtime.blood` |
| Read an instance and its events | `state`, `events`, `next_events` | `runtime.blood`, `read.blood` |
| Build read models, and act outside the store | `tap`, `consume`, `consume_batch` | `model.blood`, `work.blood` |
| Read your own write from one | `wait_for`, `caught_up` | `read.blood` |
| Deliver history again | `replay` | `work.blood` |
| React, now or later | `Policy` | `core.blood` |
| Run long procedures with undo, signals and sleep | `saga`, `run_saga` | `saga.blood` |
| Record without deciding | `Log` | `log.blood` |
| Correct, erase or shorten history | `rewrite`, `erase`, `compact`, `whole_history` | `history.blood` |
| Make personal data unreadable | `seal`, `open_sealed`, `shred` | `vault.blood` |
| Put it together, once | `Model` | `model.blood` |
| Measure and trace | `EventStore.Observed`, `metrics` | `observe.blood` |
| Test | `story`, `explore`, `Relation` with `simulate` | `testing.blood` |

Only an aggregate's `decide` makes events, and a command answers with its version or a rejection, never
with data. The exceptions are for maintenance: `import_history`, `rewrite` and `compact`.

Calls to other systems are Blood services: declare one, and provide the real layer or a fake.

## Projections

A projection is a tap that starts at the `Beginning`, and a loop that hands its events to your code:

```blood
w.tap("summaries", .Beginning)                                          // in the aggregate's `wire`
hemo.consume("summaries", o, { _key, d => account.summarize(d) })?      // in the worker, next to `turn`
```

`examples/bank/account/summaries.blood` is a whole one. What yours has to do:

- **Skip what it has.** An event can come twice, also late, from a worker that was thought dead. Keep the
  last `seq` of each stream next to the data, and check it in the same transaction or statement that
  writes: `.. ON CONFLICT (id) DO UPDATE .. WHERE s.seq < EXCLUDED.seq`. Checking first and writing after
  is not enough. Without transactions, as in a CSV file, write `stream` and `seq` along and drop repeats
  when reading.
- **Combine streams when reading.** Events come in order within a stream and in any order between them.
  Keep a row per stream and add rows up in the query.
- **Follow corrections.** After a `rewrite` or `erase`, `d.change` is `Rewritten` or `Removed` and `d.meta.seq`
  an old number, so do not skip these: work the stream's rows out again from `whole_history`.
  Personal data you copied elsewhere is gone only once you have handled that.
- **Return `Ok` only after the write is committed.** `wait_for` relies on it.

## Guarantees

| | |
|---|---|
| Commands to one instance | One at a time, each against the latest state |
| A repeated command id | Decided once; the same answer again until its receipt is pruned |
| Events, states, receipt, deliveries | One transaction |
| Policies and scheduled commands | Each command decided exactly once |
| Saga steps that send commands, and their undos | Each decided exactly once |
| Taps, with `consume`, and `Flow.step` | At least once: skip by `seq` as above, or pass the stream and number, or `f.key(..)`, on as the idempotency key |
| Order | By `seq` within a stream; none between streams. An event that fails holds back the rest of its stream |

They hold as long as Postgres keeps what it confirmed. For the loss of a disk, use synchronous
replication. A sender must repeat a command with the same id until it gets an answer.

## Deploying

1. `domain migrate`
2. Roll out the new version everywhere, workers too.
3. `domain install`

Order matters in step 3: from then on, a process that does not know a new consumer cannot send
commands, since its events would be lost. Run all three before the first command ever, as policies, and
taps that start `Now`, only see events committed after they are installed.

| Change | How |
|---|---|
| State or `evolve` | Raise `state_version`; states are folded again when next used |
| Event | Add a variant, an `Option` field or a field with a default. Nothing else |
| What a projection computes | Add it under a new name with a new table, install, move readers, `uninstall` the old one, then delete its code and table |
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
  what was already sent elsewhere.
- `simulate` tests a `Relation`; nothing checks it in production.

## Testing

`blood test` runs everything in memory. Set `TEST_DATABASE_URL` to a throwaway database to run the store
contract on Postgres too. `examples/bank/crash.sh` needs `blood build domain.main -o examples/bank/domain`
and Postgres' own tools: it starts a throwaway server, runs the store contract on it, then kills workers
and the server under load and checks that every amount still adds up, in the projection too.

## License

[MIT](LICENSE)
