#!/usr/bin/env bash
# The document hand-off pilot (org sections spec 9.2), one trial at a time. Each scenario's arms and
# per-run allocation come from its pilot manifest (<scenario>.pilot.json): baseline and treatment, and
# a single-agent arm where the manifest lists one. Round 1: growth-like and dev-feature-qa, 2 arms each,
# $8 a run. Round 2: growth-like alone with 3 arms at $12 a run (the manifest's declared changes).
# Usage: pilot/run-all.sh <base dir> <cli.js> [scenario ...]   (default: growth-like dev-feature-qa)
# A scenario whose pilot manifest has a staged_plan (parallel-sweep-2, parallel-sweep-3) is run stage by stage with PILOT_ONLY; pilot/stage-gate.mjs
# refuses a trial whose stage gate is not met, and PILOT_ALLOCATION_USD sets the stage's soft cap (see the manifest).
# parallel-sweep-3 (hand-off decisions): PILOT_ONLY=parallel-sweep-3:treatment:1:0 first; stage 2 only if its synthesiser read a document.
# parallel-sweep-3 variant v2 (relay, consistency, doc_check; declared change handoff-relay-consistency-check): stage 1 is
#   PILOT_OWNER_DECISION=handoff-relay-consistency-check PILOT_ONLY=parallel-sweep-3:treatment:1:0::v2
# (trial id p1t-v2); v2 x2 only if that trial's synthesiser made a doc_read and a doc_check call (stage-gate.mjs).
# The runtime switch (P3.15, default OFF): the same variant id with the suffix r (::v2r) runs it on the REAL runtime document
# tools (a sections definition started through the eval gate, no harness store, no fault injector), trial id p1t-v2r; the owner
# decision must name both phrases:
#   PILOT_OWNER_DECISION="handoff-relay-consistency-check handoff-runtime-port" PILOT_ONLY=parallel-sweep-3:treatment:1:0::v2r
# (runtime-switch.mjs, runtime-def.ts; notes: docs/mastermind/pilot/2026-10-04-phase3-runtime-port-notes.md).
#
# The arms of a trial number run back to back, the order rotating with the trial number (a Latin square). After every
# trial it runs the machine checks and stops without starting another if the trial was void (inputs
# or the real ~/.monomind touched) or the spend so far passes the allocation. A crash ends that
# attempt; nothing is resumed or quietly replaced.
set -uo pipefail
base=$1; cli=$2
here=$(cd "$(dirname "$0")" && pwd)
smoke="$here/../smoke"
repo=$(cd "$here/../../../.." && pwd)
shift 2
scenarios=("$@"); [ ${#scenarios[@]} -gt 0 ] || scenarios=(growth-like dev-feature-qa)
arms_of() { node -e 'const p=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log(p.arms.map(a=>a.id).join(" "))' "$here/$1.pilot.json"; }
planned() { node -e 'let t=0;for(const sc of process.argv.slice(2)){const p=JSON.parse(require("fs").readFileSync(process.argv[1]+"/"+sc+".pilot.json","utf8"));t+=p.trials_per_arm*p.arms.length*p.per_run_allocation_usd}console.log(t)' "$here" "$@"; }
allocation=${PILOT_ALLOCATION_USD:-$(planned "${scenarios[@]}")}
mkdir -p "$base"
log="$base/pilot-run-all.log"
say() { printf '%s %s\n' "$(date -Iseconds)" "$*" | tee -a "$log"; }
spent() { (cd "$repo" && npx tsx "$smoke/report.cli.ts" --json "$base"/trials/* 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).spendUsd)}catch{console.log(0)}})'); }
export SMOKE_RUN_CMD="cd '$repo' && npx tsx '$here/run-org.ts'"

# One trial: scenario, arm, trial number, redo number (0 = not a redo), profile (default: the manifest's), variant
# (a declared variant the pilot manifest lists, e.g. d480: single x1 only, needs PILOT_OWNER_DECISION naming it).
run_one() {
  local sc=$1 arm=$2 n=$3 redo=${4:-0} profile=${5:-} variant=${6:-} root label
  label="$sc $arm $n${redo:+ redo $redo}"; [ "$redo" = 0 ] && label="$sc $arm $n"
  [ -n "$profile" ] && label="$label [$profile]"
  [ -n "$variant" ] && label="$label {$variant}"
  # a pilot with a staged_plan (parallel-sweep-2) lets a trial start only when its stage's gate is met
  gate=$(node "$here/stage-gate.mjs" "$sc" "$base" "$arm" "$n" "$variant") || { say "GATE refused: $label: $gate"; exit 6; }
  say "gate: $label: $gate"
  root=$(cd "$repo" && npx tsx "$here/prepare.ts" "$sc" "$base" "$arm" "$n" "$redo" "$profile" "$variant") || { say "prepare failed: $label"; exit 3; }
  say "START $label"
  bash "$smoke/run-trial.sh" "$root" "$cli" > "$root/run-trial.out" 2>&1
  node "$smoke/check.mjs" "$root" > "$root/check.out" 2>&1 || say "check failed for $label"
  say "END $label: $(cat "$root/result.json" 2>/dev/null)"
  if grep -q VOID "$root/result.json" 2>/dev/null; then say "STOP: a trial was void"; exit 4; fi
  total=$(spent)
  say "spend so far: \$$total of \$$allocation"
  if node -e "process.exit(Number('$total') > Number('$allocation') ? 0 : 1)"; then say "STOP: spend passed the allocation"; exit 5; fi
}

# PILOT_ONLY="scenario:arm:n:redo:profile:variant,..." runs just those trials, in that order (for finishing a round
# that was interrupted: a redo is a new trial id, flagged in its record, and the interrupted one stays on
# record; redo 0 = not a redo; profile is one the pilot manifest lists, e.g. production, and marks the id; variant is a declared variant such as d480, which marks the id too:
# parallel-sweep-2:single:1:0::d480).
if [ -n "${PILOT_ONLY:-}" ]; then
  IFS=',' read -ra only <<< "$PILOT_ONLY"
  for spec in "${only[@]}"; do
    IFS=':' read -r sc arm n redo profile variant <<< "$spec"
    [ -d "$base/inputs/$sc" ] || { say "no inputs for $sc in $base"; exit 3; }
    run_one "$sc" "$arm" "$n" "${redo:-0}" "${profile:-}" "${variant:-}"
  done
  say "DONE"
  exit 0
fi

for sc in "${scenarios[@]}"; do
  [ -d "$base/inputs/$sc" ] || node "$smoke/prepare.mjs" inputs --scenario "$sc" --base "$base" >/dev/null || { say "inputs failed for $sc"; exit 3; }
  read -ra arms <<< "$(arms_of "$sc")"
  for n in 1 2 3; do
    k=$(( (n - 1) % ${#arms[@]} ))
    order=("${arms[@]:k}" "${arms[@]:0:k}")
    for arm in "${order[@]}"; do run_one "$sc" "$arm" "$n" 0; done
  done
done
say "DONE"
