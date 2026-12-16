import { api } from "../api";
import { readState } from "../state";
import { c } from "../util";

export async function cmdStatus(_argv: string[]): Promise<void> {
  let state: Awaited<ReturnType<typeof readState>> = { cls: {} };
  try {
    state = await readState();
  } catch {
    // Outside a git repo — still show open remote CLs.
  }
  const localIds = new Set(Object.keys(state.cls));

  let remoteOpen: Awaited<ReturnType<typeof api.listCLs>> = [];
  let remoteErr: string | null = null;
  try {
    const all = await api.listCLs({});
    remoteOpen = all.filter((cl) => cl.status !== "LIVE" && cl.status !== "ABANDONED");
  } catch (e) {
    remoteErr = (e as Error).message;
  }

  if (localIds.size === 0) {
    if (remoteErr) {
      console.error(c.red(`✗ ${remoteErr}`));
      process.exit(1);
    }
    if (remoteOpen.length === 0) {
      console.log(c.dim("no open chongs"));
      return;
    }
    for (const cl of remoteOpen) {
      console.log(`  ${c.bold(cl.id)}  ${pad(cl.status, 12)}  ${cl.title}`);
    }
    return;
  }

  const remoteById = new Map(remoteOpen.map((cl) => [cl.id, cl]));
  for (const id of localIds) {
    const local = state.cls[id];
    let status = remoteById.get(id)?.status ?? "?";
    if (status === "?") {
      try {
        const remote = await api.getCL(id);
        status = remote.status;
      } catch {
        status = "OFFLINE";
      }
    }
    console.log(`  ${c.bold(id)}  ${pad(status, 12)}  ${local.title}`);
    console.log(c.dim(`         ${local.worktree}`));
  }
  for (const cl of remoteOpen) {
    if (localIds.has(cl.id)) continue;
    console.log(`  ${c.bold(cl.id)}  ${pad(cl.status, 12)}  ${cl.title}  ${c.dim("(remote)")}`);
  }
}

function pad(s: string, n: number): string {
  return s.length >= n ? s : s + " ".repeat(n - s.length);
}
