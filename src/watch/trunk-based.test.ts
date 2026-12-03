import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { computePipeline, type WatchConfig } from "./model";
import { repo } from "./repo";
import { markLocalStageDeployed } from "./stage-deploy";

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
};

function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", ...args], { cwd, env: ENV });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

function commit(cwd: string, file: string, content: string, msg = `edit ${file}`): string {
  writeFileSync(path.join(cwd, file), content);
  git(cwd, "add", file);
  git(cwd, "commit", "-q", "-m", msg);
  return git(cwd, "rev-parse", "HEAD");
}

/** Bare origin with only `main` — no stage/prod — plus a clone. */
function trunkSetup(): { me: string; origin: string; mainTip: string } {
  const root = mkdtempSync(path.join(tmpdir(), "chong-trunk-"));
  const origin = path.join(root, "origin.git");
  git(root, "init", "-q", "--bare", "-b", "main", origin);
  const seed = path.join(root, "seed");
  git(root, "clone", "-q", origin, seed);
  git(seed, "checkout", "-q", "-b", "main");
  const mainTip = commit(seed, "a.txt", "one\n");
  git(seed, "push", "-q", "origin", "main");
  const me = path.join(root, "me");
  git(root, "clone", "-q", origin, me);
  return { me, origin, mainTip };
}

function baseCfg(repoPath: string, overrides: Partial<WatchConfig> = {}): WatchConfig {
  return {
    repoPath,
    remote: "origin",
    branches: ["main", "stage", "prod"],
    formatCmd: "true",
    testCmd: "true",
    i18nCmd: "true",
    i18nScan: false,
    agent: false,
    autoMaintain: false,
    autoRebase: true,
    autoDeployStage: true,
    deployCooldownSec: 60,
    stageDeployCmd: "true",
    importScan: false,
    stageDeployedSha: null,
    prodDeployedSha: null,
    ...overrides,
  };
}

describe("trunk-based: missing remote stage/prod", () => {
  test("fetch succeeds when stage and prod are absent on origin", async () => {
    const { me, mainTip } = trunkSetup();
    // Prove the naive batch fetch fails — that is what used to stick the poll loop.
    const naive = Bun.spawnSync(["git", "fetch", "--quiet", "origin", "main", "stage", "prod"], {
      cwd: me,
      env: ENV,
    });
    expect(naive.exitCode).not.toBe(0);

    const err = await repo.fetch(me, "origin", ["main", "stage", "prod"]);
    expect(err).toBeNull();
    expect(await repo.tip(me, "origin", "main")).toBe(mainTip);
  });

  test("computePipeline keeps working with only origin/main", async () => {
    const { me, mainTip } = trunkSetup();
    const { pipeline, error, synced } = await computePipeline(baseCfg(me));
    expect(error).toBeNull();
    expect(pipeline).not.toBeNull();
    expect(pipeline!.lanes.map((l) => l.name)).toEqual(["main"]);
    expect(pipeline!.lanes[0]?.tip).toBe(mainTip);
    // Fetch succeeded, so head sync was allowed to run (nothing to do here).
    expect(synced.every((s) => !s.blocked || s.branch !== "main")).toBe(true);
  });

  test("stage/prod lanes appear from deploy markers without remote branches", async () => {
    const { me, mainTip } = trunkSetup();
    const stageSha = mainTip;
    const prodSha = mainTip;
    const { pipeline, error } = await computePipeline(
      baseCfg(me, { stageDeployedSha: stageSha, prodDeployedSha: prodSha }),
    );
    expect(error).toBeNull();
    expect(pipeline!.lanes.map((l) => l.name)).toEqual(["main", "stage", "prod"]);
    expect(pipeline!.lanes.find((l) => l.name === "stage")?.tip).toBe(stageSha);
    expect(pipeline!.lanes.find((l) => l.name === "prod")?.tip).toBe(prodSha);
    expect(pipeline!.gaps).toHaveLength(2);
  });

  test("single-trunk --branches main still builds a pipeline", async () => {
    const { me, mainTip } = trunkSetup();
    const { pipeline, error } = await computePipeline(baseCfg(me, { branches: ["main"] }));
    expect(error).toBeNull();
    expect(pipeline!.lanes.map((l) => l.name)).toEqual(["main"]);
    expect(pipeline!.lanes[0]?.tip).toBe(mainTip);
    expect(pipeline!.gaps).toHaveLength(0);
  });

  test("markLocalStageDeployed does not create a local stage branch", async () => {
    const { me, mainTip } = trunkSetup();
    mkdirSync(path.join(me, ".chong"), { recursive: true });
    const err = await markLocalStageDeployed(me, mainTip);
    expect(err).toBeNull();
    expect(await repo.localSha(me, "stage")).toBeNull();
    // Backup file is still written for tip recovery.
    const file = Bun.file(path.join(me, ".chong", "stage-deployed-sha"));
    expect((await file.text()).trim()).toBe(mainTip);
  });

  test("updateLocalBranchIfExists moves a pre-existing tracking branch", async () => {
    const { me, mainTip } = trunkSetup();
    git(me, "branch", "stage", mainTip);
    const next = commit(me, "b.txt", "two\n");
    expect(await repo.updateLocalBranchIfExists(me, "stage", next)).toBeNull();
    expect(await repo.localSha(me, "stage")).toBe(next);
  });
});
