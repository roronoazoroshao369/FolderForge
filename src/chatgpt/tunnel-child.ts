import type { ChildProcess } from 'node:child_process';

function exited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

function awaitOwnedExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (exited(child)) return Promise.resolve(true);
  return new Promise(resolve => {
    const finish = (observed: boolean) => {
      clearTimeout(timer);
      child.off('exit', onExit);
      resolve(observed);
    };
    const onExit = () => finish(true);
    const timer = setTimeout(() => finish(exited(child)), timeoutMs);
    child.once('exit', onExit);
  });
}

/** Stop only a direct ChildProcess handle created by this supervisor. */
export async function terminateOwnedTunnelChild(
  child: ChildProcess | undefined,
  graceMs = 3_000,
): Promise<boolean> {
  if (!child || child.pid === undefined || exited(child)) return true;
  // Node sets killed when a signal was sent, not when the child has exited.
  // The signal handler may already have sent SIGTERM; still wait for exit.
  if (!child.killed) child.kill('SIGTERM');
  if (await awaitOwnedExit(child, graceMs)) return true;
  if (exited(child)) return true;
  child.kill('SIGKILL');
  return awaitOwnedExit(child, graceMs);
}

/** A failure for one direct child must not skip cleanup of the other. */
export async function settleOwnedTunnelChildren(
  children: ReadonlyArray<ChildProcess | undefined>,
  terminate = terminateOwnedTunnelChild,
): Promise<boolean> {
  const results = await Promise.allSettled(children.map(async child => terminate(child)));
  return results.every(result => result.status === 'fulfilled' && result.value);
}
