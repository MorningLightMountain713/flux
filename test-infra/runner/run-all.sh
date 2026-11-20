#!/usr/bin/env bash
#
# Full integration run: every suite in tests/, sequentially, each in its own mocha
# process. Per-suite isolation matters because FluxOS suites leave open handles —
# the repo's `npm test` (mocha tests/**/*.js, one process) risks teardown bleed and
# hangs across suite boundaries. One process per suite keeps each run clean.
#
# Output is TAP (one `ok`/`not ok` line per test) plus ###-prefixed marker lines for
# suite boundaries, so a watcher can stream per-suite/per-test progress and a human
# can read per-suite pass/fail tallies. Per-suite TAP is also saved under /tmp/e2e-logs.
#
# Usage (from anywhere): test-infra/runner/run-all.sh
#   optional: SUITE_GLOB='tests/3??-*.js' test-infra/runner/run-all.sh  (one block)
#
# Suites are numbered in blocks by what they exercise, so a block is a glob:
#   1xx node bootstrap, identity, peering, daemon, chain state
#   2xx app lifecycle and the spawner
#   3xx reconciler
#   4xx syncthing
#   5xx content delivery
#   6xx storage and volumes
#   7xx networking, TLS, ingress
#   8xx telemetry and logging
#   9xx replicas and colocation
#   10xx playground
#   11xx app mesh overlay
# The number says WHAT a suite covers and nothing about how much fleet it boots - each
# suite declares that itself with `// fleet: N`, which is what orders and admits a
# parallel run (run-parallel.sh, framework/fleet-size.js).

set -uo pipefail

cd "$(dirname "$0")" || exit 99

# A targeted run is where a stale image bites hardest: one suite, failing in a
# way that reads like the product. run-parallel checks once for the whole gate
# and says so, so this does not repeat it 85 times.
if [ -z "${E2E_IMAGES_VERIFIED:-}" ]; then
  if ! "$PWD/../verify-images.sh"; then
    echo "###ABORT images do not match the tree - see above."
    exit 96
  fi
fi

# A live FluxOS on this host owns BOTH container-name spaces: anything NOT
# named zel*/flux* is stopped by its 2-hourly stopAllNonFluxRunningApps sweep
# (killed suite 28's fleet mid-boot in the 2026-06-12 gate), and flux*/zel*
# names are adopted by its containerEventsConsumer (observed restarting a
# deliberately stopped fleet node within 1.3s). No container name escapes
# both, so refuse to run beside it. The watchdog must be down too or it just
# restarts fluxos mid-run:
#   sudo systemctl stop flux-watchdog.timer flux-watchdog.service fluxos.service
if [ -z "${E2E_ALLOW_HOST_FLUXOS:-}" ]; then
  for unit in fluxos.service flux-watchdog.timer flux-watchdog.service; do
    if systemctl is-active --quiet "$unit" 2>/dev/null; then
      echo "###ABORT host FluxOS is running ($unit is active) - it stops/adopts harness containers."
      echo "Stop it for the run:  sudo systemctl stop flux-watchdog.timer flux-watchdog.service fluxos.service"
      echo "Or set E2E_ALLOW_HOST_FLUXOS=1 to run anyway."
      exit 97
    fi
  done
fi

LOG_DIR="${E2E_LOG_DIR:-/tmp/e2e-logs}"
# Exported, not merely read: the suite process writes here too — a systemd node
# mounts its journal under this directory (test-env.js) so the node's own logs
# outlive its container. Exporting the RESOLVED value keeps the suite and the
# runner pointed at one directory even when the default applied.
export E2E_LOG_DIR="$LOG_DIR"
SUITE_GLOB="${SUITE_GLOB:-tests/*.js}"
SUITE_TIMEOUT_MS="${SUITE_TIMEOUT_MS:-300000}"
mkdir -p "$LOG_DIR"

# A label unique to THIS invocation, stamped onto every docker object the run
# creates (see test-env.js runLabels()). The between-suite cleanup below scopes
# removal to it, so concurrent run-all invocations never delete each other's
# live fleets — the old `--filter name=e2e` cleanup matched all runs' containers.
RUN_LABEL="${E2E_RUN_LABEL:-run-$$-$(date +%s)}"
export E2E_RUN_LABEL="$RUN_LABEL"

# Every docker event of THIS run, with the actor's name, so a fleet-wide
# container restart is attributed from the archive alone instead of from a
# capture recipe run after the fact. Scoped by the run label; ends with the run.
docker events --filter "label=flux-e2e-run=$RUN_LABEL" \
  --format '{{.Time}} {{.Type}} {{.Action}} {{.Actor.Attributes.name}} exit={{.Actor.Attributes.exitCode}} signal={{.Actor.Attributes.signal}}' \
  > "$LOG_DIR/docker-events.log" 2>&1 &
DOCKER_EVENTS_PID=$!

# No ryuk under run-all: testcontainers-node REUSES one ryuk container across
# processes and every process ADOPTS its session id (reaper.ts getReaper →
# useExistingReaper), so all concurrent suites' containers share ONE session
# label. When ryuk's connection count touches zero for RYUK_RECONNECTION_TIMEOUT
# (two suites exiting back-to-back), it force-removes EVERYTHING wearing that
# label — including a sibling suite's live, mid-boot fleet — then exits.
# Observed killing suite 41's 12 just-booted containers in a full gate run.
# Cleanup is owned by the run-label scoping above + run-parallel.sh's gate-level
# sweep instead. Manual `npx mocha` runs (no run-all) keep ryuk: solo runs have
# no concurrency race and benefit from its crash safety.
export TESTCONTAINERS_RYUK_DISABLED=true

# Pick the slot (its base, three octets) all suites in this run will use. Each
# suite creates+tears down its own network on the slot; parallel run-all.sh
# invocations auto-pick distinct free slots so their fleets don't collide. The
# slots are the /12s of SLOT_SECOND_OCTETS in subnet-config.js, in its order.
# Override with TEST_SUBNET_BASE=25.<slot>.0.
#
# A base is claimed by creating a lock directory (mkdir is atomic), so two run-all
# processes scanning at once can never grab the same /24 — closing the read-then-create
# race of reading the in-use set and creating the network later, with a window where a
# sibling picks the same base. flock serialises the scan so a stale
# lock (dead owner) can be reclaimed without two processes racing the reclaim.
LOCK_ROOT="${E2E_BASE_LOCK_DIR:-/tmp/e2e-base-locks}"
mkdir -p "$LOCK_ROOT" 2>/dev/null
CLAIMED_BASE=""
# A clone on the /14 layout claims bases 25.<192..252 by 4>.0 under the same lock
# root and skips a base whose lock a live process holds, but sees a live network
# only when it is exactly its own /14. The four /14 bases inside a slot at or above
# 25.192 are therefore claimed with the slot, and a live claim on any of them takes
# the slot: neither layout can then place a network inside the other's.
CLAIMED_SLOT_BASES=""
_slot_bases() {                # the slot's own base, then any /14 base inside it
  local o2=$1 k
  echo "25.$o2.0"
  if [ "$o2" -ge 192 ]; then for k in 0 4 8 12; do echo "25.$((o2 + k)).0"; done; fi
}
_held() {                      # 0 when a live process holds the lock on base $1; a dead owner's lock is removed
  local owner
  [ -d "$LOCK_ROOT/$1" ] || return 1
  owner="$(cat "$LOCK_ROOT/$1/pid" 2>/dev/null)"
  if [ -n "$owner" ] && kill -0 "$owner" 2>/dev/null; then return 0; fi
  rm -rf "${LOCK_ROOT:?}/$1"; return 1
}
_scan_and_claim() {            # sets CLAIMED_BASE ('' if the pool is exhausted)
  local used b o2 bases taken
  used="$(docker network ls -q | xargs -r docker network inspect -f '{{range .IPAM.Config}}{{.Subnet}} {{end}}' 2>/dev/null)"
  for o2 in 0 64 80 144 160 176 192 208 224 240; do
    # a live network anywhere in the slot's /12 owns it, whatever its own width
    if printf '%s\n' $used | awk -F'[./]' -v lo="$o2" -v hi="$((o2 + 15))" '
      $1 == 25 { w = ($5 >= 16) ? 1 : 2 ^ (16 - $5); s = $2 - ($2 % w); if (s <= hi && s + w - 1 >= lo) found = 1 }
      END { exit !found }'; then continue; fi
    bases="$(_slot_bases "$o2" | sort -u)"
    taken=""
    for b in $bases; do _held "$b" && taken=1; done
    [ -n "$taken" ] && continue
    CLAIMED_SLOT_BASES=""
    for b in $bases; do
      if ! mkdir "$LOCK_ROOT/$b" 2>/dev/null; then taken=1; break; fi
      # The run label as well as the pid. A gate-level sweep reaps by run label
      # and the claim is the only place a live run's label can be read from
      # outside it - without it the sweep cannot tell a leftover from a fleet
      # that is still using its containers.
      echo "$$" > "$LOCK_ROOT/$b/pid"
      echo "$RUN_LABEL" > "$LOCK_ROOT/$b/run-label"
      CLAIMED_SLOT_BASES="$CLAIMED_SLOT_BASES $b"
    done
    if [ -n "$taken" ]; then
      for b in $CLAIMED_SLOT_BASES; do rm -rf "${LOCK_ROOT:?}/$b"; done
      CLAIMED_SLOT_BASES=""; continue
    fi
    CLAIMED_BASE="25.$o2.0"; return 0
  done
}
pick_free_base() {             # sets CLAIMED_BASE
  CLAIMED_BASE=""
  if command -v flock >/dev/null 2>&1; then
    exec 9>"$LOCK_ROOT/.pick.lock"; flock 9; _scan_and_claim; flock -u 9
  else
    _scan_and_claim            # mkdir-claim is atomic on its own; reclaim race is moot single-host
  fi
}
release_base() { local b; for b in ${CLAIMED_SLOT_BASES:-}; do rm -rf "${LOCK_ROOT:?}/$b" 2>/dev/null; done; }
# On ANY trapped exit (normal completion, INT, TERM, or an unwinding crash) reap
# THIS run's docker objects, so a hard stop never strands its containers,
# networks, or volumes. The syncthing-stub now mounts each node's appdata volume,
# so a stranded stub would also pin those volumes — clean both. Scoped to our own
# RUN_LABEL and guarded non-empty (never a blanket sweep), so a concurrent run-all
# is untouched; a true SIGKILL/power-loss leaves the claim behind with a dead pid,
# and run-parallel's sweep reaps this run's objects because its label is no longer
# one a live process holds.
cleanup_on_exit() {
  if [ -n "${RUN_LABEL:-}" ]; then
    docker ps -aq --filter "label=flux-e2e-run=$RUN_LABEL" | xargs -r docker rm -fv >/dev/null 2>&1
    # The base lock outlives the network: removal is not instantaneous - a
    # network with detaching endpoints refuses the rm, and one mid-removal
    # can be absent from ls while its subnet is still allocated - so a lock
    # released any sooner hands the next run a base that is still occupied.
    # A network that outlives the retry budget keeps the lock: a dead
    # owner's lock is reclaimed by a later scan, after any teardown.
    tries=0
    while [ -n "$(docker network ls -q --filter "label=flux-e2e-run=$RUN_LABEL")" ]; do
      docker network ls -q --filter "label=flux-e2e-run=$RUN_LABEL" | xargs -r docker network rm >/dev/null 2>&1
      tries=$((tries + 1)); [ "$tries" -ge 15 ] && break
      sleep 1
    done
    docker volume ls -q --filter "label=flux-e2e-run=$RUN_LABEL" | xargs -r docker volume rm >/dev/null 2>&1
    if [ -n "$(docker network ls -q --filter "label=flux-e2e-run=$RUN_LABEL")" ]; then
      return 0
    fi
    # ls answering empty slightly precedes the subnet actually freeing
    sleep 1
  fi
  # After the reap, so the run's own teardown is the log's last page.
  [ -n "${DOCKER_EVENTS_PID:-}" ] && kill "$DOCKER_EVENTS_PID" 2>/dev/null
  release_base
}
trap cleanup_on_exit EXIT INT TERM
if [ -z "${TEST_SUBNET_BASE:-}" ]; then
  pick_free_base
  export TEST_SUBNET_BASE="${CLAIMED_BASE:-25.0.0}"   # the first slot if the pool is exhausted
fi
echo "###SUBNET-BASE $TEST_SUBNET_BASE"

# shellcheck disable=SC2206
SUITES=( $(ls $SUITE_GLOB 2>/dev/null | sort) )
total=${#SUITES[@]}

# the released FluxOS each suite that upgrades a node starts it on
if [ "$total" -gt 0 ] && ! ./ensure-upgrade-bases.sh "${SUITES[@]}"; then
  echo "###ABORT a suite's upgrade base could not be built - see above."
  exit 91
fi
i=0; pass_suites=0; fail_suites=0; fail_names=""

echo "###RUN-START total=$total $(date -u +%H:%M:%S)"
for f in "${SUITES[@]}"; do
  i=$((i + 1)); name=$(basename "$f" .js)

  # drop any orphaned objects THIS run leaked so a leak in one suite can't fail the
  # next — scoped to our own run label so a concurrent run-all's live fleet is untouched
  docker ps -aq --filter "label=flux-e2e-run=$RUN_LABEL" | xargs -r docker rm -fv >/dev/null 2>&1
  docker network ls -q --filter "label=flux-e2e-run=$RUN_LABEL" | xargs -r docker network rm >/dev/null 2>&1
  docker volume ls -q --filter "label=flux-e2e-run=$RUN_LABEL" | xargs -r docker volume rm >/dev/null 2>&1

  echo "###SUITE-START [$i/$total] $name $(date -u +%H:%M:%S)"
  # Two complementary protections so one suite can't stall the whole gate (the
  # driver waits on the pid):
  #   --exit: a finished run that holds a leaked handle must not hang mocha and
  #     swallow the run's aggregate (the suite-21 incident); open-handle-report
  #     keeps such leaks visible as a non-gating ###OPEN-HANDLES warning.
  #   timeout -k: wall-clock backstop for a suite wedged MID-run, which --exit
  #     cannot help (suite 28 sat 65 minutes in the 2026-06-12 gate). timeout
  #     must wrap mocha directly (bash defers traps while a foreground child
  #     runs, so an outer timeout could never fire); node_modules/.bin/mocha
  #     (not npx) so the TERM lands on the mocha node process, not a wrapper;
  #     -k escalates to KILL if the event loop is wedged. A timed-out suite
  #     reports a nonzero rc in SUITE-END.
  # E2E_MOCHA_GREP narrows a suite to matching tests (mocha --grep) for a
  # targeted diagnostic run; empty means the whole file, exactly as before.
  timeout -k 30s "${E2E_SUITE_WALL_SEC:-1800}s" node_modules/.bin/mocha "$f" --reporter tap --timeout "$SUITE_TIMEOUT_MS" --exit --require ./framework/open-handle-report.js ${E2E_MOCHA_GREP:+--grep} ${E2E_MOCHA_GREP:+"$E2E_MOCHA_GREP"} 2>&1 | tee "$LOG_DIR/$name.tap"
  rc=${PIPESTATUS[0]}

  if grep -q '###OPEN-HANDLES' "$LOG_DIR/$name.tap" 2>/dev/null; then
    echo "###OPEN-HANDLES-WARN $name $(grep -m1 '###OPEN-HANDLES' "$LOG_DIR/$name.tap")"
  fi

  # grep -c prints the count (0 when none) but exits 1 on zero matches; `|| true`
  # keeps that single "0" without appending a second one (which would break the
  # numeric test below). Do NOT use `|| echo 0` here.
  passed=$(grep -c "^ok " "$LOG_DIR/$name.tap" 2>/dev/null || true)
  failed=$(grep -c "^not ok " "$LOG_DIR/$name.tap" 2>/dev/null || true)
  if [ "$rc" -eq 0 ] && [ "$failed" -eq 0 ]; then
    pass_suites=$((pass_suites + 1))
    echo "###SUITE-END [$i/$total] $name PASS ($passed passed) $(date -u +%H:%M:%S)"
  else
    fail_suites=$((fail_suites + 1)); fail_names="$fail_names $name"
    echo "###SUITE-END [$i/$total] $name FAIL ($passed passed, $failed failed, rc=$rc) $(date -u +%H:%M:%S)"
  fi
done

echo "###RUN-DONE suites_pass=$pass_suites suites_fail=$fail_suites failed:[$fail_names ] $(date -u +%H:%M:%S)"
[ "$fail_suites" -eq 0 ]
