import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/** Use the Playwright registry first. Only ordinary local behavior tests may use another cached build. */
export function resolveChromiumExecutable(
  cache: string,
  executablePath: () => string,
  requirePinned: boolean,
): string | undefined {
  try {
    const p = executablePath();
    if (existsSync(p)) return p;
  } catch {
    // An unavailable registry is not a pin.
  }
  if (requirePinned || !existsSync(cache)) return undefined;
  const builds = readdirSync(cache)
    .filter((d) => /^chromium(?:_headless_shell)?-\d+$/.test(d))
    .sort((a, b) => Number(b.match(/\d+$/)![0]) - Number(a.match(/\d+$/)![0]));
  for (const build of builds) {
    for (const rel of [
      'chrome-linux/chrome',
      'chrome-linux64/chrome',
      'chrome-linux/headless_shell',
      'chrome-linux64/headless_shell',
    ]) {
      const p = join(cache, build, rel);
      if (existsSync(p)) return p;
    }
  }
  return undefined;
}
