import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { anyFailed, runChecks } from "./run-checks";
import { checksForPhase, detectRepoProfile } from "./repo-profile";

/**
 * True when the repo lints with oxlint: a local `oxlint` bin, or oxlint named in
 * package.json (deps or scripts — covers hoisted pnpm workspaces before install).
 * Repos without it (e.g. ESLint-only Builder-backoffice) must not be gated by
 * `pnpm exec oxlint`, which fails with "Command not found" and blocks every deploy.
 */
export function repoUsesOxlint(cwd: string): boolean {
  if (existsSync(path.join(cwd, "node_modules", ".bin", "oxlint"))) return true;
  try {
    const pkg = JSON.parse(readFileSync(path.join(cwd, "package.json"), "utf8")) as Record<
      string,
      Record<string, string> | undefined
    >;
    for (const key of ["dependencies", "devDependencies", "optionalDependencies"]) {
      if (pkg[key]?.oxlint) return true;
    }
    return Object.values(pkg.scripts ?? {}).some((s) => /\boxlint\b/.test(String(s)));
  } catch {
    return false;
  }
}

export type RepoLintGateResult =
  | { ok: true; note: string }
  | { ok: false; message: string };

/**
 * Lint gate for repos without oxlint: run the repo's own commit-phase checks from
 * `.chong/config.json` (e.g. ESLint) on the changed files. No checks → pass.
 */
export async function runRepoChecksLintGate(
  cwd: string,
  files: string[],
): Promise<RepoLintGateResult> {
  const checks = detectRepoProfile(cwd).checks;
  if (checksForPhase(checks, "commit").length === 0) {
    return { ok: true, note: "no oxlint and no commit checks configured — lint gate skipped" };
  }
  const results = await runChecks(cwd, checks, { files, phase: "commit" });
  if (!anyFailed(results)) {
    const ran = results.filter((r) => r.status === "pass").map((r) => r.name);
    return {
      ok: true,
      note: ran.length ? `lint gate passed (${ran.join(", ")})` : "lint gate: no matching files",
    };
  }
  const failed = results.filter((r) => r.status === "fail");
  const detail = failed
    .map((r) => `${r.name}: ${r.detail.split("\n").filter(Boolean).slice(-8).join(" | ")}`)
    .join("; ");
  return { ok: false, message: detail.slice(0, 400) };
}
