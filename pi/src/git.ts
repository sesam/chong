import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { reposDir, workDir } from "./config";

const GIT_TIMEOUT_MS = 5 * 60 * 1_000;
const REPO_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

/** Serialize mutating operations (`squashMerge` / `ensureRepo`) per repository. */
const repoLocks = new Map<string, Promise<unknown>>();

function withRepoLock<T>(repo: string, fn: () => Promise<T>): Promise<T> {
  const prev = repoLocks.get(repo) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const cleanup = next.finally(() => {
    if (repoLocks.get(repo) === cleanup) repoLocks.delete(repo);
  });
  repoLocks.set(repo, cleanup);
  return next;
}

export function assertValidRepoName(repo: string): string {
  if (!REPO_NAME_RE.test(repo) || repo.includes("..")) {
    throw new Error(`invalid repo name: ${repo}`);
  }
  return repo;
}

async function run(
  cmd: string[],
  opts: { cwd?: string; env?: Record<string, string> } = {},
): Promise<string> {
  const proc = Bun.spawn(cmd, {
    cwd: opts.cwd,
    env: opts.env
      ? { ...process.env, GIT_TERMINAL_PROMPT: "0", ...opts.env }
      : { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    stdout: "pipe",
    stderr: "pipe",
    timeout: GIT_TIMEOUT_MS,
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (proc.signalCode !== null && proc.killed) {
    throw new Error(`${cmd.join(" ")} timed out`);
  }
  if (code !== 0) {
    throw new Error(`${cmd.join(" ")} exited ${code}\n${err.trim()}`);
  }
  return out.trim();
}

export function bareRepoPath(repo: string): string {
  return join(reposDir, `${assertValidRepoName(repo)}.git`);
}

export function workPath(repo: string): string {
  return join(workDir, assertValidRepoName(repo));
}

export const git = {
  /** Create a bare repo + matching working clone. Idempotent and serialized per repo. */
  async ensureRepo(repo: string): Promise<void> {
    assertValidRepoName(repo);
    return withRepoLock(repo, async () => {
      const bare = bareRepoPath(repo);
      if (!existsSync(bare)) {
        mkdirSync(bare, { recursive: true });
        await run(["git", "init", "--bare", "--initial-branch=main", bare]);
        await run(["git", "config", "receive.denyDeletes", "false"], { cwd: bare });
        await run(["git", "config", "receive.denyNonFastForwards", "false"], { cwd: bare });
      }
      const work = workPath(repo);
      if (!existsSync(work)) {
        mkdirSync(workDir, { recursive: true });
        await run(["git", "clone", bare, work]);
        await run(["git", "config", "user.name", "chong-pi"], { cwd: work });
        await run(["git", "config", "user.email", "chong-pi@local"], { cwd: work });
        // Seed an empty initial commit ONLY when the bare repo has no commits yet.
        let hasCommits = false;
        try {
          await run(["git", "rev-parse", "--verify", "HEAD"], { cwd: work });
          hasCommits = true;
        } catch {
          hasCommits = false;
        }
        if (!hasCommits) {
          await run(["git", "commit", "--allow-empty", "-m", "init"], { cwd: work });
          await run(["git", "push", "origin", "main"], { cwd: work });
        }
      }
    });
  },

  /** Squash-merge `branch` into main on the working clone, push back to bare. Serialized per repo. */
  async squashMerge(
    repo: string,
    branch: string,
    opts: { title: string; author: string; email: string; expectedSha?: string },
  ): Promise<string> {
    assertValidRepoName(repo);
    return withRepoLock(repo, async () => {
      const work = workPath(repo);
      const resetClean = async () => {
        await run(["git", "reset", "--hard", "HEAD"], { cwd: work }).catch(() => {});
        await run(["git", "clean", "-fd"], { cwd: work }).catch(() => {});
      };
      // Clear any leftover unmerged index from a prior conflicted squash before checking out main.
      await resetClean();
      await run(["git", "fetch", "origin", "--prune"], { cwd: work });
      await run(["git", "checkout", "-f", "-B", "main", "origin/main"], { cwd: work });
      await run(["git", "clean", "-fd"], { cwd: work });
      if (opts.expectedSha) {
        const remoteSha = await run(["git", "rev-parse", `refs/remotes/origin/${branch}`], {
          cwd: work,
        });
        if (remoteSha.toLowerCase() !== opts.expectedSha.toLowerCase()) {
          throw new Error(
            `branch ${branch} tip (${remoteSha.slice(0, 7)}) does not match uploaded sha (${opts.expectedSha.slice(0, 7)})`,
          );
        }
      }
      try {
        await run(["git", "merge", "--squash", `origin/${branch}`], { cwd: work });
        await run(
          ["git", "commit", "-m", opts.title, "--author", `${opts.author} <${opts.email}>`],
          { cwd: work },
        );
        await run(["git", "push", "origin", "main"], { cwd: work });
      } catch (err) {
        await resetClean();
        throw err;
      }
      try {
        await run(["git", "push", "origin", "--delete", branch], { cwd: work });
      } catch {
        // Branch already gone — fine.
      }
      return await run(["git", "rev-parse", "HEAD"], { cwd: work });
    });
  },

  async log(
    repo: string,
    opts: { limit?: number; author?: string } = {},
  ): Promise<Array<{ sha: string; author: string; email: string; date: string; subject: string }>> {
    assertValidRepoName(repo);
    const bare = bareRepoPath(repo);
    if (!existsSync(bare)) return [];
    const limit = Math.min(200, Math.max(1, Math.floor(opts.limit ?? 50)));
    const args = [
      "git",
      "log",
      `--max-count=${limit}`,
      "--pretty=format:%H%x09%an%x09%ae%x09%aI%x09%s",
    ];
    if (opts.author) args.push(`--author=${opts.author}`);
    args.push("main");
    const out = await run(args, { cwd: bare });
    return out
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const tabIdx: number[] = [];
        for (let i = 0; i < line.length && tabIdx.length < 4; i++) {
          if (line[i] === "\t") tabIdx.push(i);
        }
        const [a, b, c, d] = tabIdx;
        return {
          sha: a !== undefined ? line.slice(0, a) : "",
          author: a !== undefined && b !== undefined ? line.slice(a + 1, b) : "",
          email: b !== undefined && c !== undefined ? line.slice(b + 1, c) : "",
          date: c !== undefined && d !== undefined ? line.slice(c + 1, d) : "",
          subject: d !== undefined ? line.slice(d + 1) : "",
        };
      });
  },

  async show(
    repo: string,
    sha: string,
  ): Promise<{
    sha: string;
    author: string;
    email: string;
    date: string;
    message: string;
    diff: string;
  }> {
    assertValidRepoName(repo);
    if (!/^[0-9a-f]{4,64}$/i.test(sha) && sha !== "HEAD" && sha !== "main") {
      throw new Error(`invalid commit sha: ${sha}`);
    }
    const bare = bareRepoPath(repo);
    if (!existsSync(bare)) {
      throw new Error(`repo not found: ${repo}`);
    }
    const meta = await run(
      ["git", "show", "--no-patch", "--pretty=format:%H%x09%an%x09%ae%x09%aI%x09%B", sha, "--"],
      { cwd: bare },
    );
    const tabIdx: number[] = [];
    for (let i = 0; i < meta.length && tabIdx.length < 4; i++) {
      if (meta[i] === "\t") tabIdx.push(i);
    }
    const [a, b, c, d] = tabIdx;
    const shaOut = a !== undefined ? meta.slice(0, a) : "";
    const author = a !== undefined && b !== undefined ? meta.slice(a + 1, b) : "";
    const email = b !== undefined && c !== undefined ? meta.slice(b + 1, c) : "";
    const date = c !== undefined && d !== undefined ? meta.slice(c + 1, d) : "";
    const message = d !== undefined ? meta.slice(d + 1).trimEnd() : "";
    const diff = await run(["git", "show", "--format=", sha, "--"], { cwd: bare });
    return { sha: shaOut, author, email, date, message, diff };
  },
};
