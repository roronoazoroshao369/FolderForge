import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

/**
 * A loopback bind is normally safe without authentication because only local
 * processes can reach it. That assumption breaks the moment a tunnel client
 * republishes 127.0.0.1 on a public hostname, which is exactly how a
 * "localhost only" server ends up answering anonymous requests from the
 * internet. We therefore look for tunnel clients before allowing authMode
 * "none".
 */
export const TUNNEL_CLIENT_PATTERNS: ReadonlyArray<{ name: string; pattern: RegExp }> = [
  { name: 'cloudflared', pattern: /(^|[/\s"])cloudflared(?:\.exe)?(["\s]|$)/i },
  { name: 'ngrok', pattern: /(^|[/\s"])ngrok(?:\.exe)?(["\s]|$)/i },
  { name: 'localtunnel', pattern: /(?:(^|[/\s])(localtunnel|lt)\s+--port|localtunnel-bridge(?:\.[cm]?[jt]s)?\s+.*--port)/ },
  { name: 'tailscale-funnel', pattern: /tailscale(?:\.exe)?\s+(funnel|serve)/i },
  { name: 'bore', pattern: /(^|[/\s"])bore(?:\.exe)?["']?\s+local/i },
  { name: 'frpc', pattern: /(^|[/\s"])frpc(?:\.exe)?(["\s]|$)/i },
  { name: 'localhost-run', pattern: /\bssh(?:\.exe)?\b.*-R\s*\S*:(?:127\.0\.0\.1|localhost|\[::1\]):\d+.*localhost\.run/i },
  { name: 'pinggy', pattern: /\bssh(?:\.exe)?\b.*-R\s*\S*:(?:127\.0\.0\.1|localhost|\[::1\]):\d+.*pinggy\.io/i },
  { name: 'serveo', pattern: /\bssh(?:\.exe)?\b.*-R\s*\S*:(?:127\.0\.0\.1|localhost|\[::1\]):\d+.*serveo\.net/i },
];

export interface TunnelExposure {
  /** True when at least one known tunnel client is running on this host. */
  exposed: boolean;
  /** Names of the detected tunnel clients, sorted and de-duplicated. */
  clients: string[];
  /** Ports positively identified as being published by a running tunnel client. */
  exposedPorts: number[];
  /** True when the host scan failed or a detected client's published ports could not be determined. */
  unknownExposure: boolean;
}

type ConfigReader = (path: string) => string | null;

function isLoopbackHostname(hostname: string): boolean {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]';
}

/** Parse a URL and return the loopback port it targets, or null when not loopback. */
function loopbackUrlPort(raw: string): number | null {
  try {
    const url = new URL(raw);
    if (!isLoopbackHostname(url.hostname)) return null;
    const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
    return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
  } catch {
    return null;
  }
}

/** Extract the value of a CLI flag: --flag value, --flag=value, quoted forms allowed. */
function readFlagValue(source: string, flag: string): string | undefined {
  const match = new RegExp(`${flag}[=\\s]+(?:"([^"]+)"|'([^']+)'|(\\S+))`).exec(source);
  return match ? (match[1] ?? match[2] ?? match[3]) : undefined;
}

/** Extract the host ports one tunnel command line publishes (best-effort, per client). */
function extractPublishedPorts(
  name: string,
  line: string,
  readConfig: ConfigReader | undefined,
): { ports: number[]; unknown: boolean } {
  const ports = new Set<number>();
  const addPort = (raw: string | number | undefined): void => {
    const port = Number(raw);
    if (Number.isInteger(port) && port >= 1 && port <= 65535) ports.add(port);
  };

  switch (name) {
    case 'cloudflared': {
      // Quick tunnel: cloudflared tunnel --url http://127.0.0.1:7410
      const urlFlag = readFlagValue(line, '--url');
      if (urlFlag) {
        // A non-loopback or portless target republishes no loopback port.
        const port = loopbackUrlPort(urlFlag);
        if (port !== null) addPort(port);
        return { ports: [...ports], unknown: false };
      }
      // Named tunnel: cloudflared tunnel --config <file> run <name>
      const configPath = readFlagValue(line, '--config');
      if (configPath) {
        const config = readConfig ? readConfig(configPath) : null;
        if (config === null || config === undefined) return { ports: [], unknown: true };
        for (const cfgLine of config.split('\n')) {
          // ingress rules: "  - service: http://127.0.0.1:7410" (http_status:404 catch-alls yield nothing)
          const idx = cfgLine.indexOf('service:');
          if (idx === -1) continue;
          const port = loopbackUrlPort(cfgLine.slice(idx + 'service:'.length).trim());
          if (port !== null) addPort(port);
        }
        return { ports: [...ports], unknown: false };
      }
      // `cloudflared tunnel run --token …`: routing is decided server-side; cannot inspect.
      return { ports: [], unknown: true };
    }
    case 'ngrok': {
      const target = /\bngrok\s+(?:http|tcp|tls)\s+(\S+)/i.exec(line);
      const arg = target?.[1];
      if (arg) {
        if (/^\d+$/.test(arg)) {
          addPort(arg);
          return { ports: [...ports], unknown: false };
        }
        const hostPort = /:(\d+)$/.exec(arg);
        if (hostPort) {
          addPort(hostPort[1]);
          return { ports: [...ports], unknown: false };
        }
      }
      return { ports: [], unknown: true };
    }
    case 'localtunnel': {
      const port = /--port\s+(\d+)/.exec(line);
      if (port) {
        addPort(port[1]);
        return { ports: [...ports], unknown: false };
      }
      return { ports: [], unknown: true };
    }
    case 'bore': {
      const port = /\bbore(?:\.exe)?["']?\s+local\s+(\d+)/i.exec(line);
      if (port) {
        addPort(port[1]);
        return { ports: [...ports], unknown: false };
      }
      return { ports: [], unknown: true };
    }
    case 'tailscale-funnel': {
      const directPort = /\btailscale(?:\.exe)?\s+(?:funnel|serve)\s+(\d+)\b/i.exec(line);
      if (directPort) {
        addPort(directPort[1]);
        return { ports: [...ports], unknown: false };
      }
      for (const token of line.split(/\s+/)) {
        const port = token.startsWith('http') ? loopbackUrlPort(token) : null;
        if (port !== null) {
          addPort(port);
          return { ports: [...ports], unknown: false };
        }
      }
      return { ports: [], unknown: true };
    }
    case 'localhost-run':
    case 'pinggy':
    case 'serveo': {
      const sshPort = /-R\s*\S*:(?:127\.0\.0\.1|localhost|\[::1\]):(\d+)/i.exec(line);
      if (sshPort) {
        addPort(sshPort[1]);
        return { ports: [...ports], unknown: false };
      }
      return { ports: [], unknown: true };
    }
    case 'frpc': {
      const configPath = readFlagValue(line, '-c') ?? readFlagValue(line, '--config');
      if (configPath) {
        const config = readConfig ? readConfig(configPath) : null;
        if (config === null || config === undefined) return { ports: [], unknown: true };
        for (const cfgLine of config.split('\n')) {
          const localPort = /^\s*(?:localPort|local_port)\s*=\s*(\d+)/.exec(cfgLine);
          if (localPort) addPort(localPort[1]);
        }
        return { ports: [...ports], unknown: false };
      }
      return { ports: [], unknown: true };
    }
    default:
      return { ports: [], unknown: true };
  }
}

/** Pure matcher over process command lines, kept separate so it is testable. */
export function detectTunnelExposureFrom(
  processLines: readonly string[],
  readConfig?: ConfigReader,
): TunnelExposure {
  const clients = new Set<string>();
  const exposedPorts = new Set<number>();
  let unknownExposure = false;
  for (const line of processLines) {
    for (const { name, pattern } of TUNNEL_CLIENT_PATTERNS) {
      if (pattern.test(line)) {
        clients.add(name);
        const { ports, unknown } = extractPublishedPorts(name, line, readConfig);
        for (const port of ports) exposedPorts.add(port);
        if (unknown) unknownExposure = true;
      }
    }
  }
  return {
    exposed: clients.size > 0,
    clients: [...clients].sort(),
    exposedPorts: [...exposedPorts].sort((a, b) => a - b),
    unknownExposure,
  };
}

// tasklist CSV provides image names only. A recognized client may publish any
// local port, so absence of command-line arguments cannot be treated as safe.
function detectTasklistExposure(stdout: string): TunnelExposure {
  const names: ReadonlyMap<string, string> = new Map([
    ['cloudflared.exe', 'cloudflared'], ['ngrok.exe', 'ngrok'],
    ['localtunnel.exe', 'localtunnel'], ['lt.exe', 'localtunnel'],
    ['tailscale.exe', 'tailscale-funnel'], ['tailscaled.exe', 'tailscale-funnel'],
    ['bore.exe', 'bore'], ['frpc.exe', 'frpc'],
  ]);
  const clients = new Set<string>();
  let malformed = false;
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    // /fo csv /nh: image name, PID, session name, session number, memory.
    const row = /^"([^"]+)","(\d+)","[^"]*","[^"]*","[^"]*"$/.exec(line.trim());
    if (!row?.[1]) { malformed = true; continue; }
    const client = names.get(row[1].toLowerCase());
    if (client) clients.add(client);
  }
  return { exposed: clients.size > 0, clients: [...clients].sort(), exposedPorts: [],
    unknownExposure: malformed || clients.size > 0 };
}

function readConfigSafe(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

/** A failed host scan cannot certify absence of exposure. */
export function detectTunnelExposure(): TunnelExposure {
  const unknown: TunnelExposure = { exposed: false, clients: [], exposedPorts: [], unknownExposure: true };
  try {
    const res =
      process.platform === 'win32'
        ? spawnSync('tasklist', ['/fo', 'csv', '/nh'], { encoding: 'utf8', timeout: 3000 })
        : spawnSync('ps', ['-eo', 'args='], { encoding: 'utf8', timeout: 3000 });
    if (res.error || res.status !== 0 || typeof res.stdout !== 'string' || !res.stdout.trim()) return unknown;
    // Windows tasklist yields image names without arguments, so published ports
    // cannot be determined there and any detected client stays conservative.
    return process.platform === 'win32'
      ? detectTasklistExposure(res.stdout)
      : detectTunnelExposureFrom(res.stdout.split('\n'), readConfigSafe);
  } catch {
    return unknown;
  }
}
