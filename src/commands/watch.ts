import { c, parseArgs } from "../util";
import { runWatch } from "../watch/app";
import { staleChongMessage } from "../watch/freshness";
import type { WatchConfig } from "../watch/model";
import { repo } from "../watch/repo";
import { detectRepoProfile } from "../watch/repo-profile";
import { setDeployAwsProfile } from "../watch/runtime";
import {
  DEFAULT_DEPLOY_COOLDOWN_SEC,
  configuredStageDeployCmd,
  ensureChongIgnored,
  hasFrontendStageDeployScript,
  loadRepoDeployConfig,
  prodDeployedShaBucket,
} from "../watch/stage-deploy";
import { detectVcs } from "../watch/vcs";

/**
 * Default pipeline lane names. `stage` / `prod` are deploy-env labels — they do
 * **not** have to exist as git branches on the remote. Trunk-based repos (single
 * `main`/`dev`) keep those names so the TUI can show main→app-ci→prod gaps driven
 * by S3 deploy markers. Pass `--branches main` (or `dev`) to omit unused lanes;
 * auto-deploy / a configured prod marker bucket re-adds them when needed.
 */
const DEFAULT_BRANCHES = ["main", "stage", "prod"];
const DEFAULT_AKK_BRANCHES = ["trunk", "stage", "prod"];
const DEFAULT_INTERVAL_S = 15;

export async function cmdWatch(argv: string[]): Promise<void> {
  const { positional, flags } = parseArgs(argv);

  const targetPath = positional[0] ?? process.cwd();
  const vcs = detectVcs(targetPath);
  const isAkk = vcs?.kind === "akk";
  let repoPath: string;
  if (isAkk && vcs) {
    repoPath = vcs.root;
  } else {
    if (!(await repo.isGitRepo(targetPath))) {
      throw new Error(`${targetPath} is not a git or akk repository`);
    }
    repoPath = await repo.topLevel(targetPath);
  }
  // Too old for this repo's minChongBuild: start anyway, the watch shows it, pauses auto deploys
  // and asks for [F] before a manual one (re-checked every poll, so a bump mid-run is caught too).
  const stale = staleChongMessage(loadRepoDeployConfig(repoPath));
  if (stale) console.error(c.red(`⚠ ${stale}\n  auto-deploy is paused until chong is upgraded.`));

  if (typeof flags["deploy-aws-profile"] === "string") {
    setDeployAwsProfile(flags["deploy-aws-profile"]);
  }

  const remote = typeof flags.remote === "string" ? flags.remote : "origin";
  let branches =
    typeof flags.branches === "string"
      ? flags.branches
          .split(",")
          .map((b) => b.trim())
          .filter(Boolean)
      : isAkk
        ? DEFAULT_AKK_BRANCHES
        : DEFAULT_BRANCHES;
  const interval = typeof flags.interval === "string" ? Number(flags.interval) : DEFAULT_INTERVAL_S;
  const intervalMs = Math.max(3, Number.isFinite(interval) ? interval : DEFAULT_INTERVAL_S) * 1000;

  if (branches.length < 1) {
    throw new Error("need at least a head branch (e.g. --branches main or --branches dev)");
  }

  // Node repos keep the pnpm defaults; Python/other repos get what detectRepoProfile finds
  // (e.g. ruff) and have the pnpm-only steps (i18n, lockfile, deps, lint, import scan) off.
  const profile = detectRepoProfile(repoPath);
  const formatCmd =
    typeof flags["format-cmd"] === "string" ? flags["format-cmd"] : profile.formatCmd;
  const testCmd = typeof flags["test-cmd"] === "string" ? flags["test-cmd"] : profile.testCmd;
  const i18nCmd = typeof flags["i18n-cmd"] === "string" ? flags["i18n-cmd"] : "pnpm i18n";
  const deployOnly = flags["deploy-only"] === true;
  const i18nScan = flags["no-i18n-scan"] !== true && profile.supports.i18n;
  const agent = !deployOnly && flags["no-agent"] !== true;
  const importScan = flags["no-import-scan"] !== true && profile.supports.importScan;
  const autoMaintain = !deployOnly && flags["no-auto-maintain"] !== true && !isAkk;
  const autoRebase = flags["no-auto-rebase"] !== true;
  // Master switch for reconcileLocalMain's auto-push (git-only; akk has a single trunk).
  const autoInject = !deployOnly && flags["no-auto-inject"] !== true && !isAkk;
  const headless = flags.headless === true || !process.stdin.isTTY;
  // Dedicated headless VM watchers (`--headless --no-agent --no-auto-maintain --no-auto-inject`)
  // are deploy-only by convention: skip mutating post-commit fixes unless `--auto-fix` is explicit.
  const implicitDeployOnly = flags.headless === true && !agent && !autoMaintain && !autoInject;
  const autoFix =
    flags["auto-fix"] === true
      ? true
      : !deployOnly && flags["no-auto-fix"] !== true && !implicitDeployOnly;
  const autoFormat =
    flags["auto-format"] === true ? true : flags["no-auto-format"] === true ? false : autoFix;
  const logFile = typeof flags["log-file"] === "string" ? flags["log-file"] : undefined;

  // Local stage deploy (default on for FRONTEND). Legacy --no-auto-promote-stage still disables it.
  const autoDeployStage =
    flags["no-auto-deploy-stage"] !== true && flags["no-auto-promote-stage"] !== true;
  const cooldownRaw =
    typeof flags["deploy-cooldown"] === "string" ? Number(flags["deploy-cooldown"]) : Number.NaN;
  const deployCooldownSec =
    Number.isFinite(cooldownRaw) && cooldownRaw >= 0
      ? Math.floor(cooldownRaw)
      : DEFAULT_DEPLOY_COOLDOWN_SEC;
  const stageDeployCmd =
    typeof flags["stage-deploy-cmd"] === "string" ? flags["stage-deploy-cmd"] : "";

  const effectiveAutoDeploy =
    autoDeployStage &&
    (stageDeployCmd.trim() !== "" ||
      Boolean(configuredStageDeployCmd(repoPath)) ||
      hasFrontendStageDeployScript(repoPath));

  // Trunk-based `--branches main` (or `dev`): re-attach virtual deploy lanes when this
  // repo actually deploys. The lanes are marker-driven; no remote stage/prod required.
  if (effectiveAutoDeploy && !branches.includes("stage")) {
    branches = [...branches, "stage"];
  }
  if (prodDeployedShaBucket(repoPath) && !branches.includes("prod")) {
    branches = [...branches, "prod"];
  }

  // chong keeps per-repo state in <repo>/.chong — create it and make sure git/akk ignores it
  // before anything writes there, so it can never be swept into someone else's commit in
  // a shared working tree.
  ensureChongIgnored(repoPath);

  const cfg: WatchConfig = {
    repoPath,
    remote,
    branches,
    formatCmd,
    testCmd,
    i18nCmd,
    i18nScan,
    agent,
    autoMaintain,
    autoRebase,
    autoFix,
    autoFormat,
    autoDeployStage: effectiveAutoDeploy,
    deployCooldownSec,
    stageDeployCmd,
    importScan,
    stageDeployedSha: null,
    prodDeployedSha: null,
    headless,
    logFile,
  };
  try {
    await runWatch(cfg, intervalMs, autoInject);
  } finally {
    // ensure terminal is sane even if the loop threw mid-frame
    if (!headless) process.stdout.write("\x1b[?25h\x1b[?1049l");
  }
  process.stdout.write(c.dim("watch stopped.\n"));
}
