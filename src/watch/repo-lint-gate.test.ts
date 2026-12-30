import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { repoUsesOxlint, runRepoChecksLintGate } from "./repo-lint-gate";

function repo(pkg: object, config?: object): string {
  const dir = mkdtempSync(path.join(tmpdir(), "chong-lintgate-"));
  writeFileSync(path.join(dir, "package.json"), JSON.stringify(pkg));
  if (config) {
    mkdirSync(path.join(dir, ".chong"));
    writeFileSync(path.join(dir, ".chong", "config.json"), JSON.stringify(config));
  }
  return dir;
}

function script(dir: string, name: string, body: string): string {
  const p = path.join(dir, name);
  writeFileSync(p, `#!/bin/sh\n${body}\n`);
  chmodSync(p, 0o755);
  return `./${name}`;
}

describe("repoUsesOxlint", () => {
  test("detects devDependency, script, and local bin", () => {
    expect(repoUsesOxlint(repo({ devDependencies: { oxlint: "1" } }))).toBe(true);
    expect(repoUsesOxlint(repo({ scripts: { lint: "oxlint src" } }))).toBe(true);
    const d = repo({});
    mkdirSync(path.join(d, "node_modules", ".bin"), { recursive: true });
    writeFileSync(path.join(d, "node_modules", ".bin", "oxlint"), "");
    expect(repoUsesOxlint(d)).toBe(true);
  });

  test("ESLint-only repo does not use oxlint", () => {
    expect(repoUsesOxlint(repo({ devDependencies: { eslint: "8" }, scripts: { lint: "eslint ." } }))).toBe(false);
  });
});

describe("runRepoChecksLintGate", () => {
  test("passes with a note when no commit checks are configured", async () => {
    const r = await runRepoChecksLintGate(repo({}), ["src/a.js"]);
    expect(r.ok).toBe(true);
  });

  test("runs the configured commit check on changed files", async () => {
    const d = repo({});
    const cmd = script(d, "lint.sh", 'echo "$@" > ran.txt; exit 0');
    mkdirSync(path.join(d, ".chong"));
    writeFileSync(
      path.join(d, ".chong", "config.json"),
      JSON.stringify({ checks: [{ name: "eslint", cmd, scope: "files", match: ["*.js"], phases: ["commit"] }] }),
    );
    const r = await runRepoChecksLintGate(d, ["src/a.js", "README.md"]);
    expect(r.ok).toBe(true);
    expect(await Bun.file(path.join(d, "ran.txt")).text()).toContain("src/a.js");
  });

  test("blocks with the failing check's output", async () => {
    const d = repo({});
    const cmd = script(d, "lint.sh", 'echo "src/a.js 3:1 error no-unused-vars"; exit 1');
    mkdirSync(path.join(d, ".chong"));
    writeFileSync(
      path.join(d, ".chong", "config.json"),
      JSON.stringify({ checks: [{ name: "eslint", cmd, scope: "files", phases: ["commit"] }] }),
    );
    const r = await runRepoChecksLintGate(d, ["src/a.js"]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain("eslint: src/a.js 3:1 error no-unused-vars");
  });
});
