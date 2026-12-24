import { readFileSync, existsSync } from 'node:fs';
import { resolve, isAbsolute } from 'node:path';
import { parse as parseYaml } from 'yaml';
import type {
  FolderForgeConfig,
  OAuthHttpAuthConfig,
} from '../core/types.js';
import { logger } from '../core/logger.js';
import { resolveExistingShell } from '../core/shell.js';
import { defaultShell } from '../core/shell.js';
import { packageLocalPlaywrightDef } from '../adapters/child-mcp/resolve.js';

const DEFAULT_BLOCKED = [
  'rm -rf /',
  'sudo rm',
  'mkfs',
  'dd if=',
  'chmod -R 777 /',
  'chown -R',
  'curl * | bash',
  'wget * | sh',
  'git reset --hard',
  'git push --force',
  'docker system prune',
  'kubectl delete',
  'terraform apply',
];


export const DEFAULT_OAUTH_READ_SCOPE = 'folderforge:read';
export const DEFAULT_OAUTH_WRITE_SCOPE = 'folderforge:write';
export const DEFAULT_OAUTH_ALGORITHMS = ['RS256', 'PS256', 'ES256', 'EdDSA'];

function csv(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  return value.split(',').map((item) => item.trim()).filter(Boolean);
}

function envBoolean(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  if (['1', 'true', 'yes', 'on'].includes(value.toLowerCase())) return true;
  if (['0', 'false', 'no', 'off'].includes(value.toLowerCase())) return false;
  throw new Error(`Invalid boolean environment value: ${value}`);
}

function applyEnvironmentOverrides(cfg: FolderForgeConfig): void {
  const auditDurability = process.env.FOLDERFORGE_AUDIT_DURABILITY;
  if (auditDurability !== undefined) {
    cfg.audit.durability = auditDurability as FolderForgeConfig['audit']['durability'];
  }
  const highRiskAudit = envBoolean(process.env.FOLDERFORGE_AUDIT_REQUIRE_HIGH_RISK);
  if (highRiskAudit !== undefined) cfg.audit.requireForHighRisk = highRiskAudit;
  const authenticatedHttpAudit = envBoolean(
    process.env.FOLDERFORGE_AUDIT_REQUIRE_AUTHENTICATED_HTTP,
  );
  if (authenticatedHttpAudit !== undefined) {
    cfg.audit.requireForAuthenticatedHttp = authenticatedHttpAudit;
  }

  const mode = process.env.FOLDERFORGE_HTTP_AUTH;
  const resource = process.env.FOLDERFORGE_OAUTH_RESOURCE;
  const metadataUrl = process.env.FOLDERFORGE_OAUTH_METADATA_URL;
  const issuer = process.env.FOLDERFORGE_OAUTH_ISSUER;
  const scopes = csv(process.env.FOLDERFORGE_OAUTH_SCOPES);
  const oauthRequested = Boolean(resource || metadataUrl || issuer || scopes || mode === 'oauth');

  if (mode) {
    cfg.server.http.auth = { mode: mode as 'none' | 'token' | 'oauth' };
  }
  if (process.env.FOLDERFORGE_HTTP_TOKEN !== undefined) {
    cfg.server.http.token = process.env.FOLDERFORGE_HTTP_TOKEN;
    delete process.env.FOLDERFORGE_HTTP_TOKEN;
  }
  if (process.env.FOLDERFORGE_DASHBOARD_TOKEN !== undefined) {
    cfg.server.dashboard.token = process.env.FOLDERFORGE_DASHBOARD_TOKEN;
    delete process.env.FOLDERFORGE_DASHBOARD_TOKEN;
  }
  const apiKeys = csv(process.env.FOLDERFORGE_HTTP_API_KEYS);
  if (apiKeys) cfg.server.http.apiKeys = apiKeys;

  if (oauthRequested) {
    const existing = cfg.server.http.auth?.oauth as Partial<OAuthHttpAuthConfig> | undefined;
    cfg.server.http.auth = {
      mode: cfg.server.http.auth?.mode ?? 'oauth',
      oauth: {
        ...(existing ?? {}),
        ...(resource !== undefined ? { resource } : {}),
        ...(metadataUrl !== undefined ? { metadataUrl } : {}),
        ...(issuer !== undefined ? { issuer } : {}),
        ...(scopes !== undefined ? { scopes } : {}),
        ...(process.env.FOLDERFORGE_OAUTH_READ_SCOPE !== undefined
          ? { readScope: process.env.FOLDERFORGE_OAUTH_READ_SCOPE }
          : {}),
        ...(process.env.FOLDERFORGE_OAUTH_WRITE_SCOPE !== undefined
          ? { writeScope: process.env.FOLDERFORGE_OAUTH_WRITE_SCOPE }
          : {}),
        ...(process.env.FOLDERFORGE_OAUTH_CLIENT_REGISTRATION !== undefined
          ? { clientRegistration: process.env.FOLDERFORGE_OAUTH_CLIENT_REGISTRATION as OAuthHttpAuthConfig['clientRegistration'] }
          : {}),
        ...(process.env.FOLDERFORGE_OAUTH_JWKS_URI !== undefined
          ? { jwksUri: process.env.FOLDERFORGE_OAUTH_JWKS_URI }
          : {}),
        ...(csv(process.env.FOLDERFORGE_OAUTH_TRUSTED_JWKS_HOSTS) !== undefined
          ? { trustedJwksHosts: csv(process.env.FOLDERFORGE_OAUTH_TRUSTED_JWKS_HOSTS) }
          : {}),
        ...(csv(process.env.FOLDERFORGE_OAUTH_ALGORITHMS) !== undefined
          ? { algorithms: csv(process.env.FOLDERFORGE_OAUTH_ALGORITHMS) }
          : {}),
        ...(envBoolean(process.env.FOLDERFORGE_OAUTH_ALLOW_INSECURE_HTTP) !== undefined
          ? { allowInsecureHttpForDevelopment: envBoolean(process.env.FOLDERFORGE_OAUTH_ALLOW_INSECURE_HTTP) }
          : {}),
      } as OAuthHttpAuthConfig,
    };
  }
}

export function applyHttpAuthDefaults(cfg: FolderForgeConfig): void {
  const auth = cfg.server.http.auth;
  if (!auth || auth.mode !== 'oauth') return;
  const oauth = (auth.oauth ?? {}) as Partial<OAuthHttpAuthConfig>;
  const readScope = oauth.readScope || DEFAULT_OAUTH_READ_SCOPE;
  const writeScope = oauth.writeScope || DEFAULT_OAUTH_WRITE_SCOPE;
  auth.oauth = {
    resource: oauth.resource ?? '',
    ...(oauth.metadataUrl ? { metadataUrl: oauth.metadataUrl } : {}),
    issuer: oauth.issuer ?? '',
    scopes: oauth.scopes?.length ? [...oauth.scopes] : [readScope, writeScope],
    readScope,
    writeScope,
    clientRegistration: oauth.clientRegistration ?? 'cimd',
    algorithms: oauth.algorithms?.length ? [...oauth.algorithms] : [...DEFAULT_OAUTH_ALGORITHMS],
    clockToleranceSeconds: oauth.clockToleranceSeconds ?? 5,
    requestTimeoutMs: oauth.requestTimeoutMs ?? 5_000,
    jwksCacheTtlMs: oauth.jwksCacheTtlMs ?? 10 * 60_000,
    jwksCooldownMs: oauth.jwksCooldownMs ?? 30_000,
    ...(oauth.jwksUri ? { jwksUri: oauth.jwksUri } : {}),
    ...(oauth.trustedJwksHosts ? { trustedJwksHosts: [...oauth.trustedJwksHosts] } : {}),
    ...(oauth.allowInsecureHttpForDevelopment !== undefined
      ? { allowInsecureHttpForDevelopment: oauth.allowInsecureHttpForDevelopment }
      : {}),
    ...(oauth.resourceDocumentation ? { resourceDocumentation: oauth.resourceDocumentation } : {}),
  };
}

function isLoopbackUrl(url: URL): boolean {
  return url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '::1' || url.hostname === '[::1]';
}

function validateOAuthUrl(
  label: string,
  raw: string,
  allowInsecure: boolean,
  errors: string[],
  options: { disallowQuery?: boolean } = {}
): URL | undefined {
  try {
    const url = new URL(raw);
    if (url.username || url.password) errors.push(`${label} must not contain userinfo`);
    if (url.hash) errors.push(`${label} must not contain a fragment`);
    if (options.disallowQuery && url.search) errors.push(`${label} must not contain a query string`);
    if (url.protocol !== 'https:') {
      if (!(allowInsecure && url.protocol === 'http:' && isLoopbackUrl(url))) {
        errors.push(`${label} must use HTTPS (loopback HTTP requires allowInsecureHttpForDevelopment=true)`);
      }
    }
    return url;
  } catch {
    errors.push(`${label} must be an absolute URL (got "${raw}")`);
    return undefined;
  }
}

const DEFAULT_DENIED_GLOBS = [
  '**/.env',
  '**/.env.*',
  '**/id_rsa',
  '**/id_ed25519',
  '**/*.pem',
  '**/*.key',
  '**/node_modules/**',
  '**/.git/objects/**',
  '**/.git/folderforge/isolations.json',
  '**/.git/folderforge/isolations.json.*.tmp',
  '**/.git/folderforge/rollbacks/**',
  '**/.folderforge/capsules.json',
  '**/.folderforge/capsules.json.*.tmp',
  '**/.folderforge/capsules.json.lock',
  '**/.folderforge/capability-grants.json',
  '**/.folderforge/capability-grants.json.*.tmp',
  '**/.folderforge/approvals.jsonl',
  '**/.folderforge/audit/**',
  '**/.folderforge/proof-packs/**',
  '**/.folderforge/workflows/**',
  '**/.folderforge/verifications/**',
  '**/.folderforge/agent-loops/**',
  '**/.folderforge/mission-control.json',
  '**/.folderforge/mission-control.json.*.tmp',
  // Retired operator-owned files remain protected if preserved from an older installation.
  '**/.folderforge/rate-limit-settings.json',
  '**/.folderforge/rate-limit-settings.json.*.tmp',
  '**/.folderforge/rate-limit-settings.json.lock',
  '**/.folderforge/fleet.json',
  '**/.folderforge/fleet.json.*.tmp',
  '**/.folderforge/fleet/**',
  '**/.folderforge/control-auth.json',
  '**/.folderforge/control-auth.json.*.tmp',
  '**/.folderforge/quickstart-auth.json',
  '**/.folderforge/quickstart-auth.json.*.tmp',
  '**/.folderforge/quickstart-state.json',
  '**/.folderforge/openai-tunnel-config.json',
  '**/.folderforge/openai-tunnel-config.json.*.tmp',
  '**/.folderforge/undo-vault/**',
  '**/.folderforge/pipeline-runs.json',
  '**/.folderforge/pipeline-runs.json.*.tmp',
];

export function defaultConfig(projectRoot: string): FolderForgeConfig {
  return {
    server: {
      name: 'folderforge',
      transport: 'stdio',
      mcpProtocol: { mode: 'legacy' },
      http: { host: '127.0.0.1', port: 7331, sessionTtlMs: 30 * 60_000 },
      dashboard: { enabled: true, host: '127.0.0.1', port: 7332 },
    },
    workspace: {
      defaultProject: projectRoot,
      allowedDirectories: [projectRoot],
      deniedGlobs: [...DEFAULT_DENIED_GLOBS],
    },
    policy: {
      defaultMode: 'safe',
      approvalTtlMs: 15 * 60 * 1000,
      allowCriticalInDanger: false,
      requireApproval: [
        'git_push',
        'git_commit',
        'file_delete',
        'db_write',
        'shell_high_risk',
        'docker_prune',
      ],
      blockedCommands: [...DEFAULT_BLOCKED],
    },
    audit: {
      durability: 'best-effort',
      requireForHighRisk: true,
      requireForAuthenticatedHttp: true,
    },
    capsule: {
      enforcement: 'optional',
      defaultTtlMs: 60 * 60 * 1000,
      maxTtlMs: 24 * 60 * 60 * 1000,
    },
    terminal: {
      shell: defaultShell(),
      defaultTimeoutMs: 120000,
      maxOutputBytes: 200000,
      envPolicy: 'redact',
      sandbox: {
        mode: 'process',
        requireInDanger: true,
      },
    },
    git: {
      allowCommit: 'approval',
      allowPush: 'approval',
      allowResetHard: false,
    },
    secretScan: {
      entropyEnabled: true,
      minEntropy: 4.0,
      minLength: 20,
    },
    adapters: {
      serena: { enabled: false, command: 'serena', args: [] },
      playwright: packageLocalPlaywrightDef(false),
      desktopCommander: { enabled: false, command: 'npx', args: ['-y', '@wonderwhy-er/desktop-commander@latest'] },
      godot: { enabled: false, godotPath: 'godot', editorPort: 6550, runtimePort: 9090 },
    },
    lsp: {
      enabled: true,
      requestTimeoutMs: 15000,
    },
  };
}

function deepMerge<T>(base: T, override: Partial<T>): T {
  if (override === undefined || override === null) return base;
  if (Array.isArray(base) || Array.isArray(override)) {
    return (override ?? base) as T;
  }
  if (typeof base === 'object' && typeof override === 'object') {
    const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
    for (const [k, v] of Object.entries(override as Record<string, unknown>)) {
      const bv = (base as Record<string, unknown>)[k];
      if (v && typeof v === 'object' && !Array.isArray(v) && bv && typeof bv === 'object') {
        out[k] = deepMerge(bv, v as Record<string, unknown>);
      } else if (v !== undefined) {
        out[k] = v;
      }
    }
    return out as T;
  }
  return (override ?? base) as T;
}

export interface LoadConfigOptions {
  configPath?: string;
  projectRoot?: string;
  /** Private managed-child config bytes already read by the launch handshake. */
  managedConfigSnapshot?: string;
}

export function loadConfig(opts: LoadConfigOptions = {}): FolderForgeConfig {
  const projectRoot = resolve(opts.projectRoot ?? process.cwd());
  let cfg = defaultConfig(projectRoot);

  const candidatePaths = [
    opts.configPath,
    process.env.FOLDERFORGE_CONFIG,
    resolve(projectRoot, 'folderforge.yaml'),
    resolve(projectRoot, '.folderforge.yaml'),
    resolve(projectRoot, '.folderforge/config.yaml'),
  ].filter((p): p is string => Boolean(p));

  if (opts.managedConfigSnapshot !== undefined) {
    try {
      const parsed = parseYaml(opts.managedConfigSnapshot) as Partial<FolderForgeConfig>;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid object');
      cfg = deepMerge(cfg, parsed);
    } catch {
      // The managed child never falls back to defaults or another file. The
      // exact loaded bytes are checked against the controller's generated YAML.
      throw new Error('FLEET_MANAGED_CONFIG_INVALID');
    }
  } else for (const p of candidatePaths) {
    const abs = isAbsolute(p) ? p : resolve(projectRoot, p);
    if (existsSync(abs)) {
      try {
        const raw = readFileSync(abs, 'utf8');
        const parsed = parseYaml(raw) as Partial<FolderForgeConfig>;
        // Retire the legacy call-limit configuration in memory only. Do not
        // rewrite user files or retain the removed key in the effective config.
        if (parsed && typeof parsed === 'object') {
          delete (parsed as Record<string, unknown>).rateLimit;
        }
        cfg = deepMerge(cfg, parsed);
        logger.info({ configPath: abs }, 'Loaded config file');
      } catch (err) {
        logger.warn({ configPath: abs, err: String(err) }, 'Failed to parse config; using defaults');
      }
      break;
    }
  }

  // The private managed launch's generated config, rather than inherited
  // credential/audit env overrides, is the authority contract.
  if (opts.managedConfigSnapshot === undefined) applyEnvironmentOverrides(cfg);
  applyHttpAuthDefaults(cfg);

  // A pinned but uninstalled shell (e.g. terminal.shell: /bin/zsh without zsh)
  // crashes every command spawn with ENOENT — fall back to an existing shell
  // and say so once at load time.
  const shellResolution = resolveExistingShell(cfg.terminal.shell);
  if (shellResolution.fellBack) {
    logger.warn(
      { configured: cfg.terminal.shell, resolved: shellResolution.shell },
      'Configured terminal.shell does not exist on this machine; falling back'
    );
    cfg.terminal.shell = shellResolution.shell;
  }

  // Normalize allowed dirs to absolute.
  cfg.workspace.allowedDirectories = cfg.workspace.allowedDirectories.map((d) =>
    isAbsolute(d) ? resolve(d) : resolve(projectRoot, d)
  );
  if (cfg.workspace.defaultProject) {
    cfg.workspace.defaultProject = resolve(cfg.workspace.defaultProject);
  }
  validateConfig(cfg);
  return cfg;
}

/**
 * Validate a loaded config and throw a single, human-readable error listing
 * every problem found. Catches the common foot-guns (bad enums, negative
 * limits, empty allowlists) early instead of failing deep inside a handler.
 */
export function validateConfig(cfg: FolderForgeConfig): void {
  const errors: string[] = [];
  const modes = ['readonly', 'safe', 'dev', 'danger'];
  if (!modes.includes(cfg.policy.defaultMode)) {
    errors.push(`policy.defaultMode must be one of ${modes.join(', ')} (got "${cfg.policy.defaultMode}")`);
  }
  if (cfg.policy.approvalTtlMs <= 0) {
    errors.push(`policy.approvalTtlMs must be > 0 (got ${cfg.policy.approvalTtlMs})`);
  }
  if (!['required', 'best-effort'].includes(cfg.audit.durability)) {
    errors.push(
      `audit.durability must be "required" or "best-effort" (got "${cfg.audit.durability}")`,
    );
  }
  if (typeof cfg.audit.requireForHighRisk !== 'boolean') {
    errors.push('audit.requireForHighRisk must be a boolean');
  }
  if (typeof cfg.audit.requireForAuthenticatedHttp !== 'boolean') {
    errors.push('audit.requireForAuthenticatedHttp must be a boolean');
  }
  if (!['optional', 'remote', 'all'].includes(cfg.capsule.enforcement)) {
    errors.push('capsule.enforcement must be optional, remote, or all');
  }
  if (!Number.isInteger(cfg.capsule.defaultTtlMs) || cfg.capsule.defaultTtlMs < 1_000) {
    errors.push('capsule.defaultTtlMs must be an integer >= 1000');
  }
  if (!Number.isInteger(cfg.capsule.maxTtlMs) || cfg.capsule.maxTtlMs < cfg.capsule.defaultTtlMs) {
    errors.push('capsule.maxTtlMs must be an integer >= capsule.defaultTtlMs');
  }
  for (const [index, policyFile] of (cfg.policy.files ?? []).entries()) {
    if (typeof policyFile !== 'string' || policyFile.trim().length === 0) {
      errors.push(`policy.files[${index}] must be a non-empty project-relative path`);
    }
  }
  if (!['legacy', 'dual'].includes(cfg.server.mcpProtocol?.mode ?? 'legacy')) {
    errors.push('server.mcpProtocol.mode must be legacy or dual');
  }
  if (!['stdio', 'http'].includes(cfg.server.transport)) {
    errors.push(`server.transport must be "stdio" or "http" (got "${cfg.server.transport}")`);
  }
  if (!Number.isInteger(cfg.server.http.port) || cfg.server.http.port < 1 || cfg.server.http.port > 65535) {
    errors.push(`server.http.port must be an integer from 1 to 65535 (got ${cfg.server.http.port})`);
  }
  if (
    cfg.server.http.sessionTtlMs !== undefined &&
    (!Number.isInteger(cfg.server.http.sessionTtlMs) || cfg.server.http.sessionTtlMs < 1_000)
  ) {
    errors.push('server.http.sessionTtlMs must be an integer >= 1000');
  }
  if (typeof cfg.server.dashboard.enabled !== 'boolean') {
    errors.push('server.dashboard.enabled must be a boolean');
  }
  if (!Number.isInteger(cfg.server.dashboard.port) || cfg.server.dashboard.port < 1 || cfg.server.dashboard.port > 65535) {
    errors.push(`server.dashboard.port must be an integer from 1 to 65535 (got ${cfg.server.dashboard.port})`);
  }
  const httpAuth = cfg.server.http.auth;
  if (httpAuth) {
    if (!['none', 'token', 'oauth'].includes(httpAuth.mode)) {
      errors.push(`server.http.auth.mode must be "none", "token", or "oauth" (got "${httpAuth.mode}")`);
    }
    const hasStaticCredential = Boolean(cfg.server.http.token) || (cfg.server.http.apiKeys?.length ?? 0) > 0;
    if (httpAuth.mode === 'none') {
      if (hasStaticCredential) errors.push('server.http.auth.mode=none conflicts with server.http.token/apiKeys');
      if (cfg.server.http.requireAuth) errors.push('server.http.auth.mode=none conflicts with server.http.requireAuth');
      if (httpAuth.oauth) errors.push('server.http.auth.mode=none conflicts with server.http.auth.oauth');
      if (!['127.0.0.1', '::1', 'localhost'].includes(cfg.server.http.host)) {
        errors.push('server.http.auth.mode=none is only allowed on a loopback host');
      }
    }
    if (httpAuth.mode === 'token' && httpAuth.oauth) {
      errors.push('server.http.auth.mode=token conflicts with server.http.auth.oauth');
    }
    if (httpAuth.mode === 'oauth') {
      if (cfg.server.transport !== 'http') errors.push('server.http.auth.mode=oauth requires server.transport=http');
      if (hasStaticCredential) errors.push('OAuth mode cannot be combined with server.http.token/apiKeys');
      if (cfg.server.http.requireAuth) errors.push('OAuth mode cannot be combined with server.http.requireAuth');
      const oauth = httpAuth.oauth;
      if (!oauth) {
        errors.push('server.http.auth.oauth is required when mode=oauth');
      } else {
        const allowInsecure = Boolean(oauth.allowInsecureHttpForDevelopment);
        const resource = validateOAuthUrl(
          'server.http.auth.oauth.resource',
          oauth.resource,
          allowInsecure,
          errors,
          { disallowQuery: true }
        );
        const issuer = validateOAuthUrl(
          'server.http.auth.oauth.issuer',
          oauth.issuer,
          allowInsecure,
          errors,
          { disallowQuery: true }
        );
        if (oauth.metadataUrl) {
          const metadataUrl = validateOAuthUrl(
            'server.http.auth.oauth.metadataUrl',
            oauth.metadataUrl,
            true,
            errors,
            { disallowQuery: true }
          );
          const metadataPrefix = '/.well-known/oauth-protected-resource';
          if (
            metadataUrl &&
            metadataUrl.pathname !== metadataPrefix &&
            !metadataUrl.pathname.startsWith(`${metadataPrefix}/`)
          ) {
            errors.push(
              'server.http.auth.oauth.metadataUrl must use the /.well-known/oauth-protected-resource path'
            );
          }
        }
        if (allowInsecure && resource && issuer && (!isLoopbackUrl(resource) || !isLoopbackUrl(issuer))) {
          errors.push('allowInsecureHttpForDevelopment only permits loopback issuer and resource URLs');
        }
        if (oauth.jwksUri) validateOAuthUrl('server.http.auth.oauth.jwksUri', oauth.jwksUri, allowInsecure, errors);
        for (const trustedHost of oauth.trustedJwksHosts ?? []) {
          if (
            !trustedHost ||
            trustedHost.includes('://') ||
            trustedHost.includes('/') ||
            trustedHost.includes('@') ||
            /\s/.test(trustedHost)
          ) {
            errors.push(
              `server.http.auth.oauth.trustedJwksHosts entries must be exact host[:port] values (got "${trustedHost}")`
            );
          }
        }
        if (oauth.resourceDocumentation) {
          validateOAuthUrl('server.http.auth.oauth.resourceDocumentation', oauth.resourceDocumentation, allowInsecure, errors);
        }
        if (!['cimd', 'dcr', 'predefined'].includes(oauth.clientRegistration)) {
          errors.push('server.http.auth.oauth.clientRegistration must be cimd, dcr, or predefined');
        }
        if (!oauth.scopes.length) errors.push('server.http.auth.oauth.scopes must not be empty');
        const scopeToken = /^[\x21\x23-\x5B\x5D-\x7E]+$/;
        for (const scope of oauth.scopes) {
          if (!scopeToken.test(scope)) errors.push(`Invalid OAuth scope token: "${scope}"`);
        }
        if (!oauth.scopes.includes(oauth.readScope)) errors.push('OAuth scopes must include readScope');
        if (!oauth.scopes.includes(oauth.writeScope)) errors.push('OAuth scopes must include writeScope');
        const algorithms = oauth.algorithms ?? [];
        if (!algorithms.length) errors.push('server.http.auth.oauth.algorithms must not be empty');
        for (const alg of algorithms) {
          if (alg === 'none' || alg.startsWith('HS')) errors.push(`OAuth JWT algorithm is not allowed: ${alg}`);
        }
        for (const [label, value] of [
          ['clockToleranceSeconds', oauth.clockToleranceSeconds],
          ['requestTimeoutMs', oauth.requestTimeoutMs],
          ['jwksCacheTtlMs', oauth.jwksCacheTtlMs],
          ['jwksCooldownMs', oauth.jwksCooldownMs],
        ] as const) {
          if (value !== undefined && value < 0) errors.push(`server.http.auth.oauth.${label} must be >= 0`);
        }
      }
    }
  }
  if (!cfg.workspace.allowedDirectories.length) {
    errors.push('workspace.allowedDirectories must list at least one directory');
  }
  if (cfg.terminal.maxOutputBytes <= 0) {
    errors.push(`terminal.maxOutputBytes must be > 0 (got ${cfg.terminal.maxOutputBytes})`);
  }
  if (cfg.terminal.defaultTimeoutMs <= 0) {
    errors.push(`terminal.defaultTimeoutMs must be > 0 (got ${cfg.terminal.defaultTimeoutMs})`);
  }
  if (!['redact', 'passthrough'].includes(cfg.terminal.envPolicy)) {
    errors.push(`terminal.envPolicy must be "redact" or "passthrough" (got "${cfg.terminal.envPolicy}")`);
  }
  const terminalSandbox = cfg.terminal.sandbox;
  if (terminalSandbox) {
    if (!['process', 'docker', 'podman'].includes(terminalSandbox.mode)) {
      errors.push('terminal.sandbox.mode must be process, docker, or podman');
    }
    if (typeof terminalSandbox.requireInDanger !== 'boolean') {
      errors.push('terminal.sandbox.requireInDanger must be a boolean');
    }
    if (terminalSandbox.mode !== 'process') {
      if (!terminalSandbox.image || /\s|\0/.test(terminalSandbox.image)) {
        errors.push('terminal.sandbox.image is required and must not contain whitespace');
      } else if (
        terminalSandbox.requireImageDigest !== false &&
        !/@sha256:[a-f0-9]{64}$/i.test(terminalSandbox.image)
      ) {
        errors.push('terminal.sandbox.image must be pinned with @sha256:<64 hex> unless requireImageDigest=false');
      }
    }
    for (const [label, value, min, max] of [
      ['memoryMb', terminalSandbox.memoryMb, 64, 65_536],
      ['pidsLimit', terminalSandbox.pidsLimit, 16, 4096],
      ['tmpfsMb', terminalSandbox.tmpfsMb, 8, 4096],
    ] as const) {
      if (value !== undefined && (!Number.isSafeInteger(value) || value < min || value > max)) {
        errors.push(`terminal.sandbox.${label} must be an integer from ${min} to ${max}`);
      }
    }
    if (
      terminalSandbox.cpus !== undefined &&
      (!Number.isFinite(terminalSandbox.cpus) || terminalSandbox.cpus < 0.1 || terminalSandbox.cpus > 64)
    ) {
      errors.push('terminal.sandbox.cpus must be from 0.1 to 64');
    }
    if (terminalSandbox.network !== undefined && !['none', 'bridge'].includes(terminalSandbox.network)) {
      errors.push('terminal.sandbox.network must be none or bridge');
    }
  }
  if (cfg.secretScan.entropyEnabled) {
    if (cfg.secretScan.minEntropy <= 0) {
      errors.push(`secretScan.minEntropy must be > 0 (got ${cfg.secretScan.minEntropy})`);
    }
    if (cfg.secretScan.minLength <= 0) {
      errors.push(`secretScan.minLength must be > 0 (got ${cfg.secretScan.minLength})`);
    }
  }
  if (cfg.lsp && cfg.lsp.enabled && cfg.lsp.requestTimeoutMs <= 0) {
    errors.push(`lsp.requestTimeoutMs must be > 0 (got ${cfg.lsp.requestTimeoutMs})`);
  }
  if (errors.length) {
    throw new Error(`Invalid FolderForge config:\n  - ${errors.join('\n  - ')}`);
  }
}
