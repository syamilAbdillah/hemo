#!/bin/bash
# Nothing lost and nothing counted twice, under crashes, while events move to S3. Starts its own FoundationDB and S3 server in Docker,
# on ports 14600 and 14601 of this machine. Needs docker, curl and ./domain, from `blood build domain.main -o examples/bank/domain` at the top.
set -u
cd "$(dirname "$0")" || exit 1
T=$(mktemp -d); export AUDIT_LOG=$T/audit.log LEASE_MS=1000 AUDIT_DELAY_MS=5
export FDB_CLUSTER="docker:docker@127.0.0.1:14600" S3_URL="http://127.0.0.1:14601/bank" S3_KEY=key S3_SECRET=secret
DB=hemo-crash-fdb-$$; S3=hemo-crash-s3-$$
# What is in the database, without Hemo.
F() { docker exec "$DB" fdbcli --timeout 20 --exec "$1"; }
keys() { F "getrangekeys \\x48hemo\\x00$1 \\x48hemo\\x00$1\\xff 100000" | grep -c "^\`"; }
db_up() { for _ in $(seq 200); do F "status minimal" 2>/dev/null | grep -q "is available" && return; sleep 0.1; done; echo "NO DATABASE"; }
s3() { curl -s --aws-sigv4 aws:amz:us-east-1:s3 --user key:secret "$@"; }
W=(); worker() { ./domain worker 2>>"$T/worker.log" & W[$1]=$!; disown; }
finish() { kill -9 "${W[@]}" 2>/dev/null; docker rm -f -v "$DB" "$S3" >/dev/null 2>&1; echo "logs: $T"; }
trap finish EXIT
docker run -d --name "$DB" --network host -e FDB_NETWORKING_MODE=host -e FDB_PORT=14600 -e FDB_PROCESS_CLASS=unset foundationdb/foundationdb:7.4.8 >/dev/null
docker run -d --name "$S3" --entrypoint sh -p 127.0.0.1:14601:8333 chrislusf/seaweedfs:latest -c \
  'echo "{\"identities\":[{\"name\":\"t\",\"credentials\":[{\"accessKey\":\"key\",\"secretKey\":\"secret\"}],\"actions\":[\"Admin\",\"Read\",\"List\",\"Write\"]}]}" > /tmp/s3.json; exec weed server -s3 -s3.config=/tmp/s3.json -dir=/data -master.volumeSizeLimitMB=100 -volume.max=20' >/dev/null
sleep 2; F "configure new single ssd" >/dev/null; db_up
for _ in $(seq 100); do [ "$(s3 -o /dev/null -w '%{http_code}' -X PUT "$S3_URL")" = 200 ] && break; sleep 0.3; done
./domain install; ./domain open boss-pays o

until_ok() { for _ in $(seq 400); do ./domain "$@" 2>/dev/null | grep -q '^ok' && return; sleep 0.05; done; echo "GAVE UP: $*"; }
waiting() { ./domain status 2>/dev/null | grep -v '"timers:' | grep -o '"waiting":[0-9]*' | awk -F: '{ n += $2 } END { print NR ? n + 0 : "?" }'; }
drained() { for _ in $(seq 300); do [ "$(waiting)" = 0 ] && return; sleep 0.1; done; echo "NOT DRAINED"; }
E() { awk -F'\t' "$1" "$T/export"; }
export_all() { ./domain export > "$T/export"; }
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
# Moves whatever everybody has handled, however new, and is killed as often as it finishes.
(while [ ! -e "$T/loaded" ]; do timeout -s KILL "0.$((RANDOM % 9 + 1))" ./domain offload 0; ./domain offload 0; sleep 0.2; done) >>"$T/offload.log" 2>&1 &
kills=0
for t in $(seq 60); do
  i=$((RANDOM % 4)); kill -9 "${W[$i]}"; worker $i; kills=$((kills + 1)); sleep 0.1
  [ "$t" = 20 ] && { ./domain uninstall summaries >/dev/null; ./domain install & I=$!; sleep 0.05; kill -9 $I 2>/dev/null; ./domain install; }
  [ "$t" = 40 ] && { (echo "replay under load:     $(./domain replay summaries)") & }
  [ "$t" = 45 ] && { (for _ in 1 2 3 4 5; do ./domain rename nobody gone | tee -a "$T/rename.log" | grep -q '^ok' && break; done) & }
  [ "$t" = 30 ] && { docker kill "$DB" >/dev/null; sleep 0.5; docker start "$DB" >/dev/null; db_up; echo "the database crashed and restarted"; }
  [ "$t" = 50 ] && { docker kill "$S3" >/dev/null; sleep 0.5; docker start "$S3" >/dev/null; echo "S3 crashed and restarted"; }
done
wait "${S[@]}"; touch "$T/loaded"; wait
for _ in $(seq 300); do [ "$(./domain export 2>/dev/null | grep -c "	later-")" -ge 80 ] && break; sleep 0.1; done
drained; ./domain offload 0; export_all
sum() { E "/^event/ && match(\$5, /^\\{\"$1\":\\{.*\"amount\":[0-9]+/) { s = substr(\$5, RSTART, RLENGTH); sub(/.*:/, \"\", s); n += s } END { print n + 0 }"; }
state() { E "/^state\\t$1\\// { if (match(\$5, /\"$2\":\"?[A-Za-z0-9]+/)) { v = substr(\$5, RSTART, RLENGTH); sub(/.*[:\"]/, \"\", v); print v } }"; }
echo "workers killed:        $kills"
echo "events committed:      $(grep -c '^event	account/' "$T/export") for accounts"
echo "money in all accounts: $(state account balance | awk '{ n += $1 } END { print n }') (expected 824: 880 less 40 for orders and 16 for trips)"
echo "orders:                $(state order status | sort | uniq -c | tr -s ' \n' ' ')(expected 40 Cancelled 40 Paid)"
echo "scheduled deposits:    $(E '/^event/ && $4 ~ /^later-/' | wc -l) (expected 80)"
echo "transfers:             sent $(sum Sent), received $(sum Received), refunded $(sum Refunded) (expected 640, 512, 136: 128 and 8 for trips)"
echo "trips:                 $(state trip phase | sort | uniq -c | tr -s ' \n' ' ')(expected 8 Done 8 Failed)"
echo "moves:                 $(E '/^event/ && $4 ~ /^.\/m[0-9]+$/ { print $4 }' | sort -u | wc -l) (expected 40)"
echo "renamed under load:    $(tail -1 "$T/rename.log")"
echo "moved to S3:           $(grep -o 'moved [0-9]*' "$T/offload.log" | awk '{ n += $2 } END { print n + 0 }') events, by $(grep -c moved "$T/offload.log") runs; $(keys e) left in the database"
echo "deliveries left:       $(keys q) (expected 0)"
echo "audit, distinct:       $(sort -u "$AUDIT_LOG" | wc -l) (expected all $(grep -c '^event	account/' "$T/export"))"
echo "audit, repeated lines: $(($(wc -l < "$AUDIT_LOG") - $(sort -u "$AUDIT_LOG" | wc -l)))"
echo "audit, out of order:   $(awk '!seen[$0]++ { if ($2 <= last[$1]) bad++; last[$1] = $2 } END { print bad + 0 }' "$AUDIT_LOG")"
echo "projection:            $(./domain total) (in minus out: expected 824)"
wrong() { local n=0; while IFS='|' read -r s j; do a=$(./domain show "${s#account/}"); b=$(grep -o '"balance":[0-9]*' <<<"$j"); i=$(grep -o '"total_in":[0-9]*' <<<"$a"); o=$(grep -o '"total_out":[0-9]*' <<<"$a"); [ $((${i##*:} + 0 - ${o##*:} - 0)) = "${b##*:}" ] || n=$((n + 1)); done < <(E '/^state\taccount\// { print $2 "|" $5 }'); echo $n; }
echo "projection, wrong:     $(wrong) (expected 0 accounts, although the tap was installed twice and replayed once)"

echo "--- one event that does not decode"
kill -9 "${W[@]}"; sleep 1.1
until_ok open bad o; until_ok open good o; until_ok deposit good d 9
KEY='\x48hemo\x00eaccount/bad\x00\x00\x00\x00\x00\x00\x00\x00\x01'
swap() { V=$(F "get $KEY" | sed -n "s/^.* is \`\\(.*\\)'\$/\\1/p" | sed "s/$1/$2/; s/\"/\\\\x22/g; s/ /\\\\x20/g"); F "writemode on; set $KEY $V" >/dev/null; }
swap Opened Broken
worker 0; for _ in $(seq 100); do ./domain show good | grep -q '"total_in":9' && break; sleep 0.1; done; sleep 1
echo "good account:          $(./domain show good)"
echo "still waiting:         $(./domain status | grep -v '"waiting":0' | grep -o '"name":"[^"]*"\|"error":.*' | tr '\n' ' ')"
swap Broken Opened
./domain status | grep -v '"waiting":0' | grep -o '"name":"[^"]*"' | cut -d'"' -f4 | while read -r c; do ./domain revive "$c" account/bad >/dev/null; done; drained
echo "status:"; ./domain status; echo "exit status $?"
echo "after the repair:      $(./domain total) (in minus out: expected 833)"
echo "--- 40 processes each take 10 from an account that has 100"
until_ok open race o; until_ok deposit race d 100
R=$(for i in $(seq 40); do ./domain withdraw race "w$i" 10 & done; wait)
echo "accepted $(grep -c '^ok' <<<"$R"), rejected $(grep -c Insufficient <<<"$R") (expected 10, 30)"
echo "--- shorter histories, and an account that is gone"
drained; export_all; before=$(state account balance | awk '{ n += $1 } END { print n }')
./domain compact 10; export_all; echo "events left:           $(grep -c '^event	account/' "$T/export"), balances $before -> $(state account balance | awk '{ n += $1 } END { print n }')"
./domain erase a; drained; export_all
echo "traces of a:           $(($(grep -c '^event	account/a	' "$T/export") + $(keys 'raccount/a\x00') + $(keys 'eaccount/a\x00') + $(keys 'oaccount/a\x00'))) (expected 0), projection $(./domain show a)"
./domain erase bad; ./domain deposit b after 1; sleep 1; echo "still works:           $(./domain show b)"; drained; export_all; echo "projection, wrong:     $(wrong) (expected 0)"
echo "--- a clean stop, and pruning"
kill -TERM "${W[0]}"; for _ in $(seq 30); do kill -0 "${W[0]}" 2>/dev/null || break; sleep 0.1; done
kill -0 "${W[0]}" 2>/dev/null && echo "STILL RUNNING" || echo "worker stopped"
./domain prune 0; echo "receipts left:         $(keys r)"
echo "objects in S3:         $(s3 "$S3_URL?list-type=2" | grep -o '<Key>' | wc -l), packs unused but not yet removed: $(keys g)"
./domain bench 50 2000
