import { join, relative } from "node:path";
import { api } from "../api";
import { git } from "../git";
import { defaultRepo } from "../repo";
import { readState, writeState } from "../state";
import { c, parseArgs, slugify } from "../util";

export async function cmdNew(argv: string[]): Promise<void> {
  const { positional, flags } = parseArgs(argv);
  const title = positional.join(" ").trim();
  if (!title) {
    console.error(c.red('usage: chong new "<title>" [--repo <name>]'));
    process.exit(1);
  }

  const repo = typeof flags.repo === "string" ? flags.repo : await defaultRepo();
  if (!repo) {
    console.error(
      c.red(
        '✗ could not determine repo — pass --repo or add .chong/config.json with { "repo": "..." }',
      ),
    );
    process.exit(1);
  }

  // Verify we are inside a git repo and fetch BEFORE creating the server CL so local failures
  // never leave an orphaned CL on the server.
  const main = await git.mainWorktree();
  await git.fetch();

  const cl = await api.createCL({ title, repo });

  const slug = slugify(title);
  const idLower = cl.id.toLowerCase().replace(/^cl-?/, "");
  const wtRel = join(".chong", "wt", `${idLower}-${slug}`);
  const wtAbs = join(main, wtRel);

  try {
    await git.worktreeAdd(wtAbs, cl.branch, "origin/main");
  } catch (err) {
    await api.abandonCL(cl.id).catch(() => {});
    throw err;
  }

  const state = await readState();
  state.cls[cl.id] = {
    id: cl.id,
    title,
    repo,
    branch: cl.branch,
    worktree: wtRel,
    created_at: new Date().toISOString(),
  };
  await writeState(state);

  const cdTarget = relative(process.cwd(), wtAbs) || ".";
  console.log(c.green(`✓ ${cl.id}  ${title}`));
  console.log(c.dim(`  repo:    ${repo}`));
  console.log(c.dim(`  branch:  ${cl.branch}`));
  console.log("");
  console.log(`  cd ${cdTarget}`);
}
