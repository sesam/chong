import { lstatSync } from "node:fs";
import path from "node:path";
import { c } from "../util";
import { pathsInPatch, repo } from "../watch/repo";
import { detectRepoProfile } from "../watch/repo-profile";
import { anyFailed, runChecks } from "../watch/run-checks";
import { akkChangedFiles, akkCommit, detectVcs } from "../watch/vcs";
import { printResults } from "./verify";

const USAGE =
  'usage: chong commit -m "<msg>" [<path>...] [--rm <a,b,...>] [--patch <file>] [--no-verify] [--allow-branch]';

async function isTrackedInHead(cwd: string, file: string): Promise<boolean> {
  const proc = Bun.spawn(["git", "ls-tree", "--name-only", "HEAD", "--", file], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  return code === 0 && out.trim().length > 0;
}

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
    if (a === "-h" || a === "--help") {
      console.log(USAGE);
      return;
    }
    if (a === "-m" || a === "--message") message = argv[++i];
    else if (a.startsWith("--message=")) message = a.slice("--message=".length);
    else if (a === "--rm") removeCsv = argv[++i];
    else if (a.startsWith("--rm=")) removeCsv = a.slice("--rm=".length);
    else if (a === "--patch") patchFile = argv[++i];
    else if (a.startsWith("--patch=")) patchFile = a.slice("--patch=".length);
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

  const vcs = detectVcs(cwd);
  if (vcs?.kind === "akk") {
    if (patchFile || remove.length > 0 || positional.length > 0) {
      console.error(
        c.red("✗ akk repos only support whole-workspace commits — omit <paths>, --rm, and --patch"),
      );
      process.exit(1);
    }
    if (!noVerify) {
      const files = await akkChangedFiles(vcs.root);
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

  // Route positional paths missing on disk into `remove` ONLY if tracked in HEAD (so typos
  // error instead of silently committing nothing), and use `lstatSync` so dangling symlinks
  // are committed rather than deleted.
  const add: string[] = [];
  for (const p of positional) {
    const abs = path.resolve(cwd, p);
    try {
      const st = lstatSync(abs);
      if (st.isDirectory()) {
        console.error(c.red(`✗ ${p}: is a directory — pass individual file paths instead`));
        process.exit(1);
      }
      add.push(p);
    } catch {
      if (await isTrackedInHead(cwd, p)) {
        remove.push(p);
      } else {
        console.error(c.red(`✗ path does not exist and is not tracked in HEAD: ${p}`));
        process.exit(1);
      }
    }
  }

  if (!noVerify) {
    const top = (await repo.isGitRepo(cwd)) ? await repo.topLevel(cwd) : cwd;
    const patchPaths = patchFile ? await pathsInPatch(cwd, patchFile) : [];
    const checkFiles = [...add.map((p) => path.relative(top, path.resolve(cwd, p))), ...patchPaths];
    if (checkFiles.length > 0 || remove.length > 0) {
      const results = await runChecks(top, detectRepoProfile(top).checks, {
        files: checkFiles,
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

  const res = await repo.commit(cwd, { message, add, remove, patchFile, allowBranch });
  if (res.error || !res.sha) {
    console.error(c.red(`✗ ${res.error ?? "commit failed"}`));
    process.exit(1);
  }
  console.log(c.green(`✓ ${res.sha.slice(0, 7)}`) + c.dim(`  ${message.split("\n")[0]}`));
}
