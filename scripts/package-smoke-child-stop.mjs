export async function stopChild(child) {
  if (!child || child.exitCode !== null) return;
  child.kill('SIGTERM');
  let deadline;
  const exited = await Promise.race([
    new Promise((resolve) => child.once('exit', () => resolve(true))),
    new Promise((resolve) => { deadline = setTimeout(() => resolve(false), 3000); }),
  ]);
  if (exited) clearTimeout(deadline);
  else if (child.exitCode === null) child.kill('SIGKILL');
}
