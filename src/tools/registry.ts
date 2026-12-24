import type {
  FolderForgeConfig,
  ToolDefinition,
  ToolResult,
  ToolCallControl,
  RiskLevel,
  ToolAnnotations,
  ToolAudience,
  ToolPrincipal,
  ToolCallClassification,
} from "../core/types.js";
import type { AuditLog } from "../audit/audit-log.js";
import type { PolicyEngine } from "../policy/policy-engine.js";
import { TOOL_RISK, RISK_ORDER } from "../policy/risk.js";
import {
  ApprovalRequiredError,
  AuditUnavailableError,
  PolicyDeniedError,
} from "../core/errors.js";
import { logger } from "../core/logger.js";
import { canonicalExistingPath } from "../core/path-identity.js";
import { projectPrincipalId } from "../core/principal.js";
import type { WorkspaceCapsuleManager } from "../capsule/workspace-capsule-manager.js";
import { randomUUID } from "node:crypto";

/**
 * Derive MCP tool annotations from the existing `mutates` / `risk` contract.
 *
 * This is intentionally a pure mapping so annotations stay in lock-step with
 * the frozen schema and never need to be hand-maintained:
 *   - `mutates === false`        => readOnlyHint: true
 *   - risk HIGH or CRITICAL      => destructiveHint: true (mutating only)
 *   - read-only tools            => idempotentHint: true
 * `openWorldHint` is opt-in per tool (e.g. web/http/browser) since most tools
 * act only on the local workspace; callers may pass an override.
 */
export function deriveAnnotations(
  name: string,
  mutates: boolean,
  risk: RiskLevel,
  override?: Partial<ToolAnnotations>,
): ToolAnnotations {
  const destructive = mutates && RISK_ORDER[risk] >= RISK_ORDER.HIGH;
  const annotations: ToolAnnotations = {
    title: titleCase(name),
    readOnlyHint: !mutates,
    destructiveHint: destructive,
    idempotentHint: !mutates,
    openWorldHint: false,
    ...override,
  };
  return annotations;
}

function titleCase(name: string): string {
  return name
    .split("_")
    .map((p) => (p ? (p[0] ?? "").toUpperCase() + p.slice(1) : p))
    .join(" ");
}

/**
 * Helper to declare a tool with sensible defaults.
 */
export function defineTool(def: {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  group: string;
  mutates: boolean;
  risk?: RiskLevel;
  audience?: ToolAudience;
  outputSchema?: Record<string, unknown>;
  /** Per-tool annotation overrides (e.g. openWorldHint for web tools). */
  annotations?: Partial<ToolAnnotations>;
  /** Optional dynamic classification resolved before OAuth and governance. */
  classifyCall?: ToolDefinition["classifyCall"];
  handler: ToolDefinition["handler"];
}): ToolDefinition {
  const risk = def.risk ?? TOOL_RISK[def.name] ?? "MEDIUM";
  return {
    name: def.name,
    description: def.description,
    inputSchema: def.inputSchema,
    ...(def.outputSchema !== undefined
      ? { outputSchema: def.outputSchema }
      : {}),
    group: def.group,
    audience: def.audience ?? "agent",
    mutates: def.mutates,
    risk,
    annotations: deriveAnnotations(
      def.name,
      def.mutates,
      risk,
      def.annotations,
    ),
    ...(def.classifyCall !== undefined
      ? { classifyCall: def.classifyCall }
      : {}),
    handler: def.handler,
  };
}

export interface ActiveToolCall {
  id: string;
  tool: string;
  group: string;
  risk: RiskLevel;
  mutates: boolean;
  principalId: string;
  role: ToolPrincipal['role'];
  projectRoot: string;
  startedAt: string;
  argKeys: string[];
  sessionId?: string;
  clientId?: string;
  capsuleId?: string;
  taskId?: string;
  containmentAction?: boolean;
}

const SENSITIVE_ACTIVE_ARG_KEY =
  /(secret|token|password|authorization|cookie|credential|api.?key)/i;

function activeArgKey(key: string): string {
  if (SENSITIVE_ACTIVE_ARG_KEY.test(key)) return '[sensitive-key]';
  if (!/^[A-Za-z0-9_.-]{1,128}$/.test(key)) return '[nonstandard-key]';
  return key;
}

export interface GovernanceRuntime {
  config: FolderForgeConfig;
  audit: AuditLog;
  policy: PolicyEngine;
  capsules?: WorkspaceCapsuleManager;
  missionControl?: {
    allowsContainmentAction(tool: string, principal: ToolPrincipal): boolean;
  };
  projectRoot(): string;
  /** Real runtime pins the current workspace across async handler execution. */
  pinProjectRoot?(root: string): () => void;
}

/**
 * Central registry. Holds every tool, computes the curated active subset,
 * and wraps each call with policy evaluation + audit.
 */
export class ToolRegistry {
  private tools = new Map<string, ToolDefinition>();
  private activeSet: Set<string> | null = null;
  private readonly listChangedListeners = new Set<() => void>();
  private readonly activeCalls = new Map<string, ActiveToolCall>();

  constructor(private container: GovernanceRuntime) {}

  /** Subscribe to changes in the agent-visible MCP tool catalog. */
  onListChanged(listener: () => void): () => void {
    this.listChangedListeners.add(listener);
    return () => this.listChangedListeners.delete(listener);
  }

  register(tool: ToolDefinition): void {
    const before = this.agentSurfaceSnapshot();
    this.tools.set(tool.name, tool);
    this.emitListChangedIfNeeded(before);
  }

  registerAll(tools: ToolDefinition[]): void {
    const before = this.agentSurfaceSnapshot();
    for (const tool of tools) this.tools.set(tool.name, tool);
    this.emitListChangedIfNeeded(before);
  }

  /** Remove registered tools matching a predicate and hide them from routing. */
  unregisterWhere(predicate: (tool: ToolDefinition) => boolean): string[] {
    const before = this.agentSurfaceSnapshot();
    const removed: string[] = [];
    for (const [name, tool] of this.tools) {
      if (!predicate(tool)) continue;
      this.tools.delete(name);
      this.activeSet?.delete(name);
      removed.push(name);
    }
    this.emitListChangedIfNeeded(before);
    return removed;
  }

  /**
   * Atomically replace a logical tool group and emit at most one catalog change.
   * When routing is active, replacement tools inherit visibility if any removed
   * tool was visible, unless `activate` is supplied explicitly.
   */
  replaceWhere(
    predicate: (tool: ToolDefinition) => boolean,
    replacements: ToolDefinition[],
    activate?: boolean,
  ): string[] {
    const before = this.agentSurfaceSnapshot();
    const removed: string[] = [];
    let removedVisible = false;
    for (const [name, tool] of this.tools) {
      if (!predicate(tool)) continue;
      removedVisible ||= this.activeSet === null || this.activeSet.has(name);
      this.tools.delete(name);
      this.activeSet?.delete(name);
      removed.push(name);
    }
    for (const tool of replacements) this.tools.set(tool.name, tool);
    if (this.activeSet && (activate ?? removedVisible)) {
      for (const tool of replacements) this.activeSet.add(tool.name);
    }
    this.emitListChangedIfNeeded(before);
    return removed;
  }

  /** Make newly registered tools visible when a routed subset is active. */
  activate(names: string[]): void {
    if (!this.activeSet) return;
    const before = this.agentSurfaceSnapshot();
    for (const name of names) this.activeSet.add(name);
    this.emitListChangedIfNeeded(before);
  }

  get(name: string): ToolDefinition | undefined {
    return this.tools.get(name);
  }

  /** Restrict the visible tool set (routing). Pass null to show all. */
  setActive(names: readonly string[] | null): void {
    const before = this.agentSurfaceSnapshot();
    this.activeSet = names ? new Set(names) : null;
    this.emitListChangedIfNeeded(before);
  }

  private agentSurfaceSnapshot(): string {
    return JSON.stringify(
      this.listAgentActive()
        .map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
          outputSchema: tool.outputSchema,
          annotations: tool.annotations,
          // OAuth discovery uses this separately from optional presentation hints.
          mutates: tool.mutates,
        }))
        .sort((left, right) => left.name.localeCompare(right.name)),
    );
  }

  private emitListChangedIfNeeded(before: string): void {
    if (before === this.agentSurfaceSnapshot()) return;
    for (const listener of this.listChangedListeners) {
      try {
        listener();
      } catch (error) {
        logger.warn(
          { err: error instanceof Error ? error.message : String(error) },
          "Tool list change listener failed",
        );
      }
    }
  }

  listActive(): ToolDefinition[] {
    const all = [...this.tools.values()];
    if (!this.activeSet) return all;
    return all.filter((t) => this.activeSet!.has(t.name));
  }

  /** Tools visible to an agent-facing MCP client. Admin tools never cross this boundary. */
  listAgentActive(): ToolDefinition[] {
    return this.listActive().filter((tool) => tool.audience === "agent");
  }

  listAll(): ToolDefinition[] {
    return [...this.tools.values()];
  }

  /** Redacted active invocation inventory for Mission Control. */
  listActiveCalls(): ActiveToolCall[] {
    return [...this.activeCalls.values()]
      .sort((left, right) => left.startedAt.localeCompare(right.startedAt))
      .map((call) => ({ ...call, argKeys: [...call.argKeys] }));
  }

  /** Invoke a tool through the agent plane, never with admin authority. */
  async callAgent(
    name: string,
    rawArgs: Record<string, unknown>,
    control?: ToolCallControl,
  ): Promise<ToolResult> {
    const principal: ToolPrincipal = {
      ...(control?.principal ?? {}),
      id: control?.principal?.id ?? "agent:unknown",
      role: "agent",
    };
    return this.call(name, rawArgs, { ...control, principal });
  }

  /** Resolve the effective identity/group/risk/mutation contract for one invocation. */
  classifyCall(
    name: string,
    rawArgs: Record<string, unknown>,
  ): (ToolCallClassification & { group: string }) | undefined {
    const tool = this.tools.get(name);
    if (!tool) return undefined;
    const args = rawArgs ?? {};

    let classification: ToolCallClassification = {
      name,
      risk: tool.risk,
      mutates: tool.mutates,
      governanceArgs: args,
    };

    if (name === "shell_exec" && typeof args.command === "string") {
      const commandRisk = this.container.policy.command.classify(args.command).risk;
      // A general-purpose shell inherits the host user's filesystem and process
      // privileges. Text classification can identify known CRITICAL patterns,
      // but it cannot prove that an otherwise benign-looking command stays
      // inside the workspace (scripts/interpreters can access arbitrary paths).
      // Therefore every shell invocation is at least HIGH and approval-gated
      // outside explicit danger mode.
      classification.risk =
        RISK_ORDER[commandRisk] >= RISK_ORDER.HIGH ? commandRisk : "HIGH";
    } else if (name === "patch_transaction") {
      const action = String(args.action ?? "preview");
      classification =
        action === "preview" || action === "status"
          ? { name, risk: "LOW", mutates: false, governanceArgs: args }
          : {
              name,
              risk: args.force === true ? "HIGH" : "MEDIUM",
              mutates: true,
              governanceArgs: args,
            };
    } else if (name === "project_verify") {
      const action = typeof args.action === "string"
        ? args.action
        : args.dryRun === true
          ? "plan"
          : "run";
      classification =
        action === "plan" || action === "status" || action === "list"
          ? { name, risk: "LOW", mutates: false, governanceArgs: args }
          : { name, risk: "MEDIUM", mutates: true, governanceArgs: args };
    }

    if (tool.classifyCall) {
      const dynamic = tool.classifyCall(args);
      classification = {
        ...dynamic,
        name: dynamic.name ?? name,
        governanceArgs: dynamic.governanceArgs ?? args,
      };
    }
    return { ...classification, group: classification.group ?? tool.group };
  }

  /** Execute a tool through one policy + audit pipeline. */
  async call(
    name: string,
    rawArgs: Record<string, unknown>,
    control?: ToolCallControl,
  ): Promise<ToolResult> {
    const tool = this.tools.get(name);
    if (!tool) {
      return { ok: false, error: `Unknown tool: ${name}` };
    }
    if (tool.audience === "admin" && control?.principal?.role !== "admin") {
      return { ok: false, error: `Admin-only tool: ${name}` };
    }

    const args = rawArgs ?? {};
    const classification = this.classifyCall(name, args)!;
    const principal = control?.principal;
    if (principal?.authMode === "oauth") {
      const requiredScopes = classification.mutates
        ? [principal.readScope, principal.writeScope]
        : [principal.readScope];
      const presentScopes = requiredScopes.filter((scope): scope is string =>
        Boolean(scope),
      );
      if (presentScopes.length !== requiredScopes.length) {
        return {
          ok: false,
          error: "OAuth principal is missing scope policy context",
        };
      }
      const missing = presentScopes.filter(
        (scope) => !(principal.scopes ?? []).includes(scope),
      );
      if (missing.length > 0) {
        return {
          ok: false,
          error: `OAuth scope required before tool execution: ${missing.join(" ")}`,
        };
      }
    }

    return this.runPipeline(
      {
        name: classification.name,
        group: classification.group,
        risk: classification.risk,
        mutates: classification.mutates,
        handler: tool.handler,
      },
      classification.governanceArgs ?? args,
      control,
      args,
    );
  }

  /**
   * Run an ad-hoc operation through the same governance pipeline as {@link call},
   * keyed on a caller-supplied identity/risk/mutation classification.
   *
   * Dispatcher tools should normally prefer `ToolDefinition.classifyCall`, which
   * resolves their effective contract before OAuth and avoids a nested pipeline.
   * This lower-level entry point remains available for internal operations that
   * are not represented by a registered public tool.
   */
  async callDynamic(
    descriptor: {
      name: string;
      group?: string;
      risk: RiskLevel;
      mutates: boolean;
      handler: ToolDefinition["handler"];
    },
    rawArgs: Record<string, unknown>,
    control?: ToolCallControl,
  ): Promise<ToolResult> {
    return this.runPipeline(descriptor, rawArgs ?? {}, control);
  }

  /**
   * The shared governance pipeline: cancellation check -> audit -> policy
   * evaluate -> approval -> handler -> audit result. Registered
   * tools, dynamically classified dispatchers, and internal ad-hoc operations
   * all converge here exactly once per logical operation.
   */
  private async runPipeline(
    descriptor: {
      name: string;
      group?: string;
      risk: RiskLevel;
      mutates: boolean;
      handler: ToolDefinition["handler"];
    },
    governanceArgs: Record<string, unknown>,
    control?: ToolCallControl,
    handlerArgs: Record<string, unknown> = governanceArgs,
  ): Promise<ToolResult> {
    const { name, risk, mutates } = descriptor;
    const started = Date.now();
    const principal = control?.principal ?? {
      id: "agent:unknown",
      role: "agent" as const,
    };
    const operationId = mutates
      ? (control?.operationId ?? `op_${randomUUID().replaceAll("-", "").slice(0, 24)}`)
      : undefined;
    const finish = (
      result: ToolResult,
      execution: NonNullable<ToolResult["execution"]>,
    ): ToolResult =>
      mutates
        ? { ...result, operationId: operationId!, execution }
        : result;
    let executionStarted = false;
    let releaseProjectRoot: (() => void) | undefined;

    // P6 - cancellation: if the client already cancelled before we start (or
    // cancels during the synchronous policy checks below), refuse
    // early instead of doing work the caller no longer wants.
    if (control?.signal?.aborted) {
      return finish(
        { ok: false, error: "Tool call cancelled before execution." },
        "not_started",
      );
    }

    // Authenticated MCP servers attach a project identity when they create a
    // principal. A stateful server may outlive a workspace switch: never use
    // the old identity to authorize actions in the newly selected workspace.
    // Local/unscoped and admin calls retain their existing multi-project API.
    const expectedProject =
      principal.role === "agent" &&
      (principal.authMode === "token" || principal.authMode === "oauth")
        ? principal.projectId
        : undefined;
    const resolveBoundRoot = (root: string): string | undefined => {
      if (expectedProject === undefined) return root;
      try {
        const canonical = canonicalExistingPath(root);
        return projectPrincipalId(canonical) === expectedProject
          ? canonical
          : undefined;
      } catch {
        return undefined;
      }
    };
    const activeRoot = this.container.projectRoot();
    const boundRoot = resolveBoundRoot(activeRoot);
    const projectRoot = boundRoot ?? activeRoot;
    const scopeError =
      "WORKSPACE_PRINCIPAL_SCOPE_MISMATCH: active workspace does not match authenticated project context. Reconnect to obtain a fresh context.";

    const capsuleDecision = boundRoot !== undefined && this.container.capsules
      ? this.container.capsules.check(
          principal,
          projectRoot,
          { name, group: descriptor.group ?? "dynamic", risk, mutates, args: governanceArgs },
        )
      : { kind: "allow" as const };
    const approvalPrincipal: ToolPrincipal = capsuleDecision.capsule
      ? {
          ...principal,
          capsuleId: capsuleDecision.capsule.id,
          ...(capsuleDecision.capsule.taskId
            ? { taskId: capsuleDecision.capsule.taskId }
            : {}),
        }
      : principal;
    const containmentBypass =
      this.container.missionControl?.allowsContainmentAction(
        name,
        approvalPrincipal,
      ) ?? false;
    const identityDetail = {
      ...principalAuditDetail(approvalPrincipal),
      ...(operationId ? { operationId } : {}),
      ...(containmentBypass ? { containmentAction: true } : {}),
    };
    const activeCallId =
      operationId ?? `call_${randomUUID().replaceAll("-", "").slice(0, 20)}`;
    this.activeCalls.set(activeCallId, {
      id: activeCallId,
      tool: name,
      group: descriptor.group ?? "dynamic",
      risk,
      mutates,
      principalId: principal.id,
      role: principal.role,
      projectRoot,
      startedAt: new Date(started).toISOString(),
      argKeys: Object.keys(governanceArgs).slice(0, 32).map(activeArgKey),
      ...(principal.sessionId ? { sessionId: principal.sessionId } : {}),
      ...(principal.oauthClientId ? { clientId: principal.oauthClientId } : {}),
      ...(capsuleDecision.capsule ? { capsuleId: capsuleDecision.capsule.id } : {}),
      ...(approvalPrincipal.taskId ? { taskId: approvalPrincipal.taskId } : {}),
      ...(containmentBypass ? { containmentAction: true } : {}),
    });
    const auditRequired =
      this.container.audit.requiresDurability?.({ risk, principal }) ?? false;
    const recordAudit = (
      event: Parameters<typeof this.container.audit.record>[0],
    ): void => {
      this.container.audit.record(event, { required: auditRequired });
    };
    const checkAuthority = async (): Promise<boolean> => {
      try { await control?.assertAuthority?.(); return true; } catch { return false; }
    };
    const credentialExpiry = control?.credentialExpiresAtMs;
    const credentialFresh = (): boolean => credentialExpiry === undefined ||
      (Number.isFinite(credentialExpiry) && Date.now() < credentialExpiry);
    const denyAuthority = (credentialExpired = false): ToolResult => {
      const reason = credentialExpired
        ? executionStarted
          ? "OAUTH_TASK_CREDENTIAL_EXPIRED: execution may have completed; result withheld. Do not retry automatically."
          : "OAUTH_TASK_CREDENTIAL_EXPIRED: original task credential is unavailable."
        : executionStarted
          ? "WORKSPACE_AUTHORITY_STALE: execution may have completed; result withheld. Do not retry automatically."
          : "WORKSPACE_AUTHORITY_STALE: managed executor authorization is unavailable.";
      recordAudit({ type: executionStarted ? "tool_error" : "policy_deny", tool: name, risk,
        summary: reason, detail: identityDetail });
      return finish({ ok: false, error: reason }, executionStarted ? "outcome_uncertain" : "not_started");
    };

    try {
      recordAudit({
        type: "tool_call",
        tool: name,
        risk,
        summary: summarizeArgs(name, governanceArgs, (value) =>
          this.container.policy.secret.redactValue(value),
        ),
        detail: identityDetail,
      });
      if (control?.assertAuthority && !await checkAuthority()) return denyAuthority();
      if (!credentialFresh()) return denyAuthority(true);
      const denyScopeMismatch = (): ToolResult => {
        recordAudit({
          type: "policy_deny",
          tool: name,
          risk,
          summary: scopeError,
          detail: identityDetail,
        });
        return finish({ ok: false, error: scopeError }, "not_started");
      };
      if (boundRoot === undefined) return denyScopeMismatch();
      if (capsuleDecision.kind === "deny") {
        const reason = `Workspace Capsule denied the call: ${capsuleDecision.reason ?? "not permitted"}`;
        recordAudit({
          type: "policy_deny",
          tool: name,
          risk,
          summary: reason,
          detail: identityDetail,
        });
        return finish({ ok: false, error: `Denied: ${reason}` }, "not_started");
      }

      const decision = this.container.policy.evaluate(
        name,
        risk,
        mutates,
        governanceArgs,
        approvalPrincipal,
        { bypassReadonly: containmentBypass },
      );
      if (decision.kind === "deny") {
        recordAudit({
          type: "policy_deny",
          tool: name,
          risk,
          summary: decision.reason,
          detail: identityDetail,
        });
        return finish(
          { ok: false, error: `Denied: ${decision.reason}` },
          "not_started",
        );
      }
      if (decision.kind === "approval") {
        recordAudit({
          type: "approval_request",
          tool: name,
          risk,
          summary: decision.reason,
          detail: { ...identityDetail, approvalId: decision.approvalId },
        });

        // Agent-facing protocol controls may report or render the request, but they
        // cannot resolve it. Resolution is confined to the authenticated admin plane.
        return finish(
          {
            ok: false,
            approvalId: decision.approvalId,
            error: `Approval required (${risk}). Resolve in the dashboard admin plane. id=${decision.approvalId}`,
          },
          "not_started",
        );
      }

      try {
        if (control?.assertAuthority && !await checkAuthority()) return denyAuthority();
        if (!credentialFresh()) return denyAuthority(true);
        if (control?.signal?.aborted) {
          return finish({ ok: false, error: "Tool call cancelled before execution." }, "not_started");
        }
        // Point-in-time revalidation immediately before dispatch. This is not
        // an OS directory handle or a whole-request lifetime lease.
        if (
          expectedProject !== undefined &&
          resolveBoundRoot(this.container.projectRoot()) !== projectRoot
        ) {
          return denyScopeMismatch();
        }
        if (expectedProject !== undefined && this.container.pinProjectRoot) {
          try {
            releaseProjectRoot = this.container.pinProjectRoot(projectRoot);
          } catch {
            return denyScopeMismatch();
          }
        }
        if (capsuleDecision.capsule && this.container.capsules) {
          this.container.capsules.reserve(capsuleDecision.capsule.id, mutates);
        }
        if (!credentialFresh()) return denyAuthority(true);
        executionStarted = true;
        const result = await descriptor.handler(handlerArgs, {
          config: this.container.config,
          projectRoot,
          ...(control !== undefined ? { control } : {}),
          container: this.container,
        });
        if (control?.assertAuthority && !await checkAuthority()) return denyAuthority();
        if (!credentialFresh()) return denyAuthority(true);
        recordAudit({
          type: result.ok ? "tool_result" : "tool_error",
          tool: name,
          risk,
          ok: result.ok,
          durationMs: Date.now() - started,
          summary: result.ok ? "ok" : (result.error ?? "error"),
          detail: identityDetail,
        });
        return finish(result, result.execution ?? (result.ok ? "executed" : "failed"));
      } catch (err) {
        if (err instanceof AuditUnavailableError) throw err;
        if (control?.assertAuthority && !await checkAuthority()) return denyAuthority();
        if (!credentialFresh()) return denyAuthority(true);
        const message =
          err instanceof ApprovalRequiredError
            ? `Approval required: ${err.message} (id=${err.approvalId})`
            : err instanceof PolicyDeniedError
              ? `Denied: ${err.message}`
              : err instanceof Error
                ? err.message
                : String(err);
        logger.error({ tool: name, err: message, operationId }, "tool error");
        recordAudit({
          type: "tool_error",
          tool: name,
          risk,
          ok: false,
          durationMs: Date.now() - started,
          summary: message,
          detail: identityDetail,
        });
        return finish({ ok: false, error: message }, "failed");
      }
    } catch (err) {
      if (!(err instanceof AuditUnavailableError)) throw err;
      logger.error(
        { tool: name, risk, executionStarted, operationId, code: err.code },
        "Required audit storage unavailable",
      );
      if (executionStarted) {
        return finish(
          {
            ok: false,
            error:
              "AUDIT_OUTCOME_UNCERTAIN: Tool execution completed or may have partially completed, but terminal audit evidence could not be persisted. Do not retry automatically.",
          },
          "outcome_uncertain",
        );
      }
      return finish(
        { ok: false, error: `${err.code}: ${err.message}` },
        "not_started",
      );
    } finally {
      releaseProjectRoot?.();
      this.activeCalls.delete(activeCallId);
    }
  }
}

function principalAuditDetail(principal: ToolPrincipal): Record<string, unknown> {
  return {
    requesterId: principal.id,
    role: principal.role,
    roles: principal.roles ?? [principal.role],
    authMode: principal.authMode ?? "none",
    ...(principal.organizationId ? { organizationId: principal.organizationId } : {}),
    ...(principal.teamIds?.length ? { teamIds: principal.teamIds } : {}),
    ...(principal.projectId ? { projectId: principal.projectId } : {}),
    ...(principal.sessionId ? { sessionId: principal.sessionId } : {}),
    ...(principal.oauthClientId ? { oauthClientId: principal.oauthClientId } : {}),
    ...(principal.capsuleId ? { capsuleId: principal.capsuleId } : {}),
    ...(principal.taskId ? { taskId: principal.taskId } : {}),
  };
}

function boundSummaryValue(value: unknown, depth = 0): unknown {
  if (depth >= 3) return "[TRUNCATED]";
  if (typeof value === "string") return value.slice(0, 256);
  if (Array.isArray(value))
    return value.slice(0, 4).map((item) => boundSummaryValue(item, depth + 1));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .slice(0, 8)
        .map(([key, child]) => [key, boundSummaryValue(child, depth + 1)]),
    );
  }
  return value;
}

function summarizeArgs(
  name: string,
  args: Record<string, unknown>,
  redact: (value: unknown) => unknown,
): string {
  const keys = Object.keys(args);
  if (keys.length === 0) return name;
  const preview = Object.fromEntries(
    keys.slice(0, 4).map((key) => [key, boundSummaryValue(args[key])]),
  );
  const safeArgs = redact(preview) as Record<string, unknown>;
  return keys
    .slice(0, 4)
    .map((key) => {
      const value = safeArgs[key];
      const serialized =
        typeof value === "string" ? value : JSON.stringify(value);
      return `${key}=${String(serialized).slice(0, 60)}`;
    })
    .join(" ");
}
