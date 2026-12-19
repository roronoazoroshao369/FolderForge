import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { isAbsolute, normalize } from 'node:path';
import type { ToolPrincipal } from '../core/types.js';
import type { ManagedAuthorizedRunContext, ManagedWorkspaceLaunch } from '../workspace/workspace-context.js';

/** Actual loaded child profile, sent only over the directly inherited IPC channel. */
export interface FleetIpcReady {
  pid: number;
  projectRoot: string;
  toolsPreset: string;
  policyMode: string;
  terminalExecution: 'trusted-host';
  authMode: 'token' | 'api-key';
  tokenSha256: string;
  /** Exact config bytes parsed into the child's effective startup configuration. */
  configSha256: string;
  host: '127.0.0.1';
  port: number;
  protocolMode: 'legacy' | 'dual';
  allowedDirectories: readonly string[];
  dashboardEnabled: false;
  transport: 'http';
}

export type FleetAuthorizeManaged = (
  launch: ManagedWorkspaceLaunch, credentialSha256: string, principal: ToolPrincipal,
) => ManagedAuthorizedRunContext;

/** Parent-issued, immutable directory identity for pre-initialization checks. */
export type FleetPreflightAttachment = Readonly<Pick<ManagedWorkspaceLaunch,
  'canonicalRoot' | 'workspaceFingerprint'>>;

export const FLEET_MANAGED_IPC_FLAG = '--fleet-managed-ipc';
const PREFLIGHT = 'ff-fleet-preflight';
const READY = 'ff-fleet-ready';
const AUTHORIZE = 'ff-fleet-authorize';
const RESPONSE = 'ff-fleet-response';
const AUTHORITY_DENIED = 'FLEET_MANAGED_AUTHORITY_DENIED';
const IPC_UNAVAILABLE = 'FLEET_MANAGED_IPC_UNAVAILABLE';
const SHA = /^[0-9a-f]{64}$/;

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function matchingReady(value: unknown, launch: ManagedWorkspaceLaunch, port: number, configSha256: string): boolean {
  const ready = object(value);
  return ready !== undefined && ready.pid === launch.pid && ready.projectRoot === launch.canonicalRoot &&
    ready.toolsPreset === launch.toolsPreset && ready.policyMode === launch.policyMode &&
    ready.terminalExecution === launch.terminalExecution && ready.authMode === launch.authMode &&
    ready.tokenSha256 === launch.tokenSha256 && ready.configSha256 === configSha256 &&
    ready.host === '127.0.0.1' && ready.port === port &&
    ready.protocolMode === 'legacy' && ready.dashboardEnabled === false && ready.transport === 'http' &&
    Array.isArray(ready.allowedDirectories) && ready.allowedDirectories.length === 1 &&
    ready.allowedDirectories[0] === launch.canonicalRoot;
}

/**
 * Controller-private channel + immutable launch. The child never selects the
 * Fleet instance, lease, grant, process session or expected credential. This
 * is a trusted same-host control-plane protocol, not OS isolation.
 */
export class FleetIpcAuthority {
  private preflightState = false;
  private readyState = false;
  private closed = false;

  constructor(
    private readonly child: ChildProcess,
    private readonly launch: ManagedWorkspaceLaunch,
    private readonly port: number,
    private readonly configSha256: string,
    private readonly assertCurrent: () => void,
    private readonly authorize: FleetAuthorizeManaged,
  ) {
    if (!child.connected || child.pid !== launch.pid) throw new Error(IPC_UNAVAILABLE);
    child.on('message', this.onMessage);
    child.once('disconnect', this.close);
    child.once('exit', this.close);
    child.once('error', this.close);
  }

  /** This proof cannot survive disconnect, process exit or persisted authority drift. */
  isReady(): boolean {
    if (!this.readyState) return false;
    try { this.assertLaunchCurrent(); return true; } catch { return false; }
  }

  /** Supervision also needs to check a not-yet-ready launch without treating
   * its ordinary startup as revocation or letting same-tuple reapproval revive it. */
  assertLaunchCurrent(): void {
    if (this.closed || !this.child.connected || this.child.pid !== this.launch.pid) throw new Error(IPC_UNAVAILABLE);
    this.assertCurrent();
  }

  private readonly close = (): void => {
    if (this.closed) return;
    this.closed = true;
    this.preflightState = false;
    this.readyState = false;
    this.child.removeListener('message', this.onMessage);
    this.child.removeListener('disconnect', this.close);
    this.child.removeListener('exit', this.close);
    this.child.removeListener('error', this.close);
  };

  /** Called only after a durable stop/replacement fence. The child loses its channel proof. */
  dispose(): void {
    this.close();
    if (this.child.connected) {
      try { this.child.disconnect(); } catch { /* A concurrent exit already invalidates authority. */ }
    }
  }

  private readonly onMessage = (message: unknown): void => {
    const request = object(message);
    if (!request || (request.type !== PREFLIGHT && request.type !== READY && request.type !== AUTHORIZE) ||
        typeof request.requestId !== 'string') return;
    if (this.closed || !this.child.connected) return;
    const requestId = request.requestId;
    try {
      if (request.type === PREFLIGHT) {
        if (this.preflightState || request.pid !== this.launch.pid || request.configSha256 !== this.configSha256) {
          throw new Error(AUTHORITY_DENIED);
        }
        this.assertCurrent();
        this.preflightState = true;
        this.respond({ type: RESPONSE, requestId, ok: true, result: {
          canonicalRoot: this.launch.canonicalRoot,
          workspaceFingerprint: this.launch.workspaceFingerprint,
        } satisfies FleetPreflightAttachment });
      } else if (request.type === READY) {
        if (!this.preflightState || this.readyState || !matchingReady(request.profile, this.launch, this.port, this.configSha256)) throw new Error(AUTHORITY_DENIED);
        this.assertCurrent();
        this.readyState = true;
        this.respond({ type: RESPONSE, requestId, ok: true });
      } else {
        const principal = object(request.principal);
        const digest = request.credentialSha256;
        if (!this.isReady() || typeof digest !== 'string' || !SHA.test(digest) || digest !== this.launch.tokenSha256 ||
            !principal || principal.role !== 'agent' || principal.authMode !== 'token' || typeof principal.id !== 'string') {
          throw new Error(AUTHORITY_DENIED);
        }
        // Transport passes an authenticated server-side principal and full digest;
        // the resolver rechecks current grant/lease/profile and exact identity.
        const result = this.authorize(this.launch, digest, principal as unknown as ToolPrincipal);
        this.respond({ type: RESPONSE, requestId, ok: true, result });
      }
    } catch {
      // Never serialize a raw exception, token, grant-store path or owner secret.
      this.respond({ type: RESPONSE, requestId, ok: false, error: AUTHORITY_DENIED });
    }
  };

  private respond(message: object): void {
    if (!this.child.connected) return;
    try {
      this.child.send(message, (error) => { if (error) this.close(); });
    } catch { this.close(); }
  }
}

type Pending = { resolve: (result: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> };

/** Child-side authority client. There is no fallback when the private channel is absent. */
export class FleetIpcClient {
  private readonly pending = new Map<string, Pending>();
  private preflightState = false;
  private readyState = false;
  private closed = false;

  constructor() {
    if (!process.connected || typeof process.send !== 'function') throw new Error(IPC_UNAVAILABLE);
    process.on('message', this.onMessage);
    process.once('disconnect', this.close);
  }

  /** Authorize exact snapshot bytes before parsing any runtime configuration. */
  async preflight(configSha256: string): Promise<FleetPreflightAttachment> {
    if (this.preflightState || !SHA.test(configSha256)) throw new Error(AUTHORITY_DENIED);
    const result = object(await this.request(PREFLIGHT, { pid: process.pid, configSha256 }));
    if (this.closed || !process.connected) throw new Error(IPC_UNAVAILABLE);
    if (!result || Object.keys(result).length !== 2 ||
        typeof result.canonicalRoot !== 'string' || !isAbsolute(result.canonicalRoot) ||
        normalize(result.canonicalRoot) !== result.canonicalRoot ||
        typeof result.workspaceFingerprint !== 'string' || !/^\d+:\d+:\d+$/.test(result.workspaceFingerprint)) {
      throw new Error(AUTHORITY_DENIED);
    }
    this.preflightState = true;
    return Object.freeze({ canonicalRoot: result.canonicalRoot, workspaceFingerprint: result.workspaceFingerprint });
  }

  async ready(profile: FleetIpcReady): Promise<void> {
    if (!this.preflightState || this.readyState || profile.pid !== process.pid) throw new Error(AUTHORITY_DENIED);
    await this.request(READY, { profile });
    if (this.closed || !process.connected) throw new Error(IPC_UNAVAILABLE);
    this.readyState = true;
  }

  isReady(): boolean { return !this.closed && this.readyState && process.connected === true; }

  async authorize(principal: ToolPrincipal, credentialSha256: string): Promise<ManagedAuthorizedRunContext> {
    if (!this.isReady() || !SHA.test(credentialSha256)) throw new Error(AUTHORITY_DENIED);
    const result = await this.request(AUTHORIZE, { principal, credentialSha256 });
    if (!this.isReady() || !object(result)) throw new Error(AUTHORITY_DENIED);
    return result as ManagedAuthorizedRunContext;
  }

  private readonly close = (): void => {
    if (this.closed) return;
    this.closed = true;
    this.preflightState = false;
    this.readyState = false;
    process.removeListener('message', this.onMessage);
    for (const item of this.pending.values()) {
      clearTimeout(item.timer);
      item.reject(new Error(IPC_UNAVAILABLE));
    }
    this.pending.clear();
  };

  private readonly onMessage = (message: unknown): void => {
    const reply = object(message);
    if (!reply || reply.type !== RESPONSE || typeof reply.requestId !== 'string') return;
    const pending = this.pending.get(reply.requestId);
    if (!pending) return;
    this.pending.delete(reply.requestId);
    clearTimeout(pending.timer);
    if (reply.ok === true) pending.resolve(reply.result);
    else pending.reject(new Error(AUTHORITY_DENIED));
  };

  private request(type: string, body: object): Promise<unknown> {
    if (this.closed || !process.connected || typeof process.send !== 'function') return Promise.reject(new Error(IPC_UNAVAILABLE));
    return new Promise((resolve, reject) => {
      const requestId = randomUUID();
      // Protocol deadline, not a call-count or inventory limit. A dead/unresponsive
      // parent cannot leave a dispatch waiting indefinitely on authority.
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error(IPC_UNAVAILABLE));
      }, 5_000);
      this.pending.set(requestId, { resolve, reject, timer });
      try {
        process.send!({ type, requestId, ...body }, (error) => { if (error) this.close(); });
      } catch { this.close(); }
    });
  }
}
