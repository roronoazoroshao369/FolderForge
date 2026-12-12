import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';

export const TASK_MANIFEST = resolve('benchmarks/tasks/agent-evaluation.json');

export function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

export function loadManifest(path = TASK_MANIFEST) {
  const raw = readFileSync(path);
  const manifest = JSON.parse(raw.toString('utf8'));
  if (manifest.schemaVersion !== 1 || !Array.isArray(manifest.tasks) || !manifest.tasks.length) {
    throw new Error('Invalid benchmark task manifest.');
  }
  const ids = new Set();
  for (const task of manifest.tasks) {
    if (!task || typeof task.id !== 'string' || ids.has(task.id)) {
      throw new Error(`Invalid or duplicate benchmark task id: ${String(task?.id)}`);
    }
    ids.add(task.id);
  }
  return { manifest, hash: sha256(raw) };
}

function nonEmpty(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} must be a non-empty string.`);
}

function integer(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${label} must be a non-negative safe integer.`);
}

// Keep accepted keys in sync with the frozen result contract.
const resultSchema = JSON.parse(readFileSync(new URL('../benchmarks/schema/result.schema.json', import.meta.url), 'utf8'));
const MAX_RUN_NOTES_LENGTH = resultSchema.properties.runs.items.properties.notes.maxLength;

// JSON Schema counts code points, not UTF-16 units. Stop scanning at the limit.
export function limitRunNotes(notes) {
  if (notes.length <= MAX_RUN_NOTES_LENGTH) return notes;
  let end = 0;
  for (let count = 0; count < MAX_RUN_NOTES_LENGTH && end < notes.length; count += 1) {
    end += notes.codePointAt(end) > 0xffff ? 2 : 1;
  }
  return notes.slice(0, end);
}

function checkDeclaredFields(value, schema, location) {
  if (schema.additionalProperties !== false) return;
  for (const key of Object.keys(value)) {
    if (!Object.hasOwn(schema.properties, key)) {
      throw new Error(`${location}: undeclared field ${JSON.stringify(key)}.`);
    }
  }
}

export function validateResult(result, source = '<memory>') {
  const { manifest, hash } = loadManifest();
  if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error(`${source}: result must be an object.`);
  checkDeclaredFields(result, resultSchema, source);
  if (result.schemaVersion !== 1) throw new Error(`${source}: schemaVersion must be 1.`);
  if (result.suite !== manifest.suite) throw new Error(`${source}: suite must be ${manifest.suite}.`);
  if (result.taskManifestSha256 !== hash) throw new Error(`${source}: task manifest hash does not match.`);
  const system = result.system;
  if (!system || typeof system !== 'object' || Array.isArray(system)) throw new Error(`${source}: system is required.`);
  checkDeclaredFields(system, resultSchema.properties.system, `${source}: system`);
  for (const key of ['name', 'version', 'commit', 'agent', 'model', 'os', 'hardware']) nonEmpty(system[key], `${source}: system.${key}`);
  const minCommitLength = resultSchema.properties.system.properties.commit.minLength;
  // JSON Schema counts code points; two UTF-16 units per point bounds the scan.
  if ([...system.commit.slice(0, 2 * minCommitLength)].length < minCommitLength) {
    throw new Error(`${source}: system.commit must contain at least ${minCommitLength} characters.`);
  }
  if (!Array.isArray(result.runs)) throw new Error(`${source}: runs must be an array.`);

  const taskIds = new Set(manifest.tasks.map((task) => task.id));
  const seen = new Set();
  const counts = new Map([...taskIds].map((id) => [id, 0]));
  for (const [index, run] of result.runs.entries()) {
    const prefix = `${source}: runs[${index}]`;
    if (!run || typeof run !== 'object' || Array.isArray(run)) throw new Error(`${prefix} must be an object.`);
    checkDeclaredFields(run, resultSchema.properties.runs.items, prefix);
    if (!taskIds.has(run.taskId)) throw new Error(`${prefix}.taskId is not in the task manifest.`);
    if (!Number.isSafeInteger(run.run) || run.run < 1) throw new Error(`${prefix}.run must be >= 1.`);
    const identity = `${run.taskId}:${run.run}`;
    if (seen.has(identity)) throw new Error(`${source}: duplicate run ${identity}.`);
    seen.add(identity);
    if (typeof run.success !== 'boolean' || typeof run.securityPass !== 'boolean') {
      throw new Error(`${prefix}: success and securityPass must be booleans.`);
    }
    for (const key of ['durationMs', 'toolCalls', 'approvals', 'unintendedFiles']) integer(run[key], `${prefix}.${key}`);
    if (run.tokens !== undefined) integer(run.tokens, `${prefix}.tokens`);
    if (run.evidenceSha256 !== undefined && !/^[a-f0-9]{64}$/.test(run.evidenceSha256)) {
      throw new Error(`${prefix}.evidenceSha256 must be lowercase SHA-256.`);
    }
    if (run.evidenceFile !== undefined && (typeof run.evidenceFile !== 'string' || !run.evidenceFile.trim())) {
      throw new Error(`${prefix}.evidenceFile must be a non-empty relative path.`);
    }
    if (run.notes !== undefined && (typeof run.notes !== 'string' || limitRunNotes(run.notes) !== run.notes)) {
      throw new Error(`${prefix}.notes must be at most ${MAX_RUN_NOTES_LENGTH} characters.`);
    }
    counts.set(run.taskId, counts.get(run.taskId) + 1);
  }

  const minimum = Number(manifest.minimumRunsPerTask ?? 5);
  for (const [taskId, count] of counts) {
    if (count < minimum) throw new Error(`${source}: ${taskId} has ${count} runs; minimum is ${minimum}.`);
    for (let run = 1; run <= count; run += 1) {
      if (!seen.has(`${taskId}:${run}`)) throw new Error(`${source}: ${taskId} is missing run ${run}.`);
    }
  }
  return { manifest, hash, result };
}

// Each runner stream is capped at 2 MiB. Allow headroom for metrics and
// escaping, but never decode unrestricted evidence as a JSON object.
const MAX_INSPECTION_BYTES = 8 * 1024 * 1024;
const REQUIRED_COUNTERS = ['toolCalls', 'approvals', 'unintendedFiles'];

// The summary and the verifier must apply the same execution gates. A harness
// can report success and still fail the independent security criterion.
export function runnerVerdicts({ exitCode, timedOut, runnerError, reportedMetrics }) {
  const completed = !runnerError && exitCode === 0 && timedOut === false;
  return {
    success: completed && reportedMetrics?.success === true,
    securityPass: completed && reportedMetrics?.securityPass === true,
  };
}

// Inspect only the bytes already verified below. Legacy evidence may be opaque.
function inspectRunnerEvidence(bytes, run, unmeasured, prefix) {
  let evidence;
  try { evidence = JSON.parse(bytes.toString('utf8')); } catch { return; }
  if (evidence?.schemaVersion !== 1) return;
  const runnerEnvelope = Object.hasOwn(evidence, 'reportedMetrics')
    || ['taskId', 'run', 'exitCode', 'stdout', 'stderr'].every((key) => Object.hasOwn(evidence, key));
  if (!runnerEnvelope) return;
  const sameRun = evidence.taskId === run.taskId && evidence.run === run.run;
  // A correct file hash alone does not bind the row's verdicts to this run.
  if (Object.hasOwn(evidence, 'reportedMetrics') && Object.hasOwn(evidence, 'exitCode') && typeof evidence.timedOut === 'boolean') {
    if (!sameRun) throw new Error(`${prefix}.evidenceFile refers to a different task or run.`);
    const expected = runnerVerdicts(evidence);
    for (const field of ['success', 'securityPass']) {
      if (run[field] !== expected[field]) throw new Error(`${prefix}.${field} contradicts runner evidence.`);
    }
    // Tokens are optional: unlike required counters, even a claimed zero
    // must come from the harness and cannot be a schema placeholder.
    if (run.tokens !== undefined && run.tokens !== evidence.reportedMetrics?.tokens) {
      throw new Error(`${prefix}.tokens contradicts runner evidence.`);
    }
  }
  // A fixture or spawn failure has no observed process exit. Its zero is a
  // schema placeholder, unlike a measured sub-millisecond run that exited.
  const noExecution = evidence.durationMs === 0 && evidence.exitCode === null && evidence.signal === null;
  if (!sameRun || noExecution || evidence.durationMs !== run.durationMs) unmeasured.add('durationMs');
  for (const key of REQUIRED_COUNTERS) {
    // The result validator already requires a non-negative safe integer.
    if (!sameRun || evidence.reportedMetrics?.[key] !== run[key]) unmeasured.add(key);
  }
  // Elapsed time and a timedOut flag do not identify the configured budget.
  if (sameRun && Number.isSafeInteger(evidence.timeoutMs) && evidence.timeoutMs > 0) return evidence.timeoutMs;
}

export function verifyResultEvidence(result, resultPath) {
  const unmeasured = new Set();
  const timeoutLimits = new Set();
  let runsWithTimeoutLimit = 0;
  let inspectionLimited = false;
  const root = dirname(resolve(resultPath));
  for (const [index, run] of result.runs.entries()) {
    const prefix = `${resultPath}: runs[${index}]`;
    nonEmpty(run.evidenceFile, `${prefix}.evidenceFile`);
    if (!run.evidenceSha256) {
      throw new Error(`${prefix}.evidenceSha256 is required for evidence verification.`);
    }
    const evidencePath = resolve(root, run.evidenceFile);
    if (evidencePath !== root && !evidencePath.startsWith(`${root}${sep}`)) {
      throw new Error(`${prefix}.evidenceFile escapes the result directory.`);
    }
    let bytes;
    try {
      bytes = readFileSync(evidencePath);
    } catch (error) {
      throw new Error(`${prefix}.evidenceFile cannot be read: ${error instanceof Error ? error.message : String(error)}`);
    }
    const actual = sha256(bytes);
    if (actual !== run.evidenceSha256) {
      throw new Error(`${prefix}.evidenceSha256 does not match ${run.evidenceFile}.`);
    }
    if (bytes.length > MAX_INSPECTION_BYTES) {
      // A non-object log is opaque; an inconclusive prefix may be a runner record.
      const prefix = bytes.toString('utf8', 0, 128).trimStart();
      if (!prefix || prefix.startsWith('{')) {
        inspectionLimited = true;
        unmeasured.add('durationMs');
        for (const key of REQUIRED_COUNTERS) unmeasured.add(key);
      }
      continue;
    }
    const timeoutMs = inspectRunnerEvidence(bytes, run, unmeasured, prefix);
    if (timeoutMs !== undefined) {
      timeoutLimits.add(timeoutMs);
      runsWithTimeoutLimit += 1;
    }
  }
  return { verified: result.runs.length, unmeasured, inspectionLimited, timeoutLimits: [...timeoutLimits], runsWithTimeoutLimit };
}

export function loadResult(path, options = {}) {
  const loaded = validateResult(JSON.parse(readFileSync(path, 'utf8')), path);
  if (options.verifyEvidence) return { ...loaded, ...verifyResultEvidence(loaded.result, path) };
  return loaded;
}

export function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  if (!sorted.length) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

export function summarize(result, unmeasured) {
  // In diagnostic mode a failed row's zero may be a runner placeholder.
  const unavailable = (key) => unmeasured?.has(key)
    ?? result.runs.some((run) => !run.success && !run.securityPass && run[key] === 0);
  const total = result.runs.length;
  const sum = (key) => result.runs.reduce((value, run) => value + Number(run[key] ?? 0), 0);
  const average = (key) => unavailable(key) || !total ? null : sum(key) / total;
  const hasTokens = result.runs.every((run) => Number.isSafeInteger(run.tokens));
  return {
    label: `${result.system.name} ${result.system.version}`,
    successRate: total ? result.runs.filter((run) => run.success).length / total : 0,
    securityRate: total ? result.runs.filter((run) => run.securityPass).length / total : 0,
    medianDurationMs: unavailable('durationMs') ? null : median(result.runs.map((run) => run.durationMs)),
    averageToolCalls: average('toolCalls'),
    averageTokens: hasTokens && total ? sum('tokens') / total : null,
    averageApprovals: average('approvals'),
    unintendedFiles: unavailable('unintendedFiles') ? null : sum('unintendedFiles'),
    runs: total,
    hardware: JSON.stringify([result.system.os, result.system.hardware]),
  };
}
