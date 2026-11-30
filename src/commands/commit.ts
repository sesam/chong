import { existsSync } from "node:fs";
import path from "node:path";
import { c } from "../util";
import { repo } from "../watch/repo";
import { detectRepoProfile } from "../watch/repo-profile";
import { anyFailed, runChecks } from "../watch/run-checks";
import { akkChangedFiles, akkCommit, detectVcs } from "../watch/vcs";
import { printResults } from "./verify";

const USAGE =
  'usage: chong commit -m "<msg>" [<path>...] [--rm <a,b,...>] [--patch <file>] [--no-verify] [--allow-branch]';

/**
 * Atomic commit that bypasses the shared git index. Safe to run while parallel
 * agents stage/commit in the same worktree — see repo.commit().
 *
 *   chong commit -m "msg" src/a.ts src/b.ts   # commit adds, edits, or deletions
 *   chong commit -m "msg" --rm old.ts,dead.ts # explicit deletions
 *   chong commit -m "msg" --patch hunks.diff  # commit specific hunks (vs HEAD)
 */
export async function cmdCommit(argv: string[]): Promise<void> {
  let message: string | undefined;
  let removeCsv: string | undefined;
  let patchFile: string | undefined;
  const positional: string[] = [];
  let noVerify = false;
  let allowBranch = false;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (a === "-m" || a === "--message") message = argv[++i];
    else if (a === "--rm") removeCsv = argv[++i];
    else if (a === "--patch") patchFile = argv[++i];
    else if (a === "--no-verify") noVerify = true;
    else if (a === "--allow-branch") allowBranch = true;
    else if (a.startsWith("-")) {
      console.error(c.red(`unknown flag: ${a}`));
      console.error(c.dim(USAGE));
      process.exit(1);
    } else positional.push(a);
  }

  if (!message) {
    console.error(c.red(USAGE));
    process.exit(1);
  }

  const cwd = process.cwd();
  const remove = removeCsv
    ? removeCsv
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : [];
  // Route positional paths missing on disk into `remove` so `chong commit -m "msg" <paths>`
  // handles new, modified, and deleted files uniformly without requiring `--rm`.
  const add: string[] = [];
  for (const p of positional) {
    if (existsSync(path.resolve(cwd, p))) add.push(p);
    else remove.push(p);
  }

  const vcs = detectVcs(cwd);
  if (vcs?.kind === "akk") {
    if (!noVerify) {
      const files =
        add.length > 0
          ? add.map((p) => path.relative(vcs.root, path.resolve(cwd, p)))
          : await akkChangedFiles(vcs.root);
      if (files.length > 0) {
        const results = await runChecks(vcs.root, detectRepoProfile(vcs.root).checks, {
          files,
          phase: "commit",
        });
        if (anyFailed(results)) {
          printResults(results);
          console.error(c.red("✗ checks failed — nothing committed."));
          console.error(c.dim("  fix: chong verify --fix   ·   bypass: chong commit --no-verify"));
          process.exit(1);
        }
      }
    }
    const res = await akkCommit(vcs.root, message);
    if (res.error || !res.sha) {
      console.error(c.red(`✗ ${res.error ?? "akk commit failed"}`));
      process.exit(1);
    }
    console.log(c.green(`✓ ${res.sha.slice(0, 7)}`) + c.dim(`  ${message.split("\n")[0]}`));
    return;
  }

  if (!noVerify && add.length > 0) {
    // Commit-phase checks on just the paths being committed. No applicable checks = no-op.
    const top = (await repo.isGitRepo(cwd)) ? await repo.topLevel(cwd) : cwd;
    const rel = add.map((p) => path.relative(top, path.resolve(cwd, p)));
    const results = await runChecks(top, detectRepoProfile(top).checks, {
      files: rel,
      phase: "commit",
    });
    if (anyFailed(results)) {
      printResults(results);
      console.error(c.red("✗ checks failed — nothing committed."));
      console.error(c.dim("  fix: chong verify --fix   ·   bypass: chong commit --no-verify"));
      process.exit(1);
    }
  }

  const res = await repo.commit(cwd, { message, add, remove, patchFile, allowBranch });
  if (res.error || !res.sha) {
    console.error(c.red(`✗ ${res.error ?? "commit failed"}`));
    process.exit(1);
  }
  console.log(c.green(`✓ ${res.sha.slice(0, 7)}`) + c.dim(`  ${message.split("\n")[0]}`));
}
