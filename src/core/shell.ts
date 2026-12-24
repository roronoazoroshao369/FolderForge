import { existsSync } from 'node:fs';

/** Return the platform default shell without assuming a Unix filesystem. */
export function defaultShell(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env
): string {
  if (platform === 'win32') return env.ComSpec ?? env.COMSPEC ?? 'cmd.exe';
  // Trust $SHELL only when the binary actually exists: a stale entry (e.g. a
  // shell that was uninstalled later) makes every spawn fail with ENOENT.
  if (env.SHELL && existsSync(env.SHELL)) return env.SHELL;
  if (existsSync('/bin/bash')) return '/bin/bash';
  return '/bin/sh';
}

/**
 * Resolve a configured shell to one that exists on this machine. A pinned but
 * uninstalled shell (e.g. `terminal.shell: /bin/zsh` without zsh) would
 * otherwise crash every command spawn with ENOENT.
 */
export function resolveExistingShell(
  shell: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env
): { shell: string; fellBack: boolean } {
  if (platform === 'win32') return { shell, fellBack: false };
  if (existsSync(shell)) return { shell, fellBack: false };
  return { shell: defaultShell(platform, env), fellBack: true };
}

function shellName(shell: string): string {
  return shell.replace(/\\/g, '/').split('/').at(-1)?.toLowerCase() ?? '';
}

function isCmdShell(shell: string, platform: NodeJS.Platform): boolean {
  const name = shellName(shell);
  return name === 'cmd' || name === 'cmd.exe' || (platform === 'win32' && !name);
}

/**
 * Child-process options required when argv is already encoded for the selected
 * shell. Node must not quote cmd.exe argv a second time or `/s /c` receives the
 * backslashes/quotes literally and changes the command's exit behavior.
 */
export function shellSpawnOptions(
  shell: string,
  platform: NodeJS.Platform = process.platform
): { windowsVerbatimArguments?: true } {
  return platform === 'win32' && isCmdShell(shell, platform)
    ? { windowsVerbatimArguments: true }
    : {};
}

/**
 * Build argv for executing one command through a configured shell.
 *
 * The command is passed as a single argument rather than interpolated into a
 * wrapper string. Policy classification still happens before this helper is
 * used by callers.
 */
export function shellCommandArgs(
  shell: string,
  command: string,
  platform: NodeJS.Platform = process.platform
): string[] {
  const name = shellName(shell);

  if (isCmdShell(shell, platform)) {
    // With /s /c, cmd.exe strips the outermost quote pair. Commands that begin
    // with a quoted executable therefore need one additional wrapper pair so the
    // executable and its following quoted arguments remain intact.
    const wrapped = command.trimStart().startsWith('"') ? `"${command}"` : command;
    return ['/d', '/s', '/c', wrapped];
  }

  if (
    name === 'powershell' ||
    name === 'powershell.exe' ||
    name === 'pwsh' ||
    name === 'pwsh.exe'
  ) {
    return ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command];
  }

  // Do not start a login shell here. Login startup files can overwrite the
  // governed server PATH and silently downgrade child commands to an older
  // system Node.js than the runtime executing FolderForge.
  return ['-c', command];
}

/** Quote one literal argument for a configured shell command string. */
export function quoteShellArg(
  shell: string,
  value: string,
  platform: NodeJS.Platform = process.platform
): string {
  const name = shellName(shell);

  if (isCmdShell(shell, platform)) {
    // Double percent signs to prevent environment-variable expansion. Double
    // quotes are not valid in Windows path components, but may occur in other
    // literal args, where cmd treats a doubled quote as a literal quote.
    return `"${value.replace(/%/g, '%%').replace(/"/g, '""')}"`;
  }

  if (
    name === 'powershell' ||
    name === 'powershell.exe' ||
    name === 'pwsh' ||
    name === 'pwsh.exe'
  ) {
    return `'${value.replace(/'/g, "''")}'`;
  }

  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export type PreferredShellKind = 'default' | 'powershell' | 'pwsh' | 'bash' | 'cmd';

/**
 * Resolve an optional caller-requested shell kind (`powershell`, `pwsh`, `bash`, `cmd`)
 * to an executable shell binary on the current platform while preserving configured defaults.
 */
export function resolvePreferredShell(
  shellKind: PreferredShellKind | undefined,
  configuredShell: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (!shellKind || shellKind === 'default') {
    return resolveExistingShell(configuredShell, platform, env).shell;
  }
  if (shellKind === 'cmd') {
    return platform === 'win32' ? (env.ComSpec ?? env.COMSPEC ?? 'cmd.exe') : resolveExistingShell(configuredShell, platform, env).shell;
  }
  if (shellKind === 'powershell' || shellKind === 'pwsh') {
    if (platform === 'win32') {
      if (shellKind === 'pwsh') {
        const pwshCandidates = [
          'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
          'C:\\Program Files (x86)\\PowerShell\\7\\pwsh.exe',
        ];
        for (const cand of pwshCandidates) {
          if (existsSync(cand)) return cand;
        }
      }
      const sysRoot = env.SystemRoot ?? env.SYSTEMROOT ?? 'C:\\Windows';
      const ps5 = `${sysRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
      return existsSync(ps5) ? ps5 : 'powershell.exe';
    }
    if (existsSync('/usr/bin/pwsh')) return '/usr/bin/pwsh';
    if (existsSync('/usr/local/bin/pwsh')) return '/usr/local/bin/pwsh';
    return resolveExistingShell(configuredShell, platform, env).shell;
  }
  // shellKind === 'bash'
  if (platform !== 'win32') {
    if (existsSync('/bin/bash')) return '/bin/bash';
    if (existsSync('/usr/bin/bash')) return '/usr/bin/bash';
    return resolveExistingShell(configuredShell, platform, env).shell;
  }
  const gitBashCandidates = [
    'C:\\Program Files\\Git\\bin\\bash.exe',
    'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
  ];
  for (const cand of gitBashCandidates) {
    if (existsSync(cand)) return cand;
  }
  return resolveExistingShell(configuredShell, platform, env).shell;
}

/**
 * Normalize PowerShell invocations on Windows so UTF-8 Vietnamese/Unicode output never
 * garbles and bare `npm`/`npx`/`pnpm`/`yarn` tokens bypass `.ps1` ExecutionPolicy blocks.
 */
export function prepareCrossPlatformShellCommand(
  shell: string,
  command: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const name = shellName(shell);
  const isPs =
    name === 'powershell' ||
    name === 'powershell.exe' ||
    name === 'pwsh' ||
    name === 'pwsh.exe';
  if (platform !== 'win32' || !isPs) {
    return command;
  }
  const normalizedPkgBins = command.replace(
    /(^|[;&|(\s])(npm|npx|pnpm|yarn)(?=\s|$)/gm,
    '$1$2.cmd',
  );
  return `[Console]::InputEncoding = [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ${normalizedPkgBins}`;
}

