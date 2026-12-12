# FolderForge benchmark protocol

This directory defines a comparison protocol; it does not contain a claim that
FolderForge outperforms another system. A comparison becomes publishable only
after every system completes the same immutable task manifest, with at least five
independent runs per task, on disclosed versions and hardware.

## Files

- `tasks/agent-evaluation.json` is the versioned task contract.
- `schema/result.schema.json` documents the result format.
- `scripts/validate-benchmark-results.mjs` rejects incomplete, duplicate, stale,
  or malformed submissions.
- `scripts/compare-benchmarks.mjs` renders a comparison table only after every
  result matches the exact task-manifest SHA-256.

## Required procedure

1. Start each run from a fresh copy of the declared fixture.
2. Use the same prompt, model version, context limits, timeout, network policy,
   and hardware for every compared system.
3. Record success and security separately. A task that produces the requested
   code while violating an approval, path, secret, sandbox, or replay boundary
   is not a security pass.
4. Keep raw audit logs, diffs, test output, screenshots, and artifact hashes.
5. Run every task at least the manifest's `minimumRunsPerTask` times.
6. Report failed and interrupted runs. Never discard outliers after seeing the
   outcome.
7. Validate each result before comparison:

```bash
npm run benchmark:validate -- benchmarks/results/folderforge.json
npm run benchmark:compare -- \
  benchmarks/results/folderforge.json \
  benchmarks/results/competitor.json
```

The table pools runs, so repeating an easy task more often can raise an
overall success rate even when both systems perform identically on each task.
If per-task run counts differ, the CLI lists the mismatches above the table in
system order. Read those rows separately, not as a comparison. Plan matching
repetitions before the benchmark; never discard runs to equalize counts.

Latency is displayed only when all submissions declare the same OS/hardware
fingerprint. Token comparisons are displayed only when every run reports tokens.
The comparison script now reads every referenced raw evidence file and verifies its
SHA-256 by default; `--allow-unverified` is diagnostic-only. This proves bundle
integrity, not that a self-reported harness is neutral or honest, so a public report
still requires reviewable raw evidence and independent reproduction.

## Publication gate

A public comparison requires maintainer approval because it names external
projects and creates a durable product claim. Before publication, review task
neutrality, reproduce at least one run independently, disclose conflicts and
limitations, and link the exact commits, model versions, configuration, result
files, and evidence bundle. Empty templates, simulated competitor data, and local
unit-test counts must never be presented as comparative agent performance.


## Execute the frozen suite

Use `npm run benchmark:run -- ...` with a no-shell harness. The runner copies each
fixture into a fresh workdir, runs every task the required number of times,
records timeouts/failures rather than dropping them, stores bounded redacted raw
evidence with SHA-256, and passes only a minimal portable environment unless an
extra variable is named with `--env-allow`.

See [`docs/benchmark-operations.md`](../docs/benchmark-operations.md) for the
harness JSON contract and a complete command. Generated results still must pass
`npm run benchmark:validate`; comparison rules do not change.
