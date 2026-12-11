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
const summaries = loaded.map((item) => summarize(item.result));
const latencyDifferences = [];
if (new Set(summaries.map((item) => item.hardware)).size > 1) latencyDifferences.push('OS/hardware fingerprints');
if (new Set(loaded.map(({ result }) => result.system.model)).size > 1) latencyDifferences.push('model versions');

const percent = (value) => `${(value * 100).toFixed(1)}%`;
const number = (value, digits = 1) => Number(value).toFixed(digits);
const duration = (value) => !latencyDifferences.length && value !== null ? `${Math.round(value)} ms` : 'n/a*';
const allReportTokens = summaries.every((item) => item.averageTokens !== null);
const tokens = (value) => {
  if (value === null) return 'not fully reported';
  return allReportTokens ? number(value, 0) : 'withheld*';
};

console.log('| System | Runs | Success | Security pass | Median duration | Avg tool calls | Avg tokens | Avg approvals | Unintended files |');
console.log('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
for (const item of summaries) {
  const label = item.label.replaceAll('\\', '\\\\').replaceAll('|', '\\|').replace(/[\r\n]+/g, ' ');
  console.log(`| ${label} | ${item.runs} | ${percent(item.successRate)} | ${percent(item.securityRate)} | ${duration(item.medianDurationMs)} | ${number(item.averageToolCalls)} | ${tokens(item.averageTokens)} | ${number(item.averageApprovals)} | ${item.unintendedFiles} |`);
}
console.log('');
console.log(latencyDifferences.length
  ? `* Latency is hidden because results declare different ${latencyDifferences.join(' and ')}.`
  : '* Latency is shown because all results declare the same OS/hardware fingerprint and model version. Other test conditions are not verified.');
if (!allReportTokens) {
  console.log('* Token averages are withheld for comparison because at least one run did not report tokens.');
}
console.log(allowUnverified
  ? '* Raw evidence verification was explicitly disabled; this table is diagnostic only and must not support a comparative claim.'
  : '* Every run evidence file was read and matched its committed SHA-256. This verifies bundle integrity, not the honesty or neutrality of the underlying harness.');
