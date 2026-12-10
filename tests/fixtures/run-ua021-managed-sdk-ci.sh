#!/bin/bash
# Source only until the dedicated native test and a disposable, loopback-only
# CI launcher are audited together. Invoke with bash and the checksum-verified
# engine extracted by the branch-only workflow. Never use a developer machine.
# The trusted outer launcher must env -i BEFORE starting /bin/bash: exclude
# BASH_ENV/ENV and shell-startup hooks, set a pinned clean PATH and utilities,
# and supply a private writable temporary volume, never the raw runner temp.
set -euo pipefail
die() { printf 'UA-021 managed CI: %s\n' "$1" >&2; exit 1; }
# EUID is Bash's readonly numeric effective UID, not caller-provided metadata.
[[ $EUID =~ ^[1-9][0-9]*$ ]] || die 'requires a non-root effective UID'
umask 077

# CI metadata narrows accidental invocation; these strings are not a sandbox.
repo='roronoazoroshao/FolderForge'
ref='refs/heads/validation/dot-ua021-native-20261209'
[[ ${GITHUB_ACTIONS:-} == true && ${GITHUB_EVENT_NAME:-} == push &&
   ${GITHUB_REPOSITORY:-} == "$repo" && ${GITHUB_REF:-} == "$ref" &&
   ${GITHUB_WORKFLOW_REF:-} == "$repo/.github/workflows/dot-ua021-native-validation.yml@$ref" &&
   ${RUNNER_ENVIRONMENT:-} == github-hosted && ${RUNNER_OS:-} == Linux ]] ||
  die 'requires the designated hosted push workflow'
[[ $# == 1 && $1 == /* && -f $1 && ! -L $1 && -O $1 && -x $1 ]] ||
  die 'expected the verified private engine as a single absolute argument'
[[ ${RUNNER_TEMP:-} == /* && ${GITHUB_WORKSPACE:-} == /* ]] || die 'missing hosted paths'
temp=$(/usr/bin/realpath -e -- "$RUNNER_TEMP")
workspace=$(/usr/bin/realpath -e -- "$GITHUB_WORKSPACE")
godot=$(/usr/bin/realpath -e -- "$1")
[[ "$godot" == "$temp"/ua021-godot.????????/godot && "$godot" == "$1" &&
   $(/usr/bin/stat -c %a -- "$godot") == 700 ]] || die 'engine outside private workflow extraction'
[[ "$(pwd -P)" == "$workspace" ]] || die 'unexpected checkout directory'
[[ -f vitest.ua021-managed.config.ts && -f tests/integration/godot-managed-sdk-live.test.ts &&
   -f node_modules/vitest/vitest.mjs ]] || die 'missing managed test, config or locked Vitest'
for dotenv in .env .env.local .env.test .env.test.local; do
  [[ ! -e $dotenv && ! -L $dotenv ]] || die 'ambient Vite environment files are not allowed'
done
node=$(/usr/bin/realpath -e -- "$(type -P node)")
[[ "$node" =~ ^/opt/hostedtoolcache/node/22\.[0-9]+\.[0-9]+/x64/bin/node$ && -x $node ]] ||
  die 'expected absolute setup-node 22 on hosted x64'
testfile="$workspace/tests/integration/godot-managed-sdk-live.test.ts"
title='UA-021 managed SDK: captures native tile motion on the same owned Godot session'

# An allowlisted environment and X11 -nolisten tcp do not isolate IP traffic.
# Inspect only the current namespace's link metadata. No interfaces are changed,
# ports probed, or processes enumerated. Ordinary hosted VMs intentionally fail
# here until a separately reviewed launcher provisions an isolated namespace.
[[ -x /usr/sbin/ip ]] || die 'cannot verify network namespace'
names=$(/usr/sbin/ip -o link show | /usr/bin/awk -F ': ' '{print $2}')
# The netlink UP filter checks IFF_UP, not the textual operstate (lo can be UNKNOWN).
up=$(/usr/sbin/ip -o link show up | /usr/bin/awk -F ': ' '{print $2}')
[[ "$names" == lo && "$up" == lo ]] || die 'requires an up loopback-only network namespace'

root=$(/usr/bin/mktemp -d -- "$temp/ua021-managed.XXXXXXXX")
/usr/bin/install -d -m 0700 -- "$root"/{home,tmp,data,config,cache,runtime,state}
/usr/bin/install -m 0600 /dev/null "$root/Xauthority"
report="$root/results.json"
# On failure scratch stays private on this disposable VM until the job retires:
# do not remove state under a possibly undrained, detached managed child. Only
# the live fixture can identify its own supervisor and verify group retirement.
/usr/bin/env -i PATH=/usr/bin:/bin HOME="$root/home" TMPDIR="$root/tmp" \
  XDG_DATA_HOME="$root/data" XDG_CONFIG_HOME="$root/config" XDG_CACHE_HOME="$root/cache" \
  XDG_RUNTIME_DIR="$root/runtime" XDG_STATE_HOME="$root/state" LIBGL_ALWAYS_SOFTWARE=1 \
  FF_GODOT_VIEWPORT_MANAGED_SDK=1 FF_UA021_RUN_ROOT="$root" FOLDERFORGE_TEST_GODOT="$godot" \
  /usr/bin/xvfb-run --auto-servernum --auth-file="$root/Xauthority" \
  --server-args='-screen 0 640x480x24 -nolisten tcp' \
  "$node" "$workspace/node_modules/vitest/vitest.mjs" run --config "$workspace/vitest.ua021-managed.config.ts" \
  "$testfile" --maxWorkers=1 --no-file-parallelism --testNamePattern "^$title$" \
  --reporter=json --outputFile="$report"

# Check the fresh reporter file, not stdout, test counts alone or a synthetic
# receipt. An empty/skipped/duplicate target is never a native acceptance result.
/usr/bin/env -i PATH=/usr/bin:/bin HOME="$root/home" TMPDIR="$root/tmp" \
  "$node" --input-type=commonjs - "$report" "$testfile" "$title" "$root/native-retired" <<'CHECK_REPORT'
const fs = require('node:fs');
const path = require('node:path');
const [report, file, title, retired] = process.argv.slice(2);
const st = fs.lstatSync(report);
if (!st.isFile() || st.size < 2 || st.size > 1024 * 1024) throw Error('Invalid Vitest report');
const r = JSON.parse(fs.readFileSync(report, 'utf8'));
const suites = r.testResults;
if (r.success !== true || r.numFailedTests !== 0 || r.numFailedTestSuites !== 0 ||
    r.numPassedTests !== 1 || !Array.isArray(suites) || suites.length !== 1 ||
    suites[0].status !== 'passed' || path.resolve(suites[0].name) !== file ||
    !Array.isArray(suites[0].assertionResults)) throw Error('Wrong Vitest run or suite');
const targets = suites[0].assertionResults.filter(t => t.title === title);
if (targets.length !== 1 || targets[0].status !== 'passed' ||
    !Array.isArray(targets[0].ancestorTitles) || targets[0].ancestorTitles.length !== 0) {
  throw Error('Expected exactly one passed top-level managed SDK test');
}
// The audited test writes this marker only after the exact direct supervisor
// has exited and its original group is absent. Never infer retirement just
// from xvfb-run exiting or a transport-level SDK stop receipt.
const marker = fs.lstatSync(retired);
if (!marker.isFile() || marker.nlink !== 1 || marker.uid !== process.getuid() ||
    (marker.mode & 0o7777) !== 0o600) throw Error('Missing or unsafe native retirement evidence');
CHECK_REPORT
/usr/bin/rm -rf -- "$root"
