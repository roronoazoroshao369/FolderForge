import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { simpleGit, type SimpleGit, type StatusResult } from 'simple-git';
import type {
  ReadResourceResult,
  Resource,
} from '@modelcontextprotocol/sdk/types.js';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { Container } from '../runtime/container.js';
import type { ToolPrincipal } from '../core/types.js';
import { canonicalExistingPath, samePath } from '../core/path-identity.js';
import { projectPrincipalId } from '../core/principal.js';
import type { McpTaskManager, TaskAuthority } from './mcp-task-manager.js';

interface ResourceDefinition extends Resource {
  read: () => Promise<unknown> | unknown;
}

function jsonContent(uri: string, value: unknown): ReadResourceResult {
  return {
    contents: [
      {
        uri,
        mimeType: 'application/json',
        text: `${JSON.stringify(value, null, 2)}\n`,
      },
    ],
  };
}

/** OAuth callers share runtime state; expose only principal-indexed resources.
 * Use the same fail-closed policy for discovery, direct reads and subscriptions
 * across both MCP protocol eras. Static-token and stdio access is unchanged.
 */
export function canReadMcpResource(principal: ToolPrincipal, uri: string): boolean {
  if (principal.authMode !== 'oauth') return true;
  return Boolean(principal.readScope && principal.scopes?.includes(principal.readScope)) &&
    (uri === 'folderforge://tasks' || uri === 'folderforge://workflows');
}

export class McpResourceCatalog {
  private readonly definitions = new Map<string, ResourceDefinition>();

  constructor(
    private readonly container: Container,
    private readonly tasks: McpTaskManager,
    private readonly principal: ToolPrincipal,
    private readonly assertAuthority?: () => Promise<void>,
    private readonly taskAuthority?: () => Promise<TaskAuthority>,
  ) {
    this.register({
      uri: 'folderforge://workspace/status',
      name: 'workspace-status',
      title: 'Workspace status',
      description: 'Current and activated workspaces, policy mode, and routed/total agent tools in the shared registry. ' +
        'Counts do not indicate session-specific availability or permission to call.',
      mimeType: 'application/json',
      annotations: { audience: ['assistant'], priority: 1 },
      read: () => ({
        current: this.container.workspace.getActive(),
        activated: this.container.workspace.list(),
        allowedDirectories: this.container.config.workspace.allowedDirectories,
        policyMode: this.container.policy.getMode(),
        tools: {
          active: this.container.registry?.listAgentActive?.().length ?? 0,
          total: this.container.registry?.listAll?.().filter(tool => tool.audience === 'agent').length ?? 0,
        },
      }),
    });

    this.register({
      uri: 'folderforge://git/status',
      name: 'git-status',
      title: 'Git status',
      description: 'Branch and bounded working-tree state when the active project is the Git worktree root.',
      mimeType: 'application/json',
      annotations: { audience: ['assistant'], priority: 0.95 },
      read: async () => {
        let workspace: string;
        let git: SimpleGit;
        try {
          workspace = canonicalExistingPath(this.container.projectRoot());
          git = simpleGit({ baseDir: workspace, trimmed: false });
        } catch {
          throw new Error('GIT_STATUS_UNAVAILABLE');
        }
        const requireWorktreeRoot = async () => {
          // Git can discover a containing worktree. Do not collect or deliver
          // worktree-wide paths for a subdirectory or an ambiguous root.
          try {
            const output = await git.raw(['rev-parse', '--show-toplevel']);
            // Preserve path whitespace; revparse() would trim the path itself.
            const top = output.replace(process.platform === 'win32' ? /\r?\n$/ : /\n$/, '');
            if (isAbsolute(top) && !/[\r\n]/.test(top) && samePath(top, workspace) &&
                canonicalExistingPath(top) === workspace &&
                canonicalExistingPath(this.container.projectRoot()) === workspace) return;
          } catch {
            // Do not forward Git diagnostics or other worktree paths.
          }
          throw new Error('GIT_STATUS_REQUIRES_WORKSPACE_ROOT');
        };
        await requireWorktreeRoot();
        let status: StatusResult;
        try {
          status = await git.status(['--', '.']);
        } catch {
          throw new Error('GIT_STATUS_UNAVAILABLE');
        }
        await requireWorktreeRoot();
        const limit = 200;
        const categories = {
          staged: status.staged, modified: status.modified, notAdded: status.not_added,
          deleted: status.deleted, conflicted: status.conflicted,
          // simple-git reports staged renames separately, not in staged or deleted.
          renamed: status.renamed,
        };
        return {
          branch: status.current,
          tracking: status.tracking,
          ahead: status.ahead,
          behind: status.behind,
          clean: status.isClean(),
          ...Object.fromEntries(Object.entries(categories).map(([key, paths]) => [key, paths.slice(0, limit)])),
          truncated: Object.values(categories).some(paths => paths.length > limit),
        };
      },
    });

    this.register({
      uri: 'folderforge://processes',
      name: 'managed-processes',
      title: 'Managed processes',
      description: 'Up to 200 managed process sessions without output. terminalObserved means supervisor exit or start failure, not pipe drain, descendant exit or app availability.',
      mimeType: 'application/json',
      annotations: { audience: ['assistant'], priority: 0.8 },
      read: () => this.container.processes.list().slice(0, 200).map(session => ({
        ...session,
        terminalObserved: this.container.processes.hasObservedExit(session.sessionId),
      })),
    });

    this.register({
      uri: 'folderforge://workflows',
      name: 'workflow-runs',
      title: 'Workflow runs',
      description: 'Recent governed workflow states and step evidence metadata.',
      mimeType: 'application/json',
      annotations: { audience: ['assistant'], priority: 0.9 },
      read: async () => {
        const authority = await this.taskAuthority?.();
        if (this.assertAuthority && !authority?.workflowAuthoritySha256) throw new Error('Managed workflow authority is unavailable.');
        if (authority && await authority.revalidate() !== authority.key) throw new Error('Managed workflow authority is stale.');
        return this.container.workflows.list(this.principal, 50, 0, authority?.workflowAuthoritySha256);
      },
    });

    this.register({
      uri: 'folderforge://tasks',
      name: 'mcp-tasks',
      title: 'MCP tasks',
      description: 'First page of tasks visible to this principal, newest first. Admin views can include other owners’ tasks. This resource returns no continuation cursor.',
      mimeType: 'application/json',
      annotations: { audience: ['assistant'], priority: 0.9 },
      read: async () => this.taskAuthority ? this.tasks.snapshotAuthorized(this.principal, await this.taskAuthority()) : this.tasks.snapshot(this.principal),
    });

    this.register({
      uri: 'folderforge://artifacts',
      name: 'artifact-index',
      title: 'Artifact index',
      description: 'Bounded metadata for content-addressed evidence artifacts.',
      mimeType: 'application/json',
      annotations: { audience: ['assistant'], priority: 0.75 },
      read: () => ({
        stats: this.container.artifacts.stats(),
        artifacts: this.container.artifacts.list(100, 0),
      }),
    });
  }

  list(): Resource[] {
    return [...this.definitions.values()].map(({ read: _read, ...resource }) => resource);
  }

  has(uri: string): boolean {
    return this.definitions.has(uri);
  }

  /** Match the project-bound registry dispatch rule. Unscoped/local callers
   * retain their existing behavior; an authenticated catalog cannot follow
   * the process-wide current workspace into another project. */
  assertProjectContext(): string | undefined {
    const expectedProject =
      this.principal.role === 'agent' &&
      (this.principal.authMode === 'token' || this.principal.authMode === 'oauth')
        ? this.principal.projectId
        : undefined;
    if (expectedProject === undefined) return undefined;
    try {
      const root = canonicalExistingPath(this.container.projectRoot());
      if (projectPrincipalId(root) === expectedProject) return root;
    } catch {
      // Missing or unresolvable roots cannot be used as authority.
    }
    throw new Error('WORKSPACE_PRINCIPAL_SCOPE_MISMATCH: active workspace does not match authenticated resource context.');
  }

  async read(uri: string): Promise<ReadResourceResult> {
    const definition = this.definitions.get(uri);
    if (!definition) throw new Error(`Unknown resource URI: ${uri}`);
    if (this.assertAuthority) await this.assertAuthority();
    const root = this.assertProjectContext();
    const release = root === undefined ? undefined : this.container.pinProjectRoot(root);
    try {
      const value = await definition.read();
      if (this.assertAuthority) await this.assertAuthority();
      this.assertProjectContext();
      return jsonContent(uri, this.sanitize(value));
    } finally {
      release?.();
    }
  }

  private sanitize(value: unknown, key = ''): unknown {
    if (
      typeof value === 'string' &&
      /^(?:id|taskId|sessionId|runId|artifactId|sha256|argsSha256)$/i.test(key)
    ) {
      return value;
    }
    if (Array.isArray(value)) return value.map((item) => this.sanitize(item));
    if (value && typeof value === 'object') {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([childKey, child]) => [
          childKey,
          this.sanitize(child, childKey),
        ]),
      );
    }
    return this.container.policy.secret.redactValue(value, key);
  }

  async fingerprint(uri: string): Promise<string> {
    const result = await this.read(uri);
    this.assertProjectContext();
    return createHash('sha256').update(JSON.stringify(result.contents)).digest('hex');
  }

  async assertCurrentAuthority(): Promise<void> {
    if (this.assertAuthority) await this.assertAuthority();
    this.assertProjectContext();
  }

  private register(definition: ResourceDefinition): void {
    if (this.definitions.has(definition.uri)) {
      throw new Error(`Duplicate resource URI: ${definition.uri}`);
    }
    this.definitions.set(definition.uri, definition);
  }
}

export class McpResourceSubscriptions {
  // Object identity distinguishes re-subscriptions to the same URI and snapshot.
  private readonly subscribed = new Map<string, { fingerprint: string }>();
  // An in-flight baseline must not restore an unsubscribed URI or overwrite a
  // newer observation. Keep the live subscription until a replacement succeeds.
  private readonly pending = new Map<string, symbol>();
  private timer: NodeJS.Timeout | null = null;
  private polling = false;
  private disposed = false;

  constructor(
    private readonly server: Server,
    private readonly catalog: McpResourceCatalog,
    private readonly intervalMs = 1000,
  ) {}

  async subscribe(uri: string): Promise<void> {
    if (this.disposed) throw new Error('MCP resource subscription session is closed.');
    if (!this.catalog.has(uri)) throw new Error(`Unknown resource URI: ${uri}`);
    const attempt = Symbol();
    this.pending.set(uri, attempt);
    const assertCurrent = () => {
      if (this.disposed) throw new Error('MCP resource subscription session is closed.');
      if (this.pending.get(uri) !== attempt) throw new Error('MCP resource subscription was superseded.');
    };
    try {
      const fingerprint = await this.catalog.fingerprint(uri);
      assertCurrent();
      await this.catalog.assertCurrentAuthority();
      assertCurrent();
      this.subscribed.set(uri, { fingerprint });
      this.start();
    } finally {
      if (this.pending.get(uri) === attempt) this.pending.delete(uri);
    }
  }

  unsubscribe(uri: string): void {
    this.pending.delete(uri);
    this.subscribed.delete(uri);
    if (this.subscribed.size === 0) this.stop();
  }

  dispose(): void {
    this.disposed = true;
    this.stop();
    this.pending.clear();
    this.subscribed.clear();
  }

  private start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.poll(), this.intervalMs);
    this.timer.unref?.();
  }

  private stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  private async poll(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      for (const [uri, subscription] of [...this.subscribed]) {
        if (this.subscribed.get(uri) !== subscription) continue;
        try {
          const next = await this.catalog.fingerprint(uri);
          if (next === subscription.fingerprint || this.subscribed.get(uri) !== subscription) continue;
          // A finite fingerprint read released its project pin. Revalidate
          // before notifying the session; an idle SSE stream never holds a pin.
          await this.catalog.assertCurrentAuthority();
          if (this.disposed || this.subscribed.get(uri) !== subscription) continue;
          await this.server.sendResourceUpdated({ uri });
          // A detached subscription cannot overwrite its replacement.
          subscription.fingerprint = next;
        } catch {
          // On read or send failure, re-observe and reauthorize at the next poll.
        }
      }
    } finally {
      this.polling = false;
    }
  }
}
