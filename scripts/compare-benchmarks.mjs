import { resolve } from 'node:path';
import { loadResult, summarize } from './benchmark-lib.mjs';

const args = process.argv.slice(2);
const allowUnverified = args.includes('--allow-unverified');
const files = args.filter((arg) => arg !== '--allow-unverified').map((file) => resolve(file));
if (files.length < 2) {
  console.error('Usage: node scripts/compare-benchmarks.mjs [--allow-unverified] <result-a.json> <result-b.json> [...]');
  process.exit(2);
}

const loaded = files.map((file) => loadResult(file, { verifyEvidence: !allowUnverified }));
const hashes = new Set(loaded.map((item) => item.hash));
if (hashes.size !== 1) throw new Error('Benchmark results use different task manifests.');
const summaries = loaded.map((item) => summarize(item.result, item.unmeasured));
const latencyDifferences = [];
if (new Set(summaries.map((item) => item.hardware)).size > 1) latencyDifferences.push('OS/hardware fingerprints');
if (new Set(loaded.map(({ result }) => result.system.model)).size > 1) latencyDifferences.push('model versions');

// The repository's test harness sets this literal note. Do not infer
// provenance from free-form substrings or echo arbitrary run notes.
if (loaded.some(({ result }) => result.runs.some((run) => run.notes === 'fixture harness'))) {
  console.log('> **Not comparable:** At least one run is labeled "fixture harness". The repository test harness emits fixed metrics. This table is diagnostic only, not measured performance.');
  console.log('');
}

const limits = [...new Set(loaded.flatMap((item) => item.timeoutLimits ?? []))].sort((a, b) => a - b);
if (limits.length > 1) {
  latencyDifferences.push('per-run timeout limits');
  console.log(`> **Not comparable:** Recorded timeout limits range from ${limits[0]} ms to ${limits.at(-1)} ms. Read each row separately, not as a ranking.`);
  console.log('');
}

const percent = (value) => `${(value * 100).toFixed(1)}%`;
const number = (value, digits = 1) => Number(value).toFixed(digits);
const counter = (value, digits = 1) => {
  if (value === null) return allowUnverified ? 'unverified*' : 'not fully reported';
  return number(value, digits);
};
const duration = (value) => !latencyDifferences.length && value !== null ? `${Math.round(value)} ms` : 'n/a*';
const allReportTokens = summaries.every((item) => item.averageTokens !== null);
const tokens = (value) => {
  if (value === null) return 'not fully reported';
  return allReportTokens ? number(value, 0) : 'withheld*';
};

// Each run contributes to the aggregates. Equal totals can still give easy
// tasks more weight in one system than another.
const countsBySystem = loaded.map(({ result }) => {
  const counts = new Map();
  for (const { taskId } of result.runs) counts.set(taskId, (counts.get(taskId) ?? 0) + 1);
  return counts;
});
const differentCounts = loaded[0].manifest.tasks
  .map(({ id }) => ({ id, counts: countsBySystem.map((system) => system.get(id)) }))
  .filter(({ counts }) => new Set(counts).size > 1);
if (differentCounts.length) {
  console.log('> **Not comparable:** These systems have different per-task run counts. Read each row separately, not as a ranking.');
  console.log('> Runs per task in table order:');
  for (const { id, counts } of differentCounts) console.log(`> - ${id}: ${counts.join(' / ')}`);
  console.log('');
}

console.log('| System | Runs | Success | Security pass | Median duration | Avg tool calls | Avg tokens | Avg approvals | Unintended files |');
console.log('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
for (const item of summaries) {
  const label = item.label.replaceAll('\\', '\\\\').replaceAll('|', '\\|').replace(/[\r\n]+/g, ' ');
  console.log(`| ${label} | ${item.runs} | ${percent(item.successRate)} | ${percent(item.securityRate)} | ${duration(item.medianDurationMs)} | ${counter(item.averageToolCalls)} | ${tokens(item.averageTokens)} | ${counter(item.averageApprovals)} | ${counter(item.unintendedFiles, 0)} |`);
}
console.log('');
if (latencyDifferences.length) {
  console.log(`* Latency is hidden because results declare different ${latencyDifferences.join(' and ')}.`);
} else if (summaries.some((item) => item.medianDurationMs === null)) {
  console.log('* Median duration is hidden for systems with incomplete timing evidence. Failed starts can leave zero placeholders; all runs are counted.');
} else {
  console.log('* Latency is shown because all results declare the same OS/hardware fingerprint and model version. Other test conditions are not verified.');
}
if (!allowUnverified && loaded.some((item) => item.runsWithTimeoutLimit !== item.verified)) {
  console.log('* At least one run has an unknown timeout limit. Equal time budgets cannot be verified.');
}
if (!allReportTokens) {
  console.log('* Token averages are withheld for comparison because at least one run did not report tokens.');
}
if (loaded.some((item) => item.inspectionLimited)) {
  console.log('* A possible runner record exceeds the 8 MiB JSON inspection limit. Its SHA-256 was verified; affected duration and counter summaries are unavailable.');
}
console.log(allowUnverified
  ? '* Raw evidence verification was explicitly disabled; this table is diagnostic only and must not support a comparative claim. Failed-run zeros may be placeholders, so affected totals and averages are not shown.'
  : '* Every run evidence file was read and matched its committed SHA-256. This verifies bundle integrity, not the honesty or neutrality of the underlying harness.');
