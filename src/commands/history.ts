import { api } from "../api";
import { defaultRepo } from "../repo";
import { c, parseArgs } from "../util";

export async function cmdHistory(argv: string[]): Promise<void> {
  const { flags } = parseArgs(argv);
  const repo = typeof flags.repo === "string" ? flags.repo : (await defaultRepo()) || undefined;
  const author = typeof flags.author === "string" ? flags.author : undefined;
  const list = await api.history({ repo, author });

  if (list.length === 0) {
    console.log(c.dim("no commits"));
    return;
  }

  for (const commit of list.slice(0, 20)) {
    const tag = commit.cl_id ? c.cyan(commit.cl_id) : c.dim("       ");
    const subject = (commit.message ?? "").split("\n")[0];
    const shaShort = commit.sha ? commit.sha.slice(0, 7) : "-------";
    console.log(`  ${shaShort}  ${tag}  ${subject}`);
    console.log(c.dim(`           ${commit.author}  ${commit.date}`));
  }
}
