import { execa } from 'execa';
import { defineTool } from './registry.js';
import type { ToolDefinition } from '../core/types.js';
import { SHELL_EXEC_OUTPUT_SCHEMA } from './output-schemas.js';
import { shellCommandArgs, shellSpawnOptions } from '../core/shell.js';
import { armTreeKillTimeout } from '../core/process-tree.js';
import { buildSandboxedShellLaunch, removeSandboxContainer } from '../sandbox/launcher.js';
import type { ChildProcess } from 'node:child_process';

export function terminalTools(): ToolDefinition[] {
  return [
    defineTool({
      name: 'shell_exec',
      description: 'Run a single shell command in the workspace with timeout, blocklist, and output limits.',
      group: 'terminal',
      mutates: true,
      inputSchema: {
        type: 'object',
        properties: {
          command: { type: 'string' },
          cwd: { type: 'string' },
          timeoutMs: { type: 'number' },
        },
        required: ['command'],
      },
      outputSchema: SHELL_EXEC_OUTPUT_SCHEMA,
      handler: async (args, ctx) => {
        const command = String(args.command);
        const cls = ctx.container.policy.command.classify(command);
        const effectiveRisk = cls.risk === 'CRITICAL' ? 'CRITICAL' : 'HIGH';
        if (cls.blockedReason) {
          return { ok: false, error: `Blocked destructive command: ${cls.blockedReason}` };
        }
        const cwd = args.cwd
          ? ctx.container.policy.path.resolveSafe(String(args.cwd), ctx.projectRoot)
          : ctx.projectRoot;
        const timeout = Number(args.timeoutMs ?? ctx.config.terminal.defaultTimeoutMs);
        const maxBytes = ctx.config.terminal.maxOutputBytes;

        const started = Date.now();
        try {
          const launch = buildSandboxedShellLaunch(
            ctx.config.terminal.sandbox,
            ctx.config.terminal.shell,
            ctx.projectRoot,
            cwd,
            command,
          );
          const processMode = launch.sandboxMode === 'process';
          const child = execa(
            launch.command,
            processMode ? shellCommandArgs(ctx.config.terminal.shell, command) : launch.args,
            {
              cwd: launch.cwd,
              reject: false,
              all: false,
              maxBuffer: maxBytes * 4,
              // Detached on POSIX so a timeout can reap the whole process
              // group, not just the direct shell child (proposal 008).
              ...(process.platform !== 'win32' ? { detached: true as const } : {}),
              ...(processMode ? shellSpawnOptions(ctx.config.terminal.shell) : {}),
            }
          );
          // A natural timeout must reap the whole tree: execa's own timeout
          // only reaches the direct shell child, leaving orphaned grandchildren
          // holding the stdio pipes and hanging this await past the budget.
          const treeTimeout = armTreeKillTimeout(child as unknown as ChildProcess, timeout);
          const sub = await child.finally(() => treeTimeout.dispose());
          // Killing the `docker run` client leaves the container running (R11).
          if (launch.containerName && (treeTimeout.timedOut || sub.exitCode === undefined)) {
            await removeSandboxContainer(launch.sandboxMode, launch.containerName);
          }
          const rawStdout = typeof sub.stdout === 'string' ? sub.stdout : '';
          const rawStderr = typeof sub.stderr === 'string' ? sub.stderr : '';
          const resultMeta = sub as unknown as {
            isMaxBuffer?: boolean;
            code?: string;
            shortMessage?: string;
          };
          const maxBufferHit =
            resultMeta.isMaxBuffer === true ||
            resultMeta.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ||
            /maxBuffer/i.test(resultMeta.shortMessage ?? '');
          const truncated = maxBufferHit || rawStdout.length > maxBytes || rawStderr.length > maxBytes;
          const redact = (s: string) =>
            ctx.container.policy.secret.redact(s.slice(0, maxBytes));
          const data = {
            // execa reports `undefined` when the child is terminated by a signal
            // (e.g. SIGTERM/SIGKILL) rather than exiting normally. The declared
            // output schema requires `exitCode`, and an undefined value is dropped
            // during JSON serialization, which made structuredContent fail client
            // side validation. Normalize to null, which the schema permits.
            exitCode: sub.exitCode ?? null,
            stdout: redact(rawStdout),
            stderr: redact(rawStderr),
            durationMs: Date.now() - started,
            risk: effectiveRisk,
            ...(truncated ? { truncated: true } : {}),
          };
          if (sub.exitCode === 0) return { ok: true, data };

          const notStarted =
            sub.failed &&
            sub.exitCode === undefined &&
            sub.signal === undefined &&
            !treeTimeout.timedOut;
          if (notStarted) {
            const diagnostic = redact(sub.shortMessage || sub.stderr || 'execution runtime unavailable');
            return {
              ok: false,
              execution: 'not_started',
              error: `Command was not started: ${diagnostic}`,
              data,
            };
          }
          if (treeTimeout.timedOut) {
            return {
              ok: false,
              execution: 'failed',
              error: `Command timed out after ${timeout}ms.`,
              data,
            };
          }
          if (sub.exitCode !== undefined) {
            return {
              ok: false,
              execution: 'failed',
              error: `Command exited with code ${sub.exitCode}.`,
              data,
            };
          }
          if (sub.signal !== undefined) {
            return {
              ok: false,
              execution: 'failed',
              error: `Command failed after starting (signal ${sub.signal}).`,
              data,
            };
          }
          return {
            ok: false,
            execution: 'outcome_uncertain',
            error: 'Command outcome is uncertain after execution started. Do not retry automatically.',
            data,
          };
        } catch (err) {
          const message = String(err);
          if (/maxBuffer|ERR_CHILD_PROCESS_STDIO_MAXBUFFER/i.test(message)) {
            const partial = err as { stdout?: unknown; stderr?: unknown; exitCode?: number };
            const redact = (s: unknown) =>
              ctx.container.policy.secret.redact((typeof s === 'string' ? s : '').slice(0, maxBytes));
            return {
              ok: false,
              execution: 'failed',
              error: `Command output exceeded maxBuffer (${maxBytes * 4} bytes). Use process_start + process_tail for large streams.`,
              data: {
                exitCode: typeof partial.exitCode === 'number' ? partial.exitCode : null,
                stdout: redact(partial.stdout),
                stderr: redact(partial.stderr),
                durationMs: Date.now() - started,
                risk: effectiveRisk,
                truncated: true,
              },
            };
          }
          return { ok: false, error: `Execution failed: ${message}` };
        }
      },
    }),
  ];
}
