# Hemo

Event-sourced aggregates and policies for Blood, on FoundationDB. Inspired by
[Alchemy Domain](https://alchemy.run/domain/), without Durable Objects.

Hemo stores events and delivers each of them, at least once, to everyone who asked for it. Read models
are yours: in Postgres, DynamoDB, a CSV file or whatever suits the question.

FoundationDB holds what is in use: states, recent events and what waits for whom. Old events can move to
S3, where a gigabyte costs a fraction. Reading history works the same, wherever an event is.

What there is to install:

- `hemo/`: the framework. Start with `core.blood`, the traits a domain implements.
- `hemo_s3/`: old events in an S3 bucket. Optional.
- `hemo_web/`: any model as an HTTP API, and a typed client for it. Optional.
- `fdb/`: a FoundationDB client in Blood, without the C library. `hemo` uses it, and so can you.

And one to read, `examples/bank/`:

- `account/`: an aggregate, policies, a projection in a table of its own, a compaction and a move between two accounts in one commit.
- `shop/`: an order that is paid from an account, one that is bought in one commit, and a saga with undo.
- `main.blood`, `site.blood`: all of it as a program. Run `./domain` for its commands.

> **Status: experimental.** Blood is pre-alpha and its cryptography is unaudited. Read [Limits](#limits)
> before you trust it with anything.

## Install

Paste this into your `package.blood`, then run `blood pkg lock`. Blood gives a package from outside
only the access you list, which is why the grant is there.

```blood
    deps: [
        Dep { name: "hemo", source: .Git { url: "https://github.com/syamilAbdillah/hemo", tag: "v0.1.0", path: "hemo" }, caps: [.Clock, .Fs, .Net, .Random] }
    ]
    grants: [
        Grant { via: ["hemo", "fdb"], caps: [.Clock, .Net, .Random] }
    ]
```

Then provide the store. `cluster` is what is in the file `fdb.cluster` of your FoundationDB, version 7.4:

```blood
provide { hemo.Archive.Off, hemo.EventStore.Foundation(hemo.FoundationConfig { cluster }) } { .. }
```

For S3 or HTTP, add these, and one or both of the two after them:

```blood
        Dep { name: "http", source: .Blood, caps: [.Clock, .Fs, .Net, .Process, .Random, .Scheduler] }

        Grant { via: ["http", "tls"], caps: [.Fs] }
        Grant { via: ["http", "tls.io"], caps: [.Fs, .Net] }
        Grant { via: ["http", "schedule"], caps: [.Clock] }
```

```blood
        Dep { name: "hemo_s3", source: .Git { url: "https://github.com/syamilAbdillah/hemo", tag: "v0.1.0", path: "hemo_s3" }, caps: [.Clock, .Fs, .Net, .Process, .Random, .Scheduler] }
```

```blood
        Dep { name: "hemo_web", source: .Git { url: "https://github.com/syamilAbdillah/hemo", tag: "v0.1.0", path: "hemo_web" }, caps: [.Clock, .Fs, .Net, .Process, .Random, .Scheduler] }
```

`examples/bank/main.blood` shows the layers for S3 that go in place of `hemo.Archive.Off`.

In a workspace, the grants go in `workspace.blood`.

## Try the example

```sh
blood build domain.main -o examples/bank/domain && cd examples/bank
docker run -d --name fdb --network host -e FDB_NETWORKING_MODE=host foundationdb/foundationdb:7.4.8
docker exec fdb fdbcli --exec "configure new single ssd"
export FDB_CLUSTER="docker:docker@127.0.0.1:4500"
./domain install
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
| Move old events to S3 | `EventStore.offload`, `Archive`, `hemo_s3` | `store.blood`, `archive.blood` |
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
  writes. In SQL: `.. ON CONFLICT (id) DO UPDATE .. WHERE s.seq < EXCLUDED.seq`. Checking first and writing after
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

They hold as long as FoundationDB keeps what it confirmed. For the loss of a disk, run it with `double`
or `triple` redundancy. A sender must repeat a command with the same id until it gets an answer.

## Deploying

1. Roll out the new version everywhere, workers too.
2. `domain install`

The order matters: from then on, a process that does not know a new consumer cannot send
commands, since its events would be lost. Do both before the first command ever, as policies, and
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
- Keep the clocks of all machines in step, with NTP: leases and scheduled commands go by them.
- FoundationDB needs `fdbbackup` for backups. A backup has pointers to packs in S3, and those that a later
  `rewrite`, `erase` or `compact` replaced are gone from there.

### Old events in S3

- Schedule `domain offload DAYS`. It moves events that are older and that every consumer has handled, many
  streams together in packs of about 4 MB, compressed. States stay in the database, so commands are as
  fast as before; only reading old history asks S3.
- From then on, every process needs the bucket: one without it fails when it meets an event that moved.
- Give each `space` a bucket or prefix of its own, and turn off versioning and object locks: they keep
  what `erase` removed.
- Changing an event in a pack writes the whole pack anew, so `erase` and `rewrite` cost more there. The old
  pack goes at once. One that was written by a process that died goes with the first `prune` or `offload` an
  hour later, so run `prune` after an `erase` that must leave nothing.

## Limits

- Blood is pre-alpha, and its cryptography is unaudited.
- The connection to FoundationDB is not encrypted: `fdb` does not support TLS yet. Keep both on a private
  network. `https` to S3 uses Blood's own TLS, which is unaudited as well.
- `fdb` speaks the protocol of FoundationDB 7.4, which changes with every minor version.
- One commit can have at most 10 MB, and take 5 seconds. An event or a state can be as large as that.
- Rewriting or erasing one stream fails when more than about ten thousand of its deliveries still wait.
- The encryption in `vault.blood` uses Blood's own unaudited cryptography.
- Sessions are signed, not stored: one cannot be taken back before it ends.
- Watching is server-sent events that look at the database every 200 ms, not WebSocket. A browser's
  `EventSource` cannot send the token, so read the stream with `fetch`.
- `rewrite` and `erase` do not reach database backups, logs, commands that wait for their time, or
  what was already sent elsewhere.
- `simulate` tests a `Relation`; nothing checks it in production.

## Testing

`blood test` runs in memory what it can. Set these to run the rest, against throwaway servers only:

| Variable | Such as |
|---|---|
| `TEST_FDB_CLUSTER` | `docker:docker@127.0.0.1:4500` |
| `TEST_S3_URL`, `TEST_S3_KEY`, `TEST_S3_SECRET` | `http://127.0.0.1:9000/test`, and its credentials |

`examples/bank/crash.sh` needs Docker and `blood build domain.main -o examples/bank/domain`. It starts a
FoundationDB and an S3 server, then kills workers and both servers under load, while events move to S3, and
checks that every amount still adds up, in the projection too.

## License

[MIT](LICENSE). `fdb/NOTICE` lists the work of others in `fdb/`.
