import { delimiter, dirname, join } from "node:path";
import { homedir } from "node:os";

function defaultTunnelBinDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
): string {
  const explicit = env.FOLDERFORGE_TUNNEL_BIN_DIR?.trim();
  if (explicit) return explicit;
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA?.trim() || join(homedir(), "AppData", "Local");
    return join(localAppData, "FolderForge", "tunnel-bin");
  }
  if (platform === "darwin") {
    return join(homedir(), "Library", "Caches", "FolderForge", "tunnel-bin");
  }
  const xdg = env.XDG_CACHE_HOME?.trim() || join(homedir(), ".cache");
  return join(xdg, "FolderForge", "tunnel-bin");
}

/**
 * Keep child commands on the same Node.js runtime as the FolderForge process
 * and include FolderForge's managed tunnel binary cache + Windows OpenSSH on PATH.
 */
export function ensureRuntimeNodeOnPath(
  env: NodeJS.ProcessEnv = process.env,
  execPath = process.execPath,
): string {
  const runtimeBin = dirname(execPath);
  const tunnelBin = defaultTunnelBinDir(env);
  const entries = (env.PATH ?? "").split(delimiter).filter(Boolean);

  if (!entries.includes(tunnelBin)) {
    entries.unshift(tunnelBin);
  }
  if (!entries.includes(runtimeBin)) {
    entries.unshift(runtimeBin);
  }
  if (process.platform === "win32") {
    const winOpenSsh = "C:\\Windows\\System32\\OpenSSH";
    if (!entries.some((e) => e.toLowerCase() === winOpenSsh.toLowerCase())) {
      entries.push(winOpenSsh);
    }
  }

  env.PATH = entries.join(delimiter);
  return env.PATH ?? runtimeBin;
}
