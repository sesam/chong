import { api } from "../api";
import { git } from "../git";
import { findCLByCwd, readState, worktreeAbsPath, writeState } from "../state";
import { c, parseArgs } from "../util";

export async function cmdAbandon(argv: string[]): Promise<void> {
  const { positional } = parseArgs(argv);
  let id = positional[0];
  if (!id) {
    const found = await findCLByCwd(process.cwd());
    if (!found) {
      console.error(c.red("usage: chong abandon <id>   (or run from inside a worktree)"));
      process.exit(1);
    }
    id = found;
  }

  let state: Awaited<ReturnType<typeof readState>> | null = null;
  try {
    state = await readState();
  } catch {
    // Allow abandoning a remote CL by ID even when run outside a git repo.
  }
  const entry = state?.cls[id];

  let serverOk = true;
  try {
    await api.abandonCL(id);
  } catch (e) {
    serverOk = false;
    console.warn(c.yellow(`  (server abandon failed: ${(e as Error).message})`));
  }

  if (entry && state) {
    const main = await git.mainWorktree();
    process.chdir(main);
    const wtAbs = await worktreeAbsPath(entry);
    try {
      await git.worktreeRemove(wtAbs);
    } catch {
      // worktree already gone
    }
    await git.branchDelete(entry.branch);
    delete state.cls[id];
    await writeState(state);
  } else if (!serverOk) {
    console.error(c.red(`✗ could not abandon ${id} (server failed and no local worktree found)`));
    process.exit(1);
  }

  console.log(c.yellow(`abandoned ${id}`));
}
