import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repo } from "../watch/repo";
import { cmdCommit } from "./commit";

const dirs: string[] = [];

function makeTempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "chong-commit-test-"));
  dirs.push(dir);
  const run = (args: string[]) => {
    const r = Bun.spawnSync(["git", ...args], { cwd: dir, stdout: "pipe", stderr: "pipe" });
    if (r.exitCode !== 0) throw new Error(r.stderr.toString());
    return r.stdout.toString().trim();
  };
  run(["init", "-b", "main"]);
  run(["config", "user.email", "test@example.com"]);
  run(["config", "user.name", "Test"]);
  writeFileSync(join(dir, "keep.txt"), "v1\n");
  writeFileSync(join(dir, "drop.txt"), "bye\n");
  run(["add", "keep.txt", "drop.txt"]);
  run(["commit", "-m", "initial"]);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    const d = dirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

describe("chong commit", () => {
  test("commits new untracked, modified, and deleted paths after `--` separator without touching unrelated staged work", async () => {
    const dir = makeTempRepo();
    writeFileSync(join(dir, "other.txt"), "staged by another session\n");
    Bun.spawnSync(["git", "add", "other.txt"], { cwd: dir });

    writeFileSync(join(dir, "keep.txt"), "v2\n");
    writeFileSync(join(dir, "brand-new.txt"), "hello\n");
    unlinkSync(join(dir, "drop.txt"));

    const prevCwd = process.cwd();
    process.chdir(dir);
    try {
      await cmdCommit([
        "-m",
        "mixed add/mod/del",
        "--no-verify",
        "--",
        "keep.txt",
        "brand-new.txt",
        "drop.txt",
      ]);
    } finally {
      process.chdir(prevCwd);
    }

    const files = Bun.spawnSync(["git", "ls-tree", "--name-only", "HEAD"], { cwd: dir })
      .stdout.toString()
      .trim()
      .split("\n")
      .sort();
    expect(files).toEqual(["brand-new.txt", "keep.txt"]);

    // Unrelated staged file stays staged, not swept into the commit
    const staged = Bun.spawnSync(["git", "diff", "--cached", "--name-only"], { cwd: dir })
      .stdout.toString()
      .trim();
    expect(staged).toBe("other.txt");
  });

  test("refuses direct commit on promotion branches stage/prod unless allowBranch is true", async () => {
    const dir = makeTempRepo();
    Bun.spawnSync(["git", "checkout", "-b", "stage"], { cwd: dir });
    writeFileSync(join(dir, "keep.txt"), "on-stage\n");

    const blocked = await repo.commit(dir, { message: "bad", add: ["keep.txt"] });
    expect(blocked.sha).toBeNull();
    expect(blocked.error).toContain('promotion branch "stage"');

    const allowed = await repo.commit(dir, {
      message: "override",
      add: ["keep.txt"],
      allowBranch: true,
    });
    expect(allowed.error).toBeNull();
    expect(allowed.sha).toBeTruthy();
  });
});
