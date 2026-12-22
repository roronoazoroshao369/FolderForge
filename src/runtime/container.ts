import type {
  FolderForgeConfig,
  ToolRoutingRegistry,
} from '../core/types.js';
import { PolicyEngine } from '../policy/policy-engine.js';
import { AuditLog } from '../audit/audit-log.js';
import { WorkspaceManager } from '../workspace/workspace-manager.js';
import { ProcessManager } from '../managers/process-manager.js';
import { FleetManager } from '../provisioner/fleet-manager.js';
import { WorkspaceContextResolver } from '../workspace/workspace-context.js';
import { resolve } from 'node:path';
import { resolveRuntimeConsentHost } from '../operator/trusted-host-cli.js';
import { TrustedHostStore } from '../operator/trusted-host-store.js';
import { TrustedHostConsentService } from '../operator/trusted-host-consent.js';
import { TunnelManager } from '../tunnels/tunnel-manager.js';
import { loadCloudflareConfig } from '../cloudflare/config-store.js';
import { makeCloudflareClient } from '../cloudflare/api-client.js';
import { ChildMcpRegistry } from '../adapters/child-mcp/registry.js';
import { DbManager } from '../managers/db-manager.js';
import { LspManager } from '../managers/lsp-manager.js';
import { PatchTransactionManager } from '../managers/patch-transaction-manager.js';
import { PluginManager } from '../plugins/plugin-manager.js';
import { buildMountedAdapterDefinitions } from '../plugins/creative-mcp-catalog.js';
import { readFolderForgeVersion } from '../core/version.js';
import { registerAdapterRiskMap } from '../adapters/child-mcp/risk-map.js';
import { logger } from '../core/logger.js';
import { WorkflowManager } from '../workflows/workflow-manager.js';
import { ArtifactStore } from '../artifacts/artifact-store.js';
import { DistributedCoordinator } from '../distributed/coordinator.js';
import { MarketplaceManager } from '../marketplace/marketplace-manager.js';
import { BrowserEmulationManager } from '../browser/emulation-manager.js';
import { McpTaskManager } from '../server/mcp-task-manager.js';
import { WorkspaceCapsuleManager } from '../capsule/workspace-capsule-manager.js';
import { WorktreeManager } from '../isolation/worktree-manager.js';
import { ProofPackManager } from '../proof/proof-pack-manager.js';
import { MissionControlState } from '../operator/mission-control.js';
import { RuntimeSettings } from '../operator/runtime-settings.js';
import { VerificationManager } from '../verification/verification-manager.js';
import { VirtualDisplayPool } from '../desktop/display-pool.js';
import { DesktopController } from '../desktop/desktop-controller.js';
import { ScopedCapabilityBroker } from '../operator/capability-broker.js';

/**
 * Dependency container shared by every tool handler.
 */
export class Container {
  readonly config: FolderForgeConfig;
  readonly policy: PolicyEngine;
  readonly audit: AuditLog;
  readonly workspace: WorkspaceManager;
  readonly processes: ProcessManager;
  readonly fleet: FleetManager;
  private hostConsentService: TrustedHostConsentService | null | undefined;
  readonly tunnels: TunnelManager;
  readonly adapters: ChildMcpRegistry;
  readonly db: DbManager;
  readonly lsp: LspManager;
  readonly patchTransactions: PatchTransactionManager;
  readonly plugins: PluginManager;
  readonly workflows: WorkflowManager;
  readonly artifacts: ArtifactStore;
  readonly distributed: DistributedCoordinator;
  readonly marketplace: MarketplaceManager;
  readonly browserEmulation: BrowserEmulationManager;
  readonly mcpTasks: McpTaskManager;
  readonly capsules: WorkspaceCapsuleManager;
  readonly isolation: WorktreeManager;
  readonly proofPacks: ProofPackManager;
  readonly missionControl: MissionControlState;
  readonly runtimeSettings: RuntimeSettings;
  readonly verifications: VerificationManager;
  readonly displayPool: VirtualDisplayPool;
  readonly desktop: DesktopController;
  readonly capabilityBroker: ScopedCapabilityBroker;
  workspaceStartupError: string | null = null;
  /**
   * Narrow routing contract assigned by `buildRegistry` after construction.
   */
  registry: ToolRoutingRegistry | null = null;

  constructor(config: FolderForgeConfig, private readonly runtimeOptions: { managedFleetChild?: boolean } = {}) {
    this.config = config;
    this.runtimeSettings = new RuntimeSettings(config.workspace.defaultProject, config);
    this.policy = new PolicyEngine(config);
    this.missionControl = new MissionControlState(
      config.workspace.defaultProject,
      this.policy,
      { ignorePersistedPolicyMode: runtimeOptions.managedFleetChild === true },
    );
    this.verifications = new VerificationManager(config.workspace.defaultProject);
    this.workspace = new WorkspaceManager(config.workspace.allowedDirectories);
    this.audit = new AuditLog(config.workspace.defaultProject, config.audit);
    this.isolation = new WorktreeManager(
      config.workspace.allowedDirectories,
      config.workspace.defaultProject,
    );
    this.capsules = new WorkspaceCapsuleManager(
      config.workspace.allowedDirectories,
      config.capsule.enforcement,
      config.capsule.defaultTtlMs,
      config.capsule.maxTtlMs,
      config.workspace.defaultProject,
      (root) => this.isolation.isManagedRoot(root),
      (path) => this.isolation.managedRootForPath(path),
      config.terminal.sandbox?.mode ?? 'process',
    );
    this.mcpTasks = new McpTaskManager(
      config.workspace.defaultProject,
      (text) => this.policy.secret.redact(text),
      this.audit,
    );
    this.processes = new ProcessManager();
    // Fleet instances spawn through ProcessManager so Mission Control process
    // containment (stop/kill) and write-freeze apply to them unchanged.
    this.fleet = new FleetManager(config.workspace.defaultProject, {
      // Only a host-owned startup configuration may authorize Fleet host execution.
      allowTrustedHostExecution: config.terminal.sandbox?.mode === 'process' &&
        config.terminal.sandbox.requireInDanger === false,
      requireManagedAuthority: true,
      disabled: runtimeOptions.managedFleetChild === true,
      // Check the effective policy, not just defaultConfig. A custom deny
      // list may replace the shipped exclusions. Do not accept a witness in
      // a project that omitted the control-plane protection contract.
      runtimeProofProtected: id => {
        const root = config.workspace.defaultProject;
        const globs = config.workspace.deniedGlobs;
        return ['fleet/**', 'fleet.json', 'fleet.json.*.tmp', 'control-auth.json', 'control-auth.json.*.tmp']
          .every(suffix => globs.includes('**/.folderforge/' + suffix)) &&
          ['fleet.json', 'control-auth.json', 'fleet-profile.journal', 'fleet-profile.lock',
            'fleet/' + id + '.runtime-proof.json', 'fleet/' + id + '.yaml', 'fleet/' + id + '.openai-key']
            .every(path => this.policy.path.isDenied(resolve(root, '.folderforge', path), root));
      },
      resolveTrustedHostConsent: () => this.trustedHostConsentService(),
      spawnManaged: (executable, args, cwd, displayCommand, env) =>
        this.processes.startIpc(executable, args, cwd, displayCommand, env),
      authorizeManaged: (launch, digest, principal) => {
        const consent = this.trustedHostConsentService();
        if (!consent) throw new Error('TRUSTED_HOST_CONSENT_REQUIRED');
        return new WorkspaceContextResolver(this.fleet, consent).authorizeManaged(launch, digest, principal);
      },
      spawn: (command, cwd, env) => this.processes.start(command, cwd, config.terminal.shell, env),
      stopSession: (sessionId) => this.processes.stop(sessionId),
      readSession: (sessionId) => this.processes.read(sessionId).output,
      peekTunnelSession: (sessionId) => this.processes.peek(sessionId, Infinity).output,
      onExit: (sessionId, listener) => this.processes.onExit(sessionId, listener),
    });
    // Quick tunnels spawn through ProcessManager as well, so the same process
    // containment and crash detection apply to public exposure paths.
    this.tunnels = new TunnelManager({
      projectRoot: config.workspace.defaultProject,
      spawn: (command, cwd) => this.processes.start(command, cwd, config.terminal.shell),
      stopSession: (sessionId) => this.processes.stop(sessionId),
      readSession: (sessionId) => this.processes.peek(sessionId, 64_000).output,
      onExit: (sessionId, listener) => this.processes.onExit(sessionId, listener),
      hasObservedExit: (sessionId) => this.processes.hasObservedExit(sessionId),
      enableProviderRuntime: true,
      cloudflare: {
        loadConfig: () => loadCloudflareConfig(config.workspace.defaultProject),
        makeClient: (apiToken) => makeCloudflareClient(apiToken),
      },
    });
    this.plugins = new PluginManager(config.workspace.defaultProject, readFolderForgeVersion());
    this.workflows = new WorkflowManager(config.workspace.defaultProject);
    this.proofPacks = new ProofPackManager(
      config.workspace.defaultProject,
      (text) => this.policy.secret.redact(text),
    );
    this.artifacts = new ArtifactStore(config.workspace.defaultProject);
    this.marketplace = new MarketplaceManager(
      config.workspace.defaultProject,
      readFolderForgeVersion(),
      this.plugins,
      { secretScan: (text) => this.policy.secret.scan(text) },
    );
    this.distributed = new DistributedCoordinator(config.workspace.defaultProject, {
      artifactExists: (id) => {
        try { this.artifacts.metadata(id); return true; } catch { return false; }
      },
    });
    const pluginAdapters: Array<{
      name: string;
      def: import('../core/types.js').AdapterDef;
    }> = [];
    for (const plugin of this.plugins.list().filter((entry) => entry.enabled)) {
      try {
        const adapter = this.plugins.adapter(plugin.id);
        pluginAdapters.push({ name: adapter.name, def: adapter.def });
        registerAdapterRiskMap(adapter.name, adapter.riskDefault, adapter.riskMap);
      } catch (error) {
        logger.warn({ plugin: plugin.id, error: String(error) }, 'Skipping invalid installed plugin');
      }
    }
    try {
      const mountedHubDefs = buildMountedAdapterDefinitions(config.workspace.defaultProject);
      for (const [hubId, hubDef] of Object.entries(mountedHubDefs)) {
        if (!pluginAdapters.some((entry) => entry.name === hubId)) {
          pluginAdapters.push({ name: hubId, def: hubDef });
        }
      }
    } catch (error) {
      logger.warn({ error: String(error) }, 'Skipping unreadable mcp-hub.json state');
    }
    this.adapters = new ChildMcpRegistry(config.adapters, pluginAdapters);
    this.browserEmulation = new BrowserEmulationManager(this.adapters);
    this.db = new DbManager();
    this.lsp = new LspManager(config.lsp);
    this.patchTransactions = new PatchTransactionManager((path, projectRoot) =>
      this.policy.path.resolveSafe(path, projectRoot)
    );
    this.displayPool = new VirtualDisplayPool();
    this.desktop = new DesktopController();
    this.capabilityBroker = new ScopedCapabilityBroker(config.workspace.defaultProject);

    // Auto-activate default project if it exists.
    if (config.workspace.defaultProject) {
      try {
        this.workspace.activate(config.workspace.defaultProject);
      } catch (error) {
        this.workspaceStartupError =
          error instanceof Error ? error.message : String(error);
        logger.warn(
          {
            projectRoot: config.workspace.defaultProject,
            error: this.workspaceStartupError,
          },
          'Default workspace activation failed'
        );
      }
    }
  }

  /** Lazy cross-platform on-host consent; agent workspaces cannot access grant state. */
  trustedHostConsentService(): TrustedHostConsentService | null {
    if (this.runtimeOptions.managedFleetChild) return null;
    if (this.hostConsentService !== undefined) return this.hostConsentService;
    try {
      const projectRoots = [
        this.config.workspace.defaultProject,
        ...this.config.workspace.allowedDirectories,
      ];
      const host = resolveRuntimeConsentHost(projectRoots);
      if (!host) {
        this.hostConsentService = null;
        return null;
      }
      const { operatorRoot, uid } = host;
      const store = new TrustedHostStore({ operatorRoot, currentUid: uid, now: Date.now });
      this.hostConsentService = new TrustedHostConsentService({
        fleet: this.fleet,
        store,
        installationId: store.getOrCreateInstallationId(),
        serviceUid: uid,
        now: Date.now,
        isWriteFrozen: () => this.missionControl.isWriteFreezeActive(),
        recordAudit: (event, required = false) => this.audit.record({
          type: 'dashboard_action', summary: event,
          detail: { source: 'trusted_host_operator_consent' },
        }, { required }),
      });
    } catch (error) {
      // A failed grant initialization must never elevate, and must not crash other features.
      logger.warn({ error: String(error) }, 'Trusted-host local confirmation unavailable');
      this.hostConsentService = null;
    }
    return this.hostConsentService;
  }

  pinProjectRoot(root: string): () => void {
    return this.workspace.pinCurrentRoot(root);
  }

  projectRoot(): string {
    return this.workspace.executionRoot() ?? this.config.workspace.defaultProject;
  }
}
