#!/bin/bash
# Nothing lost and nothing counted twice, under crashes. Creates its own Postgres in a temporary folder, port 55432.
# Needs initdb, pg_ctl, psql and ./domain, from `blood build domain.main -o examples/bank/domain` at the top.
set -u
cd "$(dirname "$0")" || exit 1
T=$(mktemp -d); export AUDIT_LOG=$T/audit.log LEASE_MS=1000 AUDIT_DELAY_MS=5
export DATABASE_URL="postgres://demo@127.0.0.1:55432/postgres?sslmode=disable"
Q() { PGOPTIONS="-c search_path=hemo" psql -qAt -h 127.0.0.1 -p 55432 -U demo postgres -c "$1"; }
pg_up() { pg_ctl -D "$T/pg" -w -t 20 -l "$T/pg.log" -o "-p 55432 -c listen_addresses=127.0.0.1 -c unix_socket_directories=''" start >/dev/null; }
W=(); worker() { ./domain worker 2>>"$T/worker.log" & W[$1]=$!; disown; }
finish() { kill -9 "${W[@]}" 2>/dev/null; pg_ctl -D "$T/pg" stop -m fast >/dev/null; echo "logs: $T"; }
drained() { for _ in $(seq 200); do [ "$(Q "select count(*) from deliveries $1")" = 0 ] && return; sleep 0.1; done; echo "NOT DRAINED"; }
trap finish EXIT
initdb -D "$T/pg" -U demo -A trust >/dev/null && pg_up 
TEST_DATABASE_URL=$DATABASE_URL blood test hemo.* 2>&1 | tail -4
Q "drop schema hemo cascade" 2>/dev/null; ./domain migrate; ./domain install; ./domain open boss-pays o

until_ok() { for _ in $(seq 400); do ./domain "$@" 2>/dev/null | grep -q '^ok' && return; sleep 0.05; done; echo "GAVE UP: $*"; }
# Per account: a trip that is confirmed (2 of 1 each), one that is not possible and must be undone, 100 deposits of 1, 5 orders of 1 that can be paid and 5 that cannot, 5 moves of 1, 80 transfers of 1 (16 of them to an account that does not exist), and 10
# scheduled deposits of 1 that come due while everything is being killed.
sender() {
  until_ok open "$1" o
  for n in $(seq 100); do
    until_ok deposit "$1" "d$n" 1
    [ $((n % 10)) = 0 ] && until_ok later "$1" "later-$1-$n" 1 $(($(date +%s%3N) + RANDOM % 4000))
    [ $((n % 20)) = 0 ] && { until_ok order "$1-$n" p 1 "$1"; until_ok order "$1-$n-big" p 100000 "$1"; until_ok move "$1" "m$n" 1 "$2"; }
    [ "$n" -gt 20 ] && { if [ $((n % 5)) = 0 ]; then until_ok transfer "$1" "t$n" 1 nobody; else until_ok transfer "$1" "t$n" 1 "$2"; fi; }
    [ "$n" = 60 ] && { until_ok trip "good-$1" "$1" "$2" 1; until_ok trip "bad-$1" "$1" nobody 1; until_ok confirm "good-$1" me; }
  done
}
for i in 0 1 2 3; do worker $i; done
S=(); for p in a:b b:c c:d d:e e:f f:g g:h h:a; do sender ${p%:*} ${p#*:} & S+=($!); done
kills=0
for t in $(seq 60); do
  i=$((RANDOM % 4)); kill -9 "${W[$i]}"; worker $i; kills=$((kills + 1)); sleep 0.1
  [ "$t" = 20 ] && { ./domain uninstall summaries >/dev/null; ./domain install & I=$!; sleep 0.05; kill -9 $I 2>/dev/null; ./domain install; }
  [ "$t" = 40 ] && { (echo "replay under load:     $(./domain replay summaries)") & }
  [ "$t" = 45 ] && { (for _ in 1 2 3 4 5; do ./domain rename nobody gone | tee -a "$T/rename.log" | grep -q '^ok' && break; done) & }
  [ "$t" = 30 ] && { pg_ctl -D "$T/pg" stop -m immediate >/dev/null; sleep 0.5; pg_up; echo "postgres crashed and restarted"; }
done
wait
for _ in $(seq 300); do [ "$(Q "select (select count(*) from deliveries) + (select count(*) from timers where done_at is null and id like 'later-%')")" = 0 ] && break; sleep 0.1; done
drained ""
sum() { Q "select coalesce(sum((event->'$1'->>'amount')::int), 0) from events where event->'$1' is not null"; }
echo "workers killed:        $kills"
echo "events committed:      $(Q "select count(*) from events where stream like 'account/%'") for accounts"
echo "money in all accounts: $(Q "select sum((state->>'balance')::int) from instances where kind = 'account'") (expected 824: 880 less 40 for orders and 16 for trips)"
echo "orders:                $(Q "select state->>'status', count(*) from instances where kind = 'order' group by 1 order by 1" | tr '\n' ' ') (expected Cancelled|40 Paid|40)"
echo "scheduled deposits:    $(Q "select count(*) from events where command_id like 'later-%'") (expected 80)"
echo "transfers:             sent $(sum Sent), received $(sum Received), refunded $(sum Refunded) (expected 640, 512, 136: 128 and 8 for trips)"
echo "trips:                 $(Q "select state->>'phase', count(*) from instances where kind = 'trip' group by 1 order by 1" | tr '\n' ' ') (expected Done|8 Failed|8)"
echo "moves:                 $(Q "select count(distinct command_id) from events where command_id ~ '^./m[0-9]+$'") (expected 40)"
echo "renamed under load:    $(tail -1 "$T/rename.log")"
echo "unfunded timers left:  $(Q "select count(*) from timers where done_at is null and id not like '%confirm-timeout'") (expected 1, for boss-pays)"
echo "audit, distinct:       $(sort -u "$AUDIT_LOG" | wc -l) (expected all $(Q "select count(*) from events where stream like 'account/%'"))"
echo "audit, repeated lines: $(($(wc -l < "$AUDIT_LOG") - $(sort -u "$AUDIT_LOG" | wc -l)))"
echo "audit, out of order:   $(awk '!seen[$0]++ { if ($2 <= last[$1]) bad++; last[$1] = $2 } END { print bad + 0 }' "$AUDIT_LOG")"
echo "projection:            $(./domain total) (in minus out: expected 824)"
wrong() { Q "select count(*) from instances i left join bank.summaries s on i.stream = 'account/' || s.id where i.kind = 'account' and coalesce(s.total_in - s.total_out, 0) <> (i.state->>'balance')::int"; }
echo "projection, wrong:     $(wrong) (expected 0 accounts, although the tap was installed twice and replayed once)"

echo "--- one event that does not decode"
kill -9 "${W[@]}"; sleep 1.1
until_ok open bad o; until_ok open good o; until_ok deposit good d 9
Q "update events set event = '\"junk\"' where stream = 'account/bad'"
worker 0; drained "where consumer = 'summaries' and key = 'account/good'"; sleep 1
echo "good account:          $(./domain show good)"
echo "still waiting:         $(Q "select consumer, key, attempts, last_error from consumer_keys k where exists (select 1 from deliveries d where (d.consumer, d.key) = (k.consumer, k.key))" | tr '\n' ';')"
Q "update events set event = '{\"Opened\":{\"id\":\"bad\"}}' where stream = 'account/bad'"
Q "select consumer, key from consumer_keys k where exists (select 1 from deliveries d where (d.consumer, d.key) = (k.consumer, k.key))" | while IFS='|' read -r c k; do ./domain revive "$c" "$k" >/dev/null; done; drained ""
echo "status:"; ./domain status; echo "exit status $?"
echo "after the repair:      $(./domain total) (in minus out: expected 833)"
echo "--- 40 processes each take 10 from an account that has 100"
until_ok open race o; until_ok deposit race d 100
R=$(for i in $(seq 40); do ./domain withdraw race "w$i" 10 & done; wait)
echo "accepted $(grep -c '^ok' <<<"$R"), rejected $(grep -c Insufficient <<<"$R") (expected 10, 30)"
echo "--- shorter histories, and an account that is gone"
drained ""; before=$(Q "select sum((state->>'balance')::int) from instances where kind = 'account'")
./domain compact 10; echo "events left:           $(Q "select count(*) from events where stream like 'account/%'"), balances $before -> $(Q "select sum((state->>'balance')::int) from instances where kind = 'account'")"
./domain erase a; drained ""
echo "traces of a:           $(Q "select (select count(*) from events where stream = 'account/a') + (select count(*) from receipts where stream = 'account/a') + (select count(*) from bank.summaries where id = 'a' and movements > 0)") (expected 0)"
./domain erase bad; ./domain deposit b after 1; sleep 1; echo "still works:           $(./domain show b)"; drained ""; echo "projection, wrong:     $(wrong) (expected 0)"
echo "--- a clean stop, and pruning"
kill -TERM "${W[0]}"; for _ in $(seq 30); do kill -0 "${W[0]}" 2>/dev/null || break; sleep 0.1; done
kill -0 "${W[0]}" 2>/dev/null && echo "STILL RUNNING" || echo "worker stopped"
Q "update receipts set at = at - interval '40 days'; update timers set done_at = done_at - interval '40 days'"
./domain prune 30
./domain bench 50 2000
