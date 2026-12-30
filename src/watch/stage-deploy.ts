/**
 * Local stage (app-ci) deploy for `chong watch`.
 *
 * Replaces git-pushing `main → stage` (which burned GitHub Actions minutes) with:
 *   1. a debounce countdown after origin/main moves
 *   2. `scripts/deploy-frontend.sh ci` from a dedicated stage-deploy shadow at that tip
 *   3. S3 markers (`deployed-git-sha.txt` + `deployed-tree-sha.txt`) + `.chong` backup
 *      as the deploy tip — no remote (or new local) `stage`/`prod` git branches required
 *   4. optionally advancing a pre-existing local `stage` tracking ref (legacy only)
 *   5. Discord via the notify-discord relay (same channel as FE CI)
 *
 * Stage and prod each get their own shadow worktree (see {@link ShadowRole}) so a
 * local prod upload and an auto stage deploy can run in parallel without one
 * `reset --hard` / `dist/` write stomping the other. Maintain/inject keep using
 * main-shadow on `checkQueue`.
 */
import { createHmac } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, hostname } from "node:os";
import path from "node:path";
import { c } from "../util";
import { type ShadowRole, ensureShadow, runLintFix, tryAgentLintFix } from "./checks";
import {
  CLAIM_HEARTBEAT_MS,
  type DeployClaim,
  acquireDeployClaim,
  formatClaimHolder,
  heartbeatDeployClaim,
  isClaimStale,
  readDeployClaim,
  releaseDeployClaim,
  writeS3ShaMarkerVerified,
} from "./deploy-claim";
import { appendDeployHistory, deployHistoryPath } from "./deploy-history";
import { ensureShadowDepsSynced } from "./deps-sync";
import { formatLintSummary, isAgentableLintFailure, lintableChangedFiles, runLint } from "./lint";
import { repoUsesOxlint, runRepoChecksLintGate } from "./repo-lint-gate";
import { GIT_TIMEOUT_MS, repo } from "./repo";
import type { RepoCheck } from "./repo-config";
import {
  HEX_SHA_RE,
  closeFdSafe,
  deployAwsEnv,
  openDeployLogFile,
  pruneDeployLogs,
  readStreamCapped,
  registerActiveProcessGroup,
  registerShutdownHook,
} from "./runtime";
import { s3ReadText } from "./s3";
import { formatUnresolvedSummary, scanUnresolvedImports } from "./unresolved-imports";
import { akkTag, akkTrunkTip, detectVcs, sameSha } from "./vcs";
import {
  WORKTREE_CLAIM_TOUCH_MS,
  releaseWorktreeClaim,
  touchWorktreeClaim,
} from "./worktree-claim";

export const DEPLOYED_SHA_KEY = "deployed-git-sha.txt";
export const DEPLOYED_TREE_KEY = "deployed-tree-sha.txt";
export const DEFAULT_DEPLOY_COOLDOWN_SEC = 60;
export const STAGE_TRACK_BRANCH = "stage";

/** Braille spinner frames for the TUI "deploying…" suffix (advances once per second). */
const DEPLOY_SPINNER = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";

/**
 * Ordered phases for the stage-deploy progress suffix (`n/total`).
 * Claim force / aborting / etc. are omitted — they still show as a label, just without a counter.
 */
const STAGE_DEPLOY_STEPS = [
  "reset shadow",
  "import scan",
  "lint",
  "build",
  "claiming",
  "claim wait",
  "upload",
] as const;

/**
 * Short label for the TUI's ongoing-deploy line.
 *
 * Returns `null` when the message is side-channel noise (heartbeat, Discord, marker
 * follow-ups) that should not replace the active step — those still go to notices.
 */
export function shortDeployStep(msg: string): string | null {
  const m = msg.trim();
  if (!m) return null;
  if (/^deploy: heartbeat/i.test(m)) return null;
  if (/claim release failed/i.test(m)) return null;
  if (/Discord notify failed/i.test(m)) return null;
  if (/live, but/i.test(m)) return null;
  if (/could not resolve tree/i.test(m)) return null;

  if (/^deploy claim: writing/i.test(m)) return "claiming";
  if (/^deploy claim: waiting/i.test(m)) return "claim wait";
  if (/^deploy claim: FORCE/i.test(m)) return "claim force";
  if (/forced claim/i.test(m)) return "claim forced";

  if (/resetting shadow/i.test(m)) return "reset shadow";
  if (/lint gate/i.test(m)) return "lint";
  if (/unresolved-import/i.test(m)) return "import scan";
  if (/\bbuilding\b/i.test(m)) return "build";
  if (/\buploading\b/i.test(m)) return "upload";
  if (/\brunning\b/i.test(m)) return "build+upload";
  if (/lost soft claim/i.test(m)) return "aborting";

  let s = m
    .replace(/^deploy (stage|prod):\s*/i, "")
    .replace(/^deploy claim:\s*/i, "")
    .replace(/…$/, "")
    .replace(/\.\.\.$/, "")
    .trim();
  if (s.length > 28) s = `${s.slice(0, 27)}…`;
  return s || null;
}

/**
 * Bracketed suffix for an ongoing deploy line: `[⠋ 4/6 lint, 12s]`.
 * Seconds count from when the current step started (resets on each new detail).
 */
export function formatDeployStepSuffix(
  detail: string | undefined,
  stepStartedAt: number | undefined,
  now = Date.now(),
): string {
  if (!detail && stepStartedAt == null) return "";
  const secs = stepStartedAt != null ? Math.max(0, Math.floor((now - stepStartedAt) / 1000)) : 0;
  const spin = DEPLOY_SPINNER[secs % DEPLOY_SPINNER.length] ?? "⠋";
  // A deploy command that cannot split (no DEPLOY_PHASE) builds and uploads as the last step.
  const stepIdx = !detail
    ? -1
    : detail === "build+upload"
      ? STAGE_DEPLOY_STEPS.length - 1
      : (STAGE_DEPLOY_STEPS as readonly string[]).indexOf(detail);
  const counter = stepIdx >= 0 ? `${stepIdx + 1}/${STAGE_DEPLOY_STEPS.length} ` : "";
  if (detail) return ` [${spin} ${counter}${detail}, ${secs}s]`;
  return ` [${spin} ${secs}s]`;
}

/**
 * Release tag for a prod deploy: `prod-YYYYMMDD-HHMMSS`, UTC.
 *
 * UTC so tags from different machines and DST sides order correctly, and
 * zero-padded throughout so lexical sort is chronological sort — `git tag
 * --list 'prod-*' | tail -1` is then the current release. Only characters git
 * accepts in a ref name, so no escaping or sanitising is needed.
 */
export function prodReleaseTagName(now: Date): string {
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  const d = `${now.getUTCFullYear()}${p(now.getUTCMonth() + 1)}${p(now.getUTCDate())}`;
  const t = `${p(now.getUTCHours())}${p(now.getUTCMinutes())}${p(now.getUTCSeconds())}`;
  return `prod-${d}-${t}`;
}

const DISCORD_ENDPOINTS = [
  "https://notify-discord.42b.eu",
  "https://notify-discord.cf42-0e1.workers.dev",
];
const DISCORD_CHANNEL = "dev-events";

type GitRun = { ok: boolean; out: string; err: string };

async function git(args: string[], cwd: string): Promise<GitRun> {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    timeout: GIT_TIMEOUT_MS,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  const timedOut = proc.signalCode !== null && proc.killed;
  return {
    ok: code === 0,
    out: out.trim(),
    err: timedOut ? `git ${args[0]} timed out` : err.trim(),
  };
}

export type StageDeployResult = {
  action: "noop" | "deployed" | "fixed" | "blocked" | "error" | "deferred";
  message: string;
  sha?: string;
  /** Set when deferred because another watch holds the soft deploy claim. */
  claim?: DeployClaim;
};

/** Local backup tip under .chong/ (S3 marker is primary; used when offline / unset). */
export function localDeployedShaPath(repoPath: string): string {
  return path.join(repoPath, ".chong", "stage-deployed-sha");
}

export function readLocalDeployedSha(repoPath: string): string | null {
  try {
    const raw = readFileSync(localDeployedShaPath(repoPath), "utf8").trim();
    return HEX_SHA_RE.test(raw) ? raw.toLowerCase() : null;
  } catch {
    return null;
  }
}

export function writeLocalDeployedSha(repoPath: string, sha: string): void {
  const p = localDeployedShaPath(repoPath);
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, `${sha}\n`, "utf8");
}

/**
 * Record a successful stage deploy. Always writes the `.chong` backup file.
 * Only moves a local `stage` ref when that branch already exists — trunk-based
 * repos should not grow env-named branches just for deploy tracking.
 * Does not touch origin/stage.
 */
export async function markLocalStageDeployed(
  repoPath: string,
  sha: string,
  stageBranch = STAGE_TRACK_BRANCH,
): Promise<string | null> {
  writeLocalDeployedSha(repoPath, sha);
  return repo.updateLocalBranchIfExists(repoPath, stageBranch, sha);
}

/** True when this repo has the LynxCraft local stage deploy script. */
export function hasFrontendStageDeployScript(repoPath: string): boolean {
  return existsSync(path.join(repoPath, "scripts", "deploy-frontend.sh"));
}

/**
 * Per-repo settings from `<repo>/.chong/config.json`.
 *
 * Everything repo-specific belongs here rather than in a module constant. Before this,
 * the bucket was a hardcoded LynxCraft-FRONTEND constant and the SHA marker was
 * written unconditionally on every successful deploy — so pointing `chong watch` at a
 * second repo would overwrite FRONTEND's `deployed-git-sha.txt` with the other repo's SHA,
 * and FRONTEND's stage CI (which reads that marker to decide whether it can no-op) would
 * skip a deploy it should have run. The marker is now opt-in per repo.
 */
export type RepoDeployConfig = {
  /** ISO timestamp: refuse to run `chong watch` with a chong built before this. */
  minChongBuild?: string;
  /** Shown with the refusal, e.g. what changed that needs the newer chong. */
  minChongReason?: string;
  /** Deploy command; overrides detection. */
  stageDeployCmd?: string;
  /** S3 bucket for the stage/app-ci deployed-SHA marker. Omit to skip the marker entirely. */
  stageDeployedShaBucket?: string;
  /**
   * S3 bucket for the production deployed-SHA marker. When set, `chong watch` prefers
   * this live tip over `origin/prod` for the prod lane (same recovery story as stage).
   */
  prodDeployedShaBucket?: string;
  /** Local prod deploy command; overrides detection. Omit to disable local prod deploys. */
  prodDeployCmd?: string;
  /**
   * Independently deployable units of a multi-project repo (see `deploy-targets.ts`).
   * Raw, unvalidated JSON here — `resolveDeployTargets` is the only reader.
   */
  targets?: DeployTarget[];
  /** Repo-relative paths whose change makes EVERY discovered target stale. */
  sharedPaths?: string[];
  /** Dir names/targets that must not be auto-discovered from `<dir>/deploy.sh`. */
  ignoreTargets?: string[];
  /** S3 bucket for per-target deployed-SHA markers + soft claims (multi-target repos). */
  targetMarkerBucket?: string;
  /** Key prefix inside `targetMarkerBucket`; default `<repoDirName>/`. */
  targetMarkerPrefix?: string;
  /** Pre-commit / pre-deploy checks; overrides profile detection. See ./repo-config. */
  checks?: RepoCheck[];
};

/** One deployable unit of a multi-target repo. Validated by `resolveDeployTargets`. */
export type DeployTarget = {
  /** `^[a-z0-9][a-z0-9_-]*$`; the only value ever used in a per-target path. */
  name: string;
  /**
   * Override of the command run via `bash -c` in a clean shadow worktree at the deployed
   * SHA. Omit to use the discovered `deploy.sh` (see `effectiveTargetCmd`).
   */
  cmd?: string;
  /** Repo-relative dir that owns the `deploy.sh` (set by discovery, never read from config). */
  dir?: string;
  /** Repo-relative prefixes; a change under one makes the target stale. Omit = any change. */
  paths?: string[];
  /** Repo-relative env file PARSED by chong (never sourced) and merged over process.env. */
  envFile?: string;
  /** Only `true` opts in to the cooldown auto-deploy. Default false. */
  auto?: boolean;
  /** Shown in the confirm prompt, e.g. "production". */
  label?: string;
  /** Check names that must pass before deploying. Default: every deploy-phase check. */
  requires?: string[];
  /** Post-deploy smoke command; the deployed-SHA record is written only if it passes. */
  verifyCmd?: string;
};

/** Where a live deploy tip came from — S3 wins when the marker exists. */
export type LiveTipSource = "s3" | "local-branch" | "local-file" | "none";

export type LiveDeployTip = {
  commit: string | null;
  tree: string | null;
  source: LiveTipSource;
};

/**
 * Pure priority for "what is live": S3 markers beat local branch / file backups.
 * Extracted so unit tests can lock the order without mocking `aws s3`.
 */
export function selectLiveDeployTip(opts: {
  s3Commit: string | null;
  s3Tree: string | null;
  branchSha: string | null;
  fileSha: string | null;
}): LiveDeployTip {
  const s3Commit = opts.s3Commit?.toLowerCase() ?? null;
  const s3Tree = opts.s3Tree?.toLowerCase() ?? null;
  if (s3Commit || s3Tree) {
    return { commit: s3Commit, tree: s3Tree, source: "s3" };
  }
  if (opts.branchSha) {
    return { commit: opts.branchSha.toLowerCase(), tree: null, source: "local-branch" };
  }
  if (opts.fileSha) {
    return { commit: opts.fileSha.toLowerCase(), tree: null, source: "local-file" };
  }
  return { commit: null, tree: null, source: "none" };
}

const repoConfigCache = new Map<
  string,
  { mtimeMs: number; size: number; config: RepoDeployConfig }
>();

export function loadRepoDeployConfig(repoPath: string): RepoDeployConfig {
  const cfgPath = path.join(repoPath, ".chong", "config.json");
  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(cfgPath);
  } catch {
    repoConfigCache.delete(cfgPath);
    return {};
  }
  const cached = repoConfigCache.get(cfgPath);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    return cached.config;
  }
  try {
    const parsed = JSON.parse(readFileSync(cfgPath, "utf8")) as RepoDeployConfig;
    const config = parsed && typeof parsed === "object" ? parsed : {};
    if (repoConfigCache.size > 64) repoConfigCache.clear();
    repoConfigCache.set(cfgPath, { mtimeMs: st.mtimeMs, size: st.size, config });
    return config;
  } catch {
    // A malformed config must not stop the TUI: fall back to detection.
    return {};
  }
}

/**
 * S3 bucket-name grammar enforced on a CONFIGURED marker bucket.
 *
 * `.chong/config.json` is deliberately committed to each watched repo (see the comment on
 * {@link rejectUnsafeConfiguredCmd}), so `stageDeployedShaBucket` / `prodDeployedShaBucket`
 * are repo-controlled. There is no argv-injection risk here — the value lands in one
 * `s3://<bucket>/<key>` argv element, so shell metacharacters just make a malformed URI, not
 * an extra flag — but a repo-chosen bucket name still redirects two things that matter:
 *
 *   - WRITES (`writeS3DeployedSha` / `writeDeployClaim`): a compromised repo can send the
 *     deployed SHA and the operator's user/host to any bucket the operator can write to —
 *     cross-project marker corruption, plus a cheap exfiltration channel.
 *   - READS: `selectLiveDeployTip` treats the S3 marker as authoritative over local refs, and
 *     `liveTipCoversSha` uses it to decide whether a commit still needs deploying. A bucket
 *     that echoes back the current tip makes chong believe prod already ships that commit and
 *     silently skip the deploy.
 *
 * This validates FORMAT only: `^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$` (3-63 chars, lowercase
 * letters/digits/dots/hyphens, must start and end with a letter or digit), plus the two other
 * shapes S3 itself rejects — `..` and an IP-address-looking name. A validly-named bucket the
 * attacker actually owns still passes: this is hygiene against malformed/abusive values, not a
 * trust boundary around bucket ownership. The owner explicitly chose format validation over
 * prompting on change.
 */
const S3_BUCKET_NAME_RE = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const IP_ADDRESS_LIKE_RE = /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;

function isValidMarkerBucketName(name: string): boolean {
  return S3_BUCKET_NAME_RE.test(name) && !name.includes("..") && !IP_ADDRESS_LIKE_RE.test(name);
}

/**
 * Validate a marker-bucket name that came from the watched repo's own `.chong/config.json`.
 *
 * Returns the (trimmed) name unchanged when it is a well-formed S3 bucket name. An empty
 * value (nothing configured, or blank after trim) is treated as "no bucket" silently — the
 * same state as omitting the key. Anything non-empty that fails the grammar is refused with a
 * one-line error naming the config key, the repo, and why (mirrors the voice/mechanism of
 * {@link rejectUnsafeConfiguredCmd}'s startup refusal), and reads as "no bucket configured"
 * rather than being used anyway.
 */
export function validateMarkerBucketName(
  repoPath: string,
  key: "stageDeployedShaBucket" | "prodDeployedShaBucket" | "targetMarkerBucket",
  raw: string,
): string | null {
  const name = raw.trim();
  if (!name) return null;
  if (isValidMarkerBucketName(name)) return name;
  console.error(
    c.red(
      `chong: refusing .chong/config.json "${key}" (${repoPath}) — "${name}" is not a valid S3 bucket name (must match ^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$, must not contain ".." and must not look like an IP address). A committed repo config must not be able to redirect where deploy markers are written or read from. Treating this repo as though no ${key} were configured.`,
    ),
  );
  return null;
}

/**
 * The bucket to write the SHA marker to, or null when this repo has none.
 *
 * Config only — no sniffing. This used to fall back to a hardcoded LynxCraft
 * bucket for any repo containing scripts/deploy-frontend.sh, which meant chong
 * shipped one project's infrastructure name and would write that project's
 * marker on behalf of a repo that merely had a similarly-named script. The repo
 * declares its own bucket in .chong/config.json; a repo that declares none gets
 * no marker, which is the safe default. See {@link validateMarkerBucketName} for the
 * format check applied to whatever the repo configures.
 */
export function stageDeployedShaBucket(repoPath: string): string | null {
  const raw = loadRepoDeployConfig(repoPath).stageDeployedShaBucket;
  return typeof raw === "string" && raw
    ? validateMarkerBucketName(repoPath, "stageDeployedShaBucket", raw)
    : null;
}

/** Production marker bucket, or null when this repo has none configured (see {@link validateMarkerBucketName}). */
export function prodDeployedShaBucket(repoPath: string): string | null {
  const raw = loadRepoDeployConfig(repoPath).prodDeployedShaBucket;
  return typeof raw === "string" && raw
    ? validateMarkerBucketName(repoPath, "prodDeployedShaBucket", raw)
    : null;
}

/**
 * Shell metacharacters refused in a CONFIGURED deploy command.
 *
 * `.chong/config.json` is *deliberately committed* to each watched repo (chong's own
 * `.gitignore` rule is `.chong/*` + `!.chong/config.json` — see {@link ensureChongIgnored}).
 * Its `stageDeployCmd` / `prodDeployCmd` is executed via `bash -c` with the operator's full
 * environment, AWS credentials included. So anyone who can land a commit in a watched repo
 * — or any supply-chain compromise of it — would otherwise get arbitrary code execution on
 * the operator's laptop. This does not sanitize the string (there is no safe rewrite of
 * shell syntax we did not ask for); it refuses to run it at all.
 *
 * Deliberately narrow: only characters that let repo-supplied text escape "one command,
 * plain args" and reach the shell itself (command separators/substitution/redirection).
 * `=` and spaces are untouched — `defaultStageDeployCmd`'s own built-in
 * `"CI=true FORCE=1 DEPLOY_SKIP_INSTALL=1 ./scripts/deploy-frontend.sh ci"` must keep
 * working, and it is chong's own trusted string, not repo-supplied.
 */
export const FORBIDDEN_CMD_CHARS = /[;|&$`()<>\n\r]/;

function describeForbiddenChar(ch: string): string {
  if (ch === "\n") return "\\n (newline)";
  if (ch === "\r") return "\\r (carriage return)";
  return `"${ch}"`;
}

/**
 * Validate a deploy command that came from the watched repo's own `.chong/config.json`.
 *
 * Returns the command unchanged when it is safe. When it contains a forbidden shell
 * metacharacter, refuses to run anything and returns null — the same "no deploy command"
 * state the caller is already in for a repo with none configured — rather than trying to
 * strip/escape and run a neutered version of what the config asked for. Also prints a
 * clear, actionable message so the refusal is not silent (this runs at `chong watch`
 * startup, before the TUI takes the alt screen, so it lands in normal scrollback).
 *
 * NOT applied to `packageJsonStageDeploy` / `packageJsonProdDeploy`: those return a fixed
 * `"npm run deploy:stage"` / `"npm run deploy:prod"` literal — chong's own string, gated
 * only by whether the script key exists, never repo-supplied text — so there is nothing
 * for a compromised repo to inject there. Also NOT applied in `resolveStageDeployCmd`'s
 * `configured` parameter: that value comes from the operator's own `--stage-deploy-cmd`
 * CLI flag (see `src/commands/watch.ts`), which the operator typed themselves — trusted,
 * not repo config.
 */
function rejectUnsafeConfiguredCmd(
  repoPath: string,
  key: "stageDeployCmd" | "prodDeployCmd",
  cmd: string,
): string | null {
  const match = cmd.match(FORBIDDEN_CMD_CHARS);
  if (!match) return cmd;
  const target = key === "stageDeployCmd" ? "stage" : "production";
  console.error(
    c.red(
      `chong: refusing .chong/config.json "${key}" (${repoPath}) — contains shell metacharacter ${describeForbiddenChar(match[0])}. A committed repo config must not be able to inject shell syntax into commands run with the operator's environment. Treating this repo as though no local ${target} deploy command were configured.`,
    ),
  );
  return null;
}

/** `deploy:stage` from the repo's own package.json, if it has one. */
function packageJsonStageDeploy(repoPath: string): string | null {
  const pkgPath = path.join(repoPath, "package.json");
  if (!existsSync(pkgPath)) return null;
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
      scripts?: Record<string, string>;
    };
    return pkg?.scripts?.["deploy:stage"] ? "npm run deploy:stage" : null;
  } catch {
    return null;
  }
}

/**
 * Resolution order: explicit config, then the repo's own `deploy:stage` script, then the
 * LynxCraft FRONTEND script. Preferring `deploy:stage` is what makes this work on any repo
 * without a flag — the repo states how it deploys, in the place a reader looks first.
 */
export function configuredStageDeployCmd(repoPath: string): string | null {
  const raw = loadRepoDeployConfig(repoPath).stageDeployCmd;
  const configured = typeof raw === "string" ? raw.trim() : "";
  return configured ? rejectUnsafeConfiguredCmd(repoPath, "stageDeployCmd", configured) : null;
}

export function defaultStageDeployCmd(repoPath: string): string | null {
  const raw = loadRepoDeployConfig(repoPath).stageDeployCmd;
  const configured = typeof raw === "string" ? raw.trim() : "";
  // Refuse unsafe configured commands outright (return null) rather than falling through
  // to the built-in FRONTEND script or package.json default.
  if (configured) return rejectUnsafeConfiguredCmd(repoPath, "stageDeployCmd", configured);

  if (hasFrontendStageDeployScript(repoPath)) {
    // No DEPLOY_S3_TOOL: the deploy script resolves it itself — s5cmd when installed,
    // else the aws CLI with a one-line install hint. Forcing aws here (which this did,
    // because s5cmd is often missing on laptops) pinned every chong deploy to the
    // slower tool even on machines that had s5cmd.
    // FORCE skips the tty prompt. CI=true makes pnpm non-interactive
    // (confirmModulesPurge). DEPLOY_SKIP_INSTALL=1 relies on the deploy-shadow
    // node_modules symlink — no reinstall in the worktree.
    return "CI=true FORCE=1 DEPLOY_SKIP_INSTALL=1 ./scripts/deploy-frontend.sh ci";
  }

  return packageJsonStageDeploy(repoPath);
}

/** `deploy:prod` from the repo's own package.json, if it has one. */
function packageJsonProdDeploy(repoPath: string): string | null {
  const pkgPath = path.join(repoPath, "package.json");
  if (!existsSync(pkgPath)) return null;
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
      scripts?: Record<string, string>;
    };
    return pkg?.scripts?.["deploy:prod"] ? "npm run deploy:prod" : null;
  } catch {
    return null;
  }
}

/**
 * Command for a LOCAL prod deploy, or null when this repo has no way to do one.
 *
 * Null is meaningful: the TUI falls back to the original push-the-branch-only prompt
 * when there is nothing to run locally, rather than offering a choice it cannot honour.
 */
export function defaultProdDeployCmd(repoPath: string): string | null {
  const raw = loadRepoDeployConfig(repoPath).prodDeployCmd;
  const configured = typeof raw === "string" ? raw.trim() : "";
  if (configured) return rejectUnsafeConfiguredCmd(repoPath, "prodDeployCmd", configured);

  if (hasFrontendStageDeployScript(repoPath)) {
    // Same flags as the stage command — FORCE skips the tty prompt, CI makes pnpm
    // non-interactive, DEPLOY_SKIP_INSTALL relies on the deploy-shadow node_modules symlink.
    // Preferred over package.json's `deploy:prod` so phased DEPLOY_PHASE=build/upload/post
    // and non-interactive FORCE=1 work reliably on FRONTEND.
    return "CI=true FORCE=1 DEPLOY_SKIP_INSTALL=1 ./scripts/deploy-frontend.sh prod";
  }

  return packageJsonProdDeploy(repoPath);
}

/**
 * Create `<repo>/.chong/` and make sure git ignores it.
 *
 * chong writes per-repo state there (deployed-SHA backup, config, `new` worktrees), none
 * of which belongs in the watched repo's history — and committing it by accident in a
 * shared working tree is exactly the sort of thing that lands in someone else's commit.
 * Appends to `.gitignore` only when no existing rule already covers it, and never rewrites
 * what is there.
 */
export function loadRepoDeployConfigAt(repoPath: string, ref?: string | null): RepoDeployConfig {
  if (ref && detectVcs(repoPath)?.kind !== "akk") {
    try {
      const r = Bun.spawnSync(["git", "show", `${ref}:.chong/config.json`], {
        cwd: repoPath,
        stdout: "pipe",
        stderr: "pipe",
        timeout: 5_000,
      });
      if (r.exitCode === 0) {
        const text = r.stdout.toString("utf8").trim();
        if (text) return JSON.parse(text) as RepoDeployConfig;
      }
    } catch {
      /* fall through to working-tree config */
    }
  }
  return loadRepoDeployConfig(repoPath);
}

export function ensureChongIgnored(repoPath: string): void {
  try {
    mkdirSync(path.join(repoPath, ".chong"), { recursive: true });
  } catch {
    return;
  }
  const gitignore = path.join(repoPath, ".gitignore");
  const akkIgnore = path.join(repoPath, ".ignore");
  const isAkk = detectVcs(repoPath)?.kind === "akk";
  const hasRule = (file: string): boolean => {
    if (!existsSync(file)) return false;
    try {
      return readFileSync(file, "utf8")
        .split("\n")
        .map((l) => l.trim())
        .some((l) =>
          [".chong", ".chong/", ".chong/*", "/.chong", "/.chong/", "/.chong/*"].includes(l),
        );
    } catch {
      return false;
    }
  };
  if (hasRule(gitignore) || (isAkk && hasRule(akkIgnore))) return;

  const target = isAkk && (existsSync(akkIgnore) || !existsSync(gitignore)) ? akkIgnore : gitignore;
  try {
    const existing = existsSync(target) ? readFileSync(target, "utf8") : "";
    const prefix = existing === "" || existing.endsWith("\n") ? "" : "\n";
    appendFileSync(
      target,
      `${prefix}\n# chong: machine-local state ignored, per-repo config committed.\n# The trailing /* matters: git does not descend into an ignored DIRECTORY, so a\n# negation for a file inside one is unreachable and config.json stays ignored.\n.chong/*\n!.chong/config.json\n`,
    );
  } catch {
    // Not fatal — worst case the user sees .chong/ as untracked.
  }
}

/** Resolve effective deploy command, or null if this repo can't local-deploy stage. */
export function resolveStageDeployCmd(repoPath: string, configured: string): string | null {
  const trimmed = configured.trim();
  if (trimmed) return trimmed;
  return defaultStageDeployCmd(repoPath);
}

/**
 * Caller identity for the notify-discord relay. A literal, not the local
 * `repoPath` variable used elsewhere in this file: it names the repo that owns
 * this code, not the repo being deployed.
 */
export const DISCORD_NOTIFY_REPO_PATH = "https://github.com/sesam/chong";

function chongNotifyTokenPath(homeDir = homedir()): string {
  return path.join(homeDir, ".chong", "notify-token");
}

function writeChongNotifyToken(token: string, homeDir = homedir()): boolean {
  const value = token.trim();
  if (!value) return false;
  const file = chongNotifyTokenPath(homeDir);
  try {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, `${value}\n`, { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

function parseEnvLineValue(output: string, key: string): string {
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const k = trimmed.slice(0, eq).replace(/^export\s+/, "").trim();
    if (k !== key) continue;
    let v = trimmed.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    if (v) return v.trim();
  }
  return "";
}

async function fetchNotifyTokenFromAkk(): Promise<string> {
  const attempts: string[][] = [
    ["akk", "env", "--show", "chong"],
    ["akk", "--profile", "42b", "env", "--show", "chong"],
  ];
  for (const cmd of attempts) {
    try {
      const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "ignore" });
      const timer = setTimeout(() => {
        try {
          proc.kill();
        } catch {
          /* ignore */
        }
      }, 6_000);
      const out = await new Response(proc.stdout).text();
      const code = await proc.exited;
      clearTimeout(timer);
      if (code === 0) {
        const tok = parseEnvLineValue(out, "DISCORD_NOTIFY_TOKEN");
        if (tok) return tok;
      }
    } catch {
      /* akk unavailable or not enrolled */
    }
  }
  return "";
}

async function mintNotifyTokenFromSeed(
  seed: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const cleanSeed = seed.trim();
  if (!cleanSeed) return "";
  const mintProof = createHmac("sha256", cleanSeed).update(DISCORD_NOTIFY_REPO_PATH).digest("hex");
  const body = JSON.stringify({ repoPath: DISCORD_NOTIFY_REPO_PATH, mintProof });
  for (const endpoint of DISCORD_ENDPOINTS) {
    try {
      const res = await fetchImpl(`${endpoint}/mint`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "User-Agent": `chong (Bun/${Bun.version})` },
        body,
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) continue;
      const data = (await res.json()) as { token?: unknown };
      const tok = typeof data?.token === "string" ? data.token.trim() : "";
      if (tok) return tok;
    } catch {
      /* try next endpoint */
    }
  }
  return "";
}

export interface ResolveNotifyTokenOptions {
  env?: Record<string, string | undefined>;
  homeDir?: string;
  fetchFromAkk?: () => Promise<string>;
  fetchImpl?: typeof fetch;
}

/**
 * Resolve chong's service token for the notify-discord relay, auto-provisioning and caching
 * it at `~/.chong/notify-token` (`0600`) whenever possible:
 *   1. `DISCORD_NOTIFY_TOKEN` env var
 *   2. `~/.chong/notify-token`
 *   3. `akk env --show chong` (`ENV_CHONG` bundle on akk.42b.eu) → cached to `~/.chong/notify-token`
 *   4. `DISCORD_MINT_SEED` env var → `POST /mint` for `https://github.com/sesam/chong` → cached
 */
export async function resolveDiscordNotifyToken(
  opts: ResolveNotifyTokenOptions = {},
): Promise<string> {
  const env = opts.env ?? process.env;
  const homeDir = opts.homeDir ?? homedir();

  const fromEnv = String(env.DISCORD_NOTIFY_TOKEN || "").trim();
  if (fromEnv) return fromEnv;

  try {
    const fromFile = readFileSync(chongNotifyTokenPath(homeDir), "utf8").trim();
    if (fromFile) return fromFile;
  } catch {
    /* file absent — try auto-provisioning below */
  }

  const fromAkk = await (opts.fetchFromAkk ?? fetchNotifyTokenFromAkk)();
  if (fromAkk) {
    writeChongNotifyToken(fromAkk, homeDir);
    return fromAkk;
  }

  const seed = String(env.DISCORD_MINT_SEED || "").trim();
  if (seed) {
    const minted = await mintNotifyTokenFromSeed(seed, opts.fetchImpl ?? fetch);
    if (minted) {
      writeChongNotifyToken(minted, homeDir);
      return minted;
    }
  }

  return "";
}

let warnedMissingNotifyToken = false;

export async function notifyDiscordStage(
  message: string,
  opts: ResolveNotifyTokenOptions = {},
): Promise<boolean> {
  const token = await resolveDiscordNotifyToken(opts);
  const source = `chong/stage-deploy@${hostname()}`;
  if (!token && !warnedMissingNotifyToken) {
    warnedMissingNotifyToken = true;
    console.error(
      `[chong] warning: DISCORD_NOTIFY_TOKEN not found (env, ~/.chong/notify-token, or akk env chong) — posting unauthenticated as ${source}`,
    );
  }
  // Always send `repoPath` + `source` (and a chong User-Agent) so even an unauthenticated post
  // on a brand-new machine identifies the exact sender and host in notify-discord's watchtower DM.
  // Never send `token: ""` — omit `token` when absent so delivery still succeeds.
  const payload = JSON.stringify({
    webhookUrl: DISCORD_CHANNEL,
    message,
    repoPath: DISCORD_NOTIFY_REPO_PATH,
    source,
    ...(token ? { token } : {}),
  });
  const fetchImpl = opts.fetchImpl ?? fetch;
  for (const endpoint of DISCORD_ENDPOINTS) {
    try {
      const res = await fetchImpl(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": `chong (Bun/${Bun.version})`,
        },
        body: payload,
        signal: AbortSignal.timeout(10_000),
      });
      if (res.ok) return true;
    } catch {
      /* try next */
    }
  }
  return false;
}

/** Cap so the Discord body stays under the 2000-char webhook limit. */
const DISCORD_COMMIT_LIST_LIMIT = 40;

/**
 * Build the stage-success Discord body in the same multi-line shape as FE CI:
 * header + fenced list of `- <short> <subject> (<author>)` lines.
 */
export async function formatStageDeployDiscordMessage(
  repoPath: string,
  tip: string,
  previousSha: string | null,
): Promise<string> {
  const header = "✅ FE stage (chong local) deployed! Included commits:";

  let commits =
    previousSha && previousSha.toLowerCase() !== tip.toLowerCase()
      ? await repo.logBetweenShas(repoPath, tip, previousSha, DISCORD_COMMIT_LIST_LIMIT + 1)
      : [];

  if (commits.length === 0) {
    const tipMeta = await repo.commitMeta(repoPath, tip);
    commits = tipMeta ? [tipMeta] : [];
  }

  const truncated = commits.length > DISCORD_COMMIT_LIST_LIMIT;
  const shown = truncated ? commits.slice(0, DISCORD_COMMIT_LIST_LIMIT) : commits;
  const lines =
    shown.length > 0
      ? shown.map((c) => `- ${c.short} ${c.subject} (${c.author || "unknown"})`)
      : ["- no commits in this push"];
  if (truncated) lines.push(`- … and more (showing ${DISCORD_COMMIT_LIST_LIMIT})`);

  return `${header}\n\`\`\`\n${lines.join("\n")}\n\`\`\``;
}

async function writeS3Marker(bucket: string, key: string, value: string): Promise<string | null> {
  const verified = await writeS3ShaMarkerVerified(bucket, key, value.trim());
  if (verified.ok) return null;
  if (verified.mismatch) {
    return (
      verified.error ||
      `S3 marker read-back mismatch for ${key}: wrote ${verified.mismatch.expected.slice(0, 12)}… got ${verified.mismatch.actual?.slice(0, 12) ?? "(missing)"}…`
    );
  }
  return verified.error || `aws s3 cp failed for ${key}`;
}

/** Upload the commit marker; verifies read-back. */
export async function writeS3DeployedSha(bucket: string, sha: string): Promise<string | null> {
  return writeS3Marker(bucket, DEPLOYED_SHA_KEY, sha);
}

/**
 * Upload the tree marker — what the GitHub stage gate compares to decide it can no-op.
 *
 * It has to be the tree rather than the commit: `chong watch` promotes main → origin/main
 * by re-creating commits, so the same content is deployed under one sha from here and a
 * different sha from a CI run, and a sha comparison never matched. Trees are identical
 * for identical content, so both routes agree. Mirrors what FRONTEND's
 * scripts/deploy-frontend.sh writes, so either deploy path leaves the same marker.
 */
export async function writeS3DeployedTree(bucket: string, tree: string): Promise<string | null> {
  return writeS3Marker(bucket, DEPLOYED_TREE_KEY, tree);
}

async function alertMarkerMismatch(
  _target: "stage" | "prod",
  detail: string,
  note?: (msg: string) => void,
): Promise<void> {
  // Local only — Discord is reserved for successful deploys.
  note?.(`S3 marker write verify failed — ${detail}`);
}

/**
 * Soft-claim the deploy bucket. Returns a deferred result when another watch holds it.
 * Caller must `releaseDeployClaim` in a finally when acquire succeeds.
 */
async function claimOrDefer(
  bucket: string | null,
  sha: string,
  processId: string,
  target: "stage" | "prod",
  opts: { force?: boolean; onProgress?: (msg: string) => void },
): Promise<
  | { proceed: true; claim: DeployClaim | null; bucket: string | null }
  | { proceed: false; result: StageDeployResult }
> {
  if (!bucket) return { proceed: true, claim: null, bucket: null };

  const acquired = await acquireDeployClaim(bucket, sha, processId, {
    force: opts.force,
    onProgress: opts.onProgress,
  });

  if (acquired.ok) {
    if (acquired.forced) {
      opts.onProgress?.(`deploy ${target}: forced claim as ${formatClaimHolder(acquired.claim)}`);
    }
    return { proceed: true, claim: acquired.claim, bucket };
  }

  if (acquired.reason === "held") {
    return {
      proceed: false,
      result: {
        action: "deferred",
        message: `${target} deploy deferred — in progress by ${formatClaimHolder(acquired.claim)}`,
        sha,
        claim: acquired.claim,
      },
    };
  }

  if (acquired.reason === "verify") {
    const detail =
      acquired.error || `claim verify failed (expected ${acquired.expected.id.slice(0, 8)}…)`;
    return {
      proceed: false,
      result: { action: "error", message: detail, sha },
    };
  }

  if (acquired.reason === "no-bucket") {
    // Not a write failure: acquireDeployClaim never got as far as writing anything. This
    // repo's .chong/config.json is missing the marker bucket key for this target — a config
    // gap, distinct from an S3 write failing.
    const key = target === "stage" ? "stageDeployedShaBucket" : "prodDeployedShaBucket";
    return {
      proceed: false,
      result: {
        action: "error",
        message: `no ${key} configured in .chong/config.json — cannot claim a ${target} deploy marker bucket`,
        sha,
      },
    };
  }

  return {
    proceed: false,
    result: {
      action: "error",
      message: `deploy claim write failed: ${acquired.error}`,
      sha,
    },
  };
}

/** Re-check claim ownership just before the expensive upload; defer if we lost it. */
async function confirmClaimBeforeUpload(
  bucket: string | null,
  claim: DeployClaim | null,
  sha: string,
  target: "stage" | "prod",
  force: boolean,
): Promise<StageDeployResult | null> {
  if (!bucket || !claim) return null;
  const current = await readDeployClaim(bucket);
  if (current && current.id === claim.id) return null;
  if (force) return null;
  if (current) {
    return {
      action: "deferred",
      message: `${target} deploy deferred before upload — claim now held by ${formatClaimHolder(current)}`,
      sha,
      claim: current,
    };
  }
  return {
    action: "deferred",
    message: `${target} deploy deferred before upload — claim cleared by another writer`,
    sha,
  };
}

/**
 * What {@link verifyBeforeUpload} needs from the outside world, injected so the rules can be
 * tested without S3 or git.
 */
export type PreUploadDeps = {
  /** Current claim in the marker bucket (null = none / no bucket). */
  readClaim: () => Promise<DeployClaim | null>;
  /** `git fetch` the main branch, then its remote tip. Null when origin is not checked. */
  fetchRemoteTip: (() => Promise<{ sha: string } | { error: string }>) | null;
  /** Live deployed commit right now (S3 marker / local tracker). */
  readLiveCommit: () => Promise<string | null>;
  now?: () => number;
};

/**
 * Last check before the deploy command runs. A deploy can sit a long time between deciding
 * what to ship and shipping it (debounce, claim wait, lint gate with an agent fix, a laptop
 * lid closed half-way). On 2026-11-06 a watch on another machine deployed a commit that
 * origin had already replaced, overwriting a newer stage. So, immediately before the
 * upload, all three must still hold:
 *   1. the claim is still exactly the one we wrote (same process id AND same sha) and has
 *      not gone stale (a stale claim means we were asleep long enough for others to take it);
 *   2. origin's main, freshly fetched, still points at the sha we are about to ship
 *      (stage only; prod ships an explicitly chosen sha);
 *   3. nobody deployed in the meantime (the live commit is what it was when we started).
 * Any failure defers; the next tick starts over from the fresh state. A failed fetch also
 * defers: shipping without knowing where origin is was the failure mode.
 */
export async function verifyBeforeUpload(
  input: {
    target: "stage" | "prod";
    sha: string;
    claim: DeployClaim | null;
    liveAtStart: string | null;
    force?: boolean;
    remoteRef?: string;
  },
  deps: PreUploadDeps,
): Promise<StageDeployResult | null> {
  const { target, claim, force } = input;
  const sha = input.sha.toLowerCase();
  const short = (x: string) => x.slice(0, 7);
  const deferred = (
    message: string,
    extra: Partial<StageDeployResult> = {},
  ): StageDeployResult => ({
    action: "deferred",
    message: `${target} deploy deferred before upload — ${message}`,
    sha,
    ...extra,
  });

  if (claim && !force) {
    const current = await deps.readClaim();
    if (!current) return deferred("claim cleared by another writer");
    if (current.id !== claim.id) {
      return deferred(`claim now held by ${formatClaimHolder(current)}`, { claim: current });
    }
    if (!sameSha(current.sha, claim.sha) || !sameSha(current.sha, sha)) {
      return deferred(`claim is for ${short(current.sha)}, not ${short(sha)}`);
    }
    if (isClaimStale(current, deps.now?.() ?? Date.now())) {
      return deferred("our claim went stale (machine asleep?); starting over");
    }
  }

  if (deps.fetchRemoteTip) {
    const ref = input.remoteRef ?? "origin/main";
    const res = await deps.fetchRemoteTip();
    if ("error" in res)
      return deferred(`could not fetch ${ref} to confirm the tip (${res.error.slice(0, 120)})`);
    const now = res.sha.toLowerCase();
    if (!now) return deferred(`could not resolve ${ref} after fetch`);
    if (!sameSha(now, sha)) {
      return deferred(
        `${ref} moved to ${short(now)} since this deploy picked ${short(sha)}; the next tick ships the new tip`,
      );
    }
  }

  const liveNow = (await deps.readLiveCommit())?.toLowerCase() ?? null;
  const liveStart = input.liveAtStart?.toLowerCase() ?? null;
  // Another machine finished deploying this exact SHA while we were building — skip duplicate upload.
  if (!force && liveNow && sameSha(liveNow, sha) && !sameSha(liveStart, sha)) {
    return {
      action: "noop",
      message: `${target} already deployed ${short(sha)} by another watch — skipping duplicate upload`,
      sha,
    };
  }
  if (liveNow !== liveStart && !sameSha(liveNow, liveStart) && !sameSha(liveNow, sha)) {
    return deferred(
      `${target} changed to ${liveNow ? short(liveNow) : "(none)"} while this deploy was preparing`,
    );
  }
  return null;
}

export async function readS3DeployedSha(bucket: string): Promise<string | null> {
  return readS3ShaMarker(bucket, DEPLOYED_SHA_KEY);
}

/** Read the tree marker the stage/prod CI gate compares (identical content ⇒ same tree). */
export async function readS3DeployedTree(bucket: string): Promise<string | null> {
  return readS3ShaMarker(bucket, DEPLOYED_TREE_KEY);
}

async function readS3ShaMarker(bucket: string, key: string): Promise<string | null> {
  const raw = await s3ReadText(bucket, key);
  if (raw === null) return null;
  const out = raw.trim();
  return HEX_SHA_RE.test(out) ? out.toLowerCase() : null;
}

/**
 * Best-known live stage tip.
 *
 * Pass `includeTree: false` during routine 15s polling (which only uses `.commit`) to
 * avoid fetching `deployed-tree-sha.txt` unnecessarily, and skip rewriting the local
 * branch/backup file when it already matches `live.commit`.
 */
export async function resolveLiveStageTip(
  repoPath: string,
  stageBranch = STAGE_TRACK_BRANCH,
  opts: { includeTree?: boolean } = {},
): Promise<LiveDeployTip> {
  const includeTree = opts.includeTree !== false;
  const markerBucket = stageDeployedShaBucket(repoPath);
  const [s3Commit, s3Tree, branchSha] = await Promise.all([
    markerBucket ? readS3DeployedSha(markerBucket) : Promise.resolve(null),
    markerBucket && includeTree ? readS3DeployedTree(markerBucket) : Promise.resolve(null),
    repo.localSha(repoPath, stageBranch),
  ]);
  const fileSha = readLocalDeployedSha(repoPath);
  const live = selectLiveDeployTip({ s3Commit, s3Tree, branchSha, fileSha });

  if (live.commit) {
    const lowerBranch = branchSha?.toLowerCase() ?? null;
    const lowerFile = fileSha?.toLowerCase() ?? null;
    if (lowerBranch && lowerBranch !== live.commit) {
      // Legacy local tracking ref only — never create stage just to sync the tip.
      const err = await markLocalStageDeployed(repoPath, live.commit, stageBranch);
      if (err && lowerFile !== live.commit) writeLocalDeployedSha(repoPath, live.commit);
    } else if (lowerFile !== live.commit) {
      writeLocalDeployedSha(repoPath, live.commit);
    }
  }
  return live;
}

/**
 * Best-known live stage commit SHA (compat wrapper around {@link resolveLiveStageTip}).
 */
export async function resolveDeployedStageSha(
  repoPath: string,
  stageBranch = STAGE_TRACK_BRANCH,
): Promise<string | null> {
  return (await resolveLiveStageTip(repoPath, stageBranch, { includeTree: false })).commit;
}

/**
 * Best-known live production tip.
 *
 * Pass `includeTree: false` during routine polling to skip reading `deployed-tree-sha.txt`.
 */
export async function resolveLiveProdTip(
  repoPath: string,
  opts: { includeTree?: boolean } = {},
): Promise<LiveDeployTip> {
  const includeTree = opts.includeTree !== false;
  const markerBucket = prodDeployedShaBucket(repoPath);
  if (!markerBucket) {
    return { commit: null, tree: null, source: "none" };
  }
  const [s3Commit, s3Tree, localProdSha] = await Promise.all([
    readS3DeployedSha(markerBucket),
    includeTree ? readS3DeployedTree(markerBucket) : Promise.resolve(null),
    repo.localSha(repoPath, "prod"),
  ]);
  const live = selectLiveDeployTip({
    s3Commit,
    s3Tree,
    branchSha: null,
    fileSha: null,
  });
  if (live.commit && localProdSha?.toLowerCase() !== live.commit) {
    // Advance local `prod` only when that legacy tracking branch already exists.
    // Trunk-based repos rely on the S3 marker alone — do not create env branches.
    await repo.updateLocalBranchIfExists(repoPath, "prod", live.commit);
  }
  return live;
}

export async function resolveDeployedProdSha(repoPath: string): Promise<string | null> {
  return (await resolveLiveProdTip(repoPath)).commit;
}

/** True when tip's commit or tree already matches a live deploy tip. */
export function liveTipCoversSha(
  live: LiveDeployTip,
  tipCommit: string,
  tipTree: string | null,
): boolean {
  const tip = tipCommit.toLowerCase();
  if (live.commit && sameSha(live.commit, tip)) return true;
  if (live.tree && tipTree && live.tree === tipTree.toLowerCase()) return true;
  return false;
}

/** Grace period between SIGTERM and SIGKILL when an abort has to reach a process group. */
const ABORT_KILL_GRACE_MS = 5_000;
/** Default ceiling for a single deploy command on an always-on watcher (25 min). */
const DEFAULT_DEPLOY_TIMEOUT_MS = 25 * 60 * 1_000;

function deployTimeoutMs(override?: number): number {
  if (override !== undefined && Number.isFinite(override) && override > 0) return override;
  const fromEnv = Number(process.env.CHONG_DEPLOY_TIMEOUT_MS);
  return Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv : DEFAULT_DEPLOY_TIMEOUT_MS;
}

export async function runDeployCommand(
  shadowPath: string,
  cmd: string,
  historyFile?: string,
  opts: {
    /** When this returns true, kill the deploy process (lost soft claim). */
    shouldAbort?: () => boolean;
    /** Optional overall ceiling in ms (default 25m). */
    timeoutMs?: number;
    /** Label + sha for saving full output on failure under ~/.chong/logs/. */
    logMeta?: { target: string; sha: string };
    /** Extra environment for the command (e.g. `DEPLOY_PHASE`). */
    env?: Record<string, string>;
  } = {},
): Promise<{ ok: boolean; output: string; aborted?: boolean; logPath?: string | null }> {
  if (opts.shouldAbort?.()) {
    return {
      ok: false,
      output: "aborted: lost deploy claim before start",
      aborted: true,
      logPath: null,
    };
  }
  const maxMs = deployTimeoutMs(opts.timeoutMs);
  const openedLog = opts.logMeta ? openDeployLogFile(opts.logMeta.target, opts.logMeta.sha) : null;
  const logRef: { fd: number | null } | undefined = openedLog ? { fd: openedLog.fd } : undefined;

  let unregisterGroup = () => {};
  let aborted = false;
  let timedOut = false;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let hardTimer: ReturnType<typeof setTimeout> | undefined;
  let poll: ReturnType<typeof setInterval> | undefined;
  let overallTimer: ReturnType<typeof setTimeout> | undefined;
  let stdout = "";
  let stderr = "";
  let code = -1;

  try {
    const proc = Bun.spawn(["bash", "-c", cmd], {
      cwd: shadowPath,
      stdout: "pipe",
      stderr: "pipe",
      detached: true,
      env: deployAwsEnv(process.env, {
        CI: "true",
        FORCE: "1",
        DEPLOY_SKIP_INSTALL: process.env.DEPLOY_SKIP_INSTALL ?? "1",
        SKIP_SOURCEMAP: process.env.SKIP_SOURCEMAP ?? "1",
        HOME: process.env.HOME ?? homedir(),
        // The deploy script logs one row per deploy. cwd is a throwaway shadow worktree,
        // so without this the row is written there and discarded with it.
        ...(historyFile ? { DEPLOY_HISTORY_FILE: historyFile } : {}),
        ...opts.env,
      }),
    });
    unregisterGroup = registerActiveProcessGroup(proc.pid);

    // Negative pid signals the whole process group `detached` created above, not just `bash`.
    const killGroup = (signal: "SIGTERM" | "SIGKILL") => {
      try {
        process.kill(-proc.pid, signal);
      } catch {
        /* process group already gone */
      }
    };

    let resolveHard!: (v: "hard-timeout") => void;
    const hardRace = new Promise<"hard-timeout">((r) => {
      resolveHard = r;
    });

    const triggerKill = (reason: "abort" | "timeout") => {
      if (aborted || timedOut) return;
      if (reason === "abort") aborted = true;
      else timedOut = true;
      killGroup("SIGTERM");
      killTimer = setTimeout(() => {
        killGroup("SIGKILL");
        // Bound drain even if a daemonized grandchild escaped the process group via setsid().
        hardTimer = setTimeout(() => resolveHard("hard-timeout"), 5_000);
        hardTimer.unref();
      }, ABORT_KILL_GRACE_MS);
      killTimer.unref();
    };

    poll = setInterval(() => {
      if (opts.shouldAbort?.()) triggerKill("abort");
    }, 2_000);
    poll.unref();

    overallTimer = setTimeout(() => triggerKill("timeout"), maxMs);
    overallTimer.unref();

    const drain = (async () => {
      const [out, err, exitCode] = await Promise.all([
        readStreamCapped(proc.stdout, 256 * 1024, logRef),
        readStreamCapped(proc.stderr, 256 * 1024, logRef),
        proc.exited,
      ]);
      return { stdout: out, stderr: err, code: exitCode };
    })();

    const settled = await Promise.race([drain, hardRace]);
    if (settled === "hard-timeout") {
      stderr = timedOut
        ? `deploy timed out after ${Math.round(maxMs / 60_000)}m (a grandchild held output pipes open after SIGKILL)`
        : "aborted: lost deploy claim mid-upload (pipe held open after SIGKILL)";
    } else {
      ({ stdout, stderr, code } = settled);
    }
  } finally {
    unregisterGroup();
    if (poll) clearInterval(poll);
    if (overallTimer) clearTimeout(overallTimer);
    if (killTimer) clearTimeout(killTimer);
    if (hardTimer) clearTimeout(hardTimer);
    if (logRef) {
      // Null out fd BEFORE closing so any background stream reader after hard-timeout
      // never writes into a recycled POSIX file descriptor.
      const fd = logRef.fd;
      logRef.fd = null;
      closeFdSafe(fd ?? undefined);
    }
  }

  const ok = code === 0 && !aborted && !timedOut;
  let logPath: string | null = null;
  if (openedLog) {
    if (ok) {
      // Remove log on success to keep ~/.chong/logs clean; keep only failures.
      try {
        unlinkSync(openedLog.path);
      } catch {
        /* ignore */
      }
    } else {
      logPath = openedLog.path;
      pruneDeployLogs();
    }
  }

  const output = `${stdout}\n${stderr}`.trim();
  if (aborted) {
    return {
      ok: false,
      output: output || "aborted: lost deploy claim mid-upload",
      aborted: true,
      logPath,
    };
  }
  if (timedOut) {
    return {
      ok: false,
      output: output || `deploy timed out after ${Math.round(maxMs / 60_000)}m`,
      logPath,
    };
  }
  return { ok, output, logPath };
}

/**
 * Bound on a single heartbeat attempt — comfortably shorter than both
 * {@link CLAIM_HEARTBEAT_MS} (so a timed-out attempt frees the in-flight guard before the
 * next tick is due) and {@link CLAIM_STALE_MS} (so a hang here is nowhere near enough to
 * make another watch consider the claim stale on its own).
 */
export const HEARTBEAT_ATTEMPT_TIMEOUT_MS = 25_000;

/**
 * Consecutive heartbeat failures (thrown errors or timeouts) before treating the claim as
 * lost. Transient slowdowns under heavy build/upload CPU/IO load must not abort a live
 * deploy; 5 consecutive failures (~2.5 min) means this watch genuinely cannot maintain
 * the claim, and believing it still holds one it cannot refresh is worse than giving it up.
 */
export const HEARTBEAT_FAILURE_LIMIT = 5;

/**
 * Race `promise` against `ms`, rejecting on timeout. `Promise.race` attaches a reaction to
 * both promises up front, so if `promise` settles after the timeout already won, that later
 * settlement is still "handled" — it can never surface as an unhandled rejection.
 */
function withTimeout<T>(promise: Promise<T>, ms: number, timeoutMessage: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<T>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(timeoutMessage)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Heartbeat the S3 claim while an upload runs; invoke onLost if stolen.
 *
 * `opts.heartbeat` / `opts.intervalMs` exist only so tests can inject a slow fake and a
 * short interval without touching real S3 or waiting on the real {@link CLAIM_HEARTBEAT_MS}.
 *
 * Each attempt is bounded by `opts.timeoutMs` (default {@link HEARTBEAT_ATTEMPT_TIMEOUT_MS}):
 * `beat()` reaches `Bun.spawn(["aws", ...])` with no timeout of its own, and a stalled
 * `aws s3 cp` (a common S3 CLI failure mode) would otherwise leave the in-flight guard stuck
 * forever, skipping every later tick — worse than not having the guard at all. A throw from
 * `beat()` (e.g. `aws` missing from PATH) is caught here rather than left to escape `void
 * tick()` as an unhandled rejection, which previously took the whole `chong watch` process
 * down. Failures and timeouts are reported via `opts.onProgress` and counted; after
 * {@link HEARTBEAT_FAILURE_LIMIT} in a row the claim is treated as lost (same as an explicit
 * `beat() -> false`) rather than swallowed indefinitely — a `chong watch` that cannot refresh
 * its claim should stop believing it holds one.
 */
export function startClaimHeartbeat(
  bucket: string | null,
  claim: DeployClaim | null,
  onLost: () => void,
  opts: {
    heartbeat?: (bucket: string, claim: DeployClaim) => Promise<boolean>;
    intervalMs?: number;
    timeoutMs?: number;
    onProgress?: (msg: string) => void;
  } = {},
): () => Promise<void> {
  if (!bucket || !claim) return async () => {};
  const intervalMs = opts.intervalMs ?? CLAIM_HEARTBEAT_MS;
  const timeoutMs = opts.timeoutMs ?? HEARTBEAT_ATTEMPT_TIMEOUT_MS;
  const beat =
    opts.heartbeat ?? ((b: string, cl: DeployClaim) => heartbeatDeployClaim(b, cl, "", timeoutMs));
  const note = opts.onProgress ?? (() => {});
  let stopped = false;
  let lost = false;
  // In-flight guard: a slow S3 round-trip must not let the next tick stack on top of it —
  // overlapping heartbeats can complete out of order and race the claim-release logic.
  let currentTick: Promise<void> | null = null;
  let consecutiveFailures = 0;
  const tick = async () => {
    if (stopped || lost || currentTick) return;
    const p = (async () => {
      try {
        const ok = await withTimeout(beat(bucket, claim), timeoutMs, "heartbeat timed out");
        if (stopped) return;
        consecutiveFailures = 0;
        if (!ok) {
          lost = true;
          onLost();
        }
      } catch (err) {
        if (stopped) return;
        consecutiveFailures += 1;
        const msg = err instanceof Error ? err.message : String(err);
        note(
          `deploy: heartbeat attempt failed (${consecutiveFailures}/${HEARTBEAT_FAILURE_LIMIT}) — ${msg.slice(0, 160)}`,
        );
        if (consecutiveFailures >= HEARTBEAT_FAILURE_LIMIT && !lost) {
          lost = true;
          note("deploy: heartbeat failed repeatedly — treating claim as lost");
          onLost();
        }
      } finally {
        currentTick = null;
      }
    })();
    currentTick = p;
    await p;
  };
  const timer = setInterval(() => {
    void tick();
  }, intervalMs);
  timer.unref();
  void tick();
  return async () => {
    stopped = true;
    clearInterval(timer);
    if (currentTick) await currentTick.catch(() => {});
  };
}

/**
 * Whether the deploy of `sha` can run as a build (before the deploy claim) and an upload
 * (under it). Only `scripts/deploy-frontend.sh` understands `DEPLOY_PHASE`, and only from
 * the commit that taught it, so this reads the script *at `sha`*, not the working tree: an
 * older tip still deploys in one step.
 */
export async function deployPhasesAt(
  repoPath: string,
  sha: string,
  deployCmd: string,
): Promise<DeployPhases | null> {
  if (!/\bdeploy-frontend\.sh\b/.test(deployCmd)) return null;
  const res = await git(["show", `${sha}:scripts/deploy-frontend.sh`], repoPath);
  if (!res.ok || !res.out.includes("DEPLOY_PHASE")) return null;
  // `# chong-phases: build upload post` — the first split script (FRONTEND fe75b6d) had no
  // such line and ran the post-deploy work inside its upload phase.
  const declared = /chong-phases:([^\n]*)/.exec(res.out)?.[1]?.split(/\s+/) ?? [];
  return { post: declared.includes("post") };
}

/** What a phased deploy script can do beyond build + upload. */
export type DeployPhases = { post: boolean };

/**
 * `DEPLOY_PHASE=post`, after the claim is released: the work that follows a live deploy
 * (tag push, bucket report, asset GC). Advisory, like the script's own post-deploy jobs:
 * the bundle is already live, so a failure here is a note, never a failed deploy.
 */
async function runPostPhase(
  shadowPath: string,
  deployCmd: string,
  target: "stage" | "prod",
  sha: string,
  note: (msg: string) => void,
): Promise<void> {
  note(`deploy ${target}: post-deploy jobs (claim already released)…`);
  const run = await runDeployCommand(shadowPath, deployCmd, undefined, {
    env: { DEPLOY_PHASE: "post" },
    logMeta: { target: `${target}-post`, sha },
  });
  if (!run.ok) {
    const where = run.logPath ? ` (log: ${run.logPath})` : "";
    note(`deploy ${target}: live, but post-deploy jobs failed${where}`);
  }
}

/**
 * `DEPLOY_PHASE=build` in the deploy shadow. Runs before the deploy claim, so a tree that
 * does not build never takes the claim (and never holds up another watch while it fails).
 * The script records what it built; the upload phase refuses a dist/ for any other tree.
 */
async function runBuildPhase(
  shadowPath: string,
  deployCmd: string,
  target: "stage" | "prod",
  sha: string,
  note: (msg: string) => void,
  shouldAbort?: () => boolean,
): Promise<StageDeployResult | null> {
  note(`deploy ${target}: building ${sha.slice(0, 7)} (before taking the deploy claim)…`);
  const run = await runDeployCommand(shadowPath, deployCmd, undefined, {
    env: { DEPLOY_PHASE: "build" },
    logMeta: { target: `${target}-build`, sha },
    shouldAbort,
  });
  if (run.ok) return null;
  if (run.aborted) {
    return {
      action: "deferred",
      message: `${target} build cancelled (lint gate ran fixes)`,
      sha,
    };
  }
  const where = run.logPath ? ` (full log: ${run.logPath})` : "";
  const tail = run.output.slice(-1500).split("\n").slice(-3).join(" | ");
  return {
    action: "error",
    message: `${target} build failed, deploy claim not taken${where}: ${tail || "non-zero exit"}`,
    sha,
  };
}

/**
 * Lint the files changed between `baseSha` and HEAD in the shadow worktree.
 * When baseSha is null, skip the gate (first deploy).
 *
 * `onTreeTouched` fires (and is awaited) when the gate goes past its first lint run into
 * the fix path, which may rewrite files in the shadow: a concurrent build is stopped first
 * and rebuilt after the tree settles.
 */
async function lintGate(
  repoPath: string,
  shadowPath: string,
  remote: string,
  mainBranch: string,
  stageBranch: string,
  baseSha: string | null,
  tip: string,
  agent: boolean,
  onTreeTouched?: () => void | Promise<void>,
  autoFix = true,
): Promise<StageDeployResult | null> {
  if (!baseSha) return null;

  const files = await lintableChangedFiles(git, shadowPath, baseSha, tip);
  if (files.length === 0) return null;

  // Repos that don't lint with oxlint (ESLint-only, e.g. Builder-backoffice) are gated by
  // their own `.chong/config.json` commit checks instead of a `pnpm exec oxlint` that can
  // only fail with "command not found".
  if (!repoUsesOxlint(shadowPath)) {
    const gate = await runRepoChecksLintGate(shadowPath, files);
    if (gate.ok) return null;
    return { action: "blocked", message: `lint blocks stage deploy: ${gate.message}`, sha: tip };
  }

  let run = await runLint(shadowPath, files);
  if (run.ok) return null;
  if (!autoFix) {
    const preview = formatLintSummary(run.errors).slice(0, 300);
    return {
      action: "blocked",
      message: `lint blocks stage deploy${preview ? `: ${preview}` : ""}`,
      sha: tip,
    };
  }
  await onTreeTouched?.();

  // Pass the exact `baseSha..tip` file list directly — works on trunk-based repos without
  // an `origin/stage` branch and avoids touching unrelated history when a stale ref exists.
  const fix = await runLintFix(
    repoPath,
    shadowPath,
    remote,
    mainBranch,
    mainBranch,
    stageBranch,
    files,
  );
  if (fix.committed && fix.pushed) {
    return {
      action: "fixed",
      message: "lint fix pushed to main — redeploy after tip moves",
      sha: tip,
    };
  }
  // The fix did not land on origin (push or commit failed), so the shadow now holds
  // changes `tip` does not. Re-linting it would pass and the deploy would build
  // tip-plus-fix while every marker recorded `tip`. Never deploy a tree that isn't tip.
  const head = await git(["rev-parse", "HEAD"], shadowPath);
  const dirty = await git(["status", "--porcelain", "--untracked-files=no"], shadowPath);
  if (head.out !== tip || dirty.out !== "") {
    return {
      action: "blocked",
      message: `lint fix did not reach ${mainBranch} (${(fix.error ?? "shadow differs from tip").slice(0, 160)}) — not deploying a tree that differs from ${tip.slice(0, 7)}`,
      sha: tip,
    };
  }
  run = await runLint(shadowPath, files);
  if (run.ok) return null;

  if (agent && isAgentableLintFailure(run.errors)) {
    const summary = [
      "lint errors before local stage deploy:",
      formatLintSummary(run.errors),
      "",
      run.output.slice(0, 4000),
    ].join("\n");
    const agentRes = await tryAgentLintFix(
      repoPath,
      shadowPath,
      summary,
      files,
      remote,
      mainBranch,
    );
    if (agentRes.fixed) {
      return {
        action: "fixed",
        message: "lint agent fixed → pushed to main — redeploy after tip moves",
        sha: tip,
      };
    }
    return { action: "blocked", message: agentRes.message, sha: tip };
  }

  const preview = formatLintSummary(run.errors).slice(0, 300);
  return {
    action: "blocked",
    message: `lint blocks stage deploy${preview ? `: ${preview}` : ""}`,
    sha: tip,
  };
}

/**
 * Block the deploy when any import specifier resolves to no file on disk.
 *
 * This catches what neither the build nor the tests can: a **lazy** `import()` is resolved
 * only when its chunk is first requested, so `vite build` succeeds and ships a route that
 * renders a blank page on navigation. A deletion or rename sweep is the usual cause — the
 * dangling import lives in a file the commit never touched.
 *
 * Unlike `lintGate` this does NOT diff against the last deployed SHA. Scoping it to
 * changed files would skip the importing file, which is exactly the one that matters. The
 * whole tree costs ~0.5s on a 1,700-file repo, so there is nothing to save.
 *
 * No auto-fix and no agent hand-off: the right repair is either restoring the deleted file
 * or removing its importer, and guessing between those is how a deploy ships the wrong one.
 */
async function unresolvedImportGate(
  shadowPath: string,
  tip: string,
): Promise<StageDeployResult | null> {
  let scan: ReturnType<typeof scanUnresolvedImports>;
  try {
    scan = scanUnresolvedImports(shadowPath);
  } catch (err) {
    // A gate that cannot run must not silently pass, but it also must not wedge the
    // pipeline over its own bug — surface it and let the deploy proceed to the other gates.
    const msg = err instanceof Error ? err.message : String(err);
    return { action: "blocked", message: `import scan failed: ${msg.slice(0, 160)}`, sha: tip };
  }

  if (scan.findings.length === 0) return null;

  const preview = formatUnresolvedSummary(scan.findings, 3).replace(/\n/g, " | ");
  return {
    action: "blocked",
    message: `${scan.findings.length} unresolved import(s) block stage deploy: ${preview.slice(0, 260)}`,
    sha: tip,
  };
}

/**
 * Keep a deploy shadow's worktree claim fresh for the duration of a long build/upload.
 * Main-shadow is touched by the watch clock; deploy trees are only held while deploying,
 * so without this a >20m deploy would look abandoned.
 */
function startDeployWorktreeTouch(shadowPath: string, processId: string): () => void {
  touchWorktreeClaim(shadowPath, processId);
  const id = setInterval(() => {
    touchWorktreeClaim(shadowPath, processId);
  }, WORKTREE_CLAIM_TOUCH_MS);
  return () => clearInterval(id);
}

/**
 * Symlink the source repo's `.venv` into a shadow, like `node_modules` — a Python repo has
 * no install step to repeat, and the deploy scripts expect the pinned interpreter there.
 * No-op when the source has no `.venv`.
 */
export function linkVenv(repoPath: string, shadowPath: string): void {
  const src = path.join(repoPath, ".venv");
  if (!existsSync(src)) return;
  const link = path.join(shadowPath, ".venv");
  try {
    const st = lstatSync(link);
    if (st.isSymbolicLink()) unlinkSync(link);
    else rmSync(link, { recursive: true, force: true });
  } catch {
    /* nothing there yet */
  }
  try {
    symlinkSync(src, link);
  } catch {
    /* best effort — the deploy script reports a missing interpreter itself */
  }
}

/** Reset a per-target deploy shadow to `sha`, sync lockfile deps, and copy `.env`. */
async function prepareShadow(
  repoPath: string,
  sha: string,
  processId: string,
  role: Extract<ShadowRole, "stage-deploy" | "prod-deploy">,
  onProgress?: (msg: string) => void,
): Promise<{ shadowPath?: string; error?: string; claimed: boolean }> {
  const shadow = await ensureShadow(repoPath, sha, { processId, role });
  if (shadow.error) {
    // Claim may still be ours after a failed reset — caller releases when claimed.
    return {
      error: shadow.error,
      claimed: shadow.claim.ok,
      shadowPath: shadow.shadowPath,
    };
  }

  linkVenv(repoPath, shadow.shadowPath);

  // Keep symlinked node_modules / .venv in sync with the target commit's lockfile so an
  // always-on VM never builds with stale or missing packages.
  const synced = await ensureShadowDepsSynced(repoPath, shadow.shadowPath, {
    allowShadowInstall: true,
    onProgress,
  });
  if (synced.action === "error") {
    return { error: synced.message, claimed: true, shadowPath: shadow.shadowPath };
  }

  // Only `.env` — deliberately NOT `.env.local`. Vite loads .env.local after .env and it
  // wins, so copying it would let a developer's localhost values into a real deploy.
  const envSrc = path.join(repoPath, ".env");
  const envDst = path.join(shadow.shadowPath, ".env");
  if (existsSync(envSrc)) {
    try {
      await Bun.write(envDst, await Bun.file(envSrc).arrayBuffer());
    } catch {
      /* deploy script will warn */
    }
  }
  return { shadowPath: shadow.shadowPath, claimed: true };
}

/**
 * Build+upload PRODUCTION from a dedicated prod-deploy shadow at `sha`, instead of
 * pushing the `prod` branch and letting GitHub Actions do it.
 *
 * `sha` is the stage lane tip — the same commit `promote()` would have pushed — so local
 * and remote prod deploys ship identical content and differ only in who runs the build.
 *
 * Soft-claims the prod marker bucket before uploading (same eventually-consistent race as
 * stage). Pass `force: true` to proceed even when another watch holds the claim.
 *
 * Uses the `prod-deploy` worktree (not main-shadow), so a concurrent stage deploy or
 * maintain pass cannot `reset --hard` underneath the vite build / S3 sync.
 *
 * No lint or unresolved-import gate here, unlike the stage path: this exact commit
 * already passed both on its way to stage, and re-running the agent auto-fix at
 * prod-promote time could mutate the tree at the worst possible moment.
 *
 * Advances the LOCAL `prod` ref only, never pushes it — pushing would trigger the CI prod
 * job and deploy the same content a second time. The deploy script writes the S3 markers
 * and the deploy-history row for us.
 */
export async function runLocalProdDeploy(
  repoPath: string,
  prodBranch: string,
  sha: string,
  deployCmd: string,
  opts: {
    onProgress?: (msg: string) => void;
    force?: boolean;
    /** Stable UUID for this `chong watch` process. */
    processId: string;
    /** Remote the release tag is pushed to. Defaults to `origin`. */
    remote?: string;
  },
): Promise<StageDeployResult> {
  const note = opts.onProgress ?? (() => {});
  const force = opts.force === true;
  note(`deploy prod: resetting shadow to ${sha.slice(0, 7)}…`);

  const live = await resolveLiveProdTip(repoPath);
  const tipTreeRes = await git(["rev-parse", `${sha}^{tree}`], repoPath);
  const tipTree = tipTreeRes.ok ? tipTreeRes.out.toLowerCase() : null;
  if (liveTipCoversSha(live, sha, tipTree)) {
    const refErr = await repo.updateLocalBranchIfExists(repoPath, prodBranch, sha);
    if (refErr) {
      note(`deploy prod: already live, but local ${prodBranch} ref update failed`);
    }
    return {
      action: "noop",
      message: `production already at ${sha.slice(0, 7)}`,
      sha,
    };
  }

  const markerBucket = prodDeployedShaBucket(repoPath);
  const phased = await deployPhasesAt(repoPath, sha, deployCmd);

  // Phased: reset the shadow and build before claiming, so the claim covers only the
  // upload and a commit that does not build never takes it. The shadow is held under the
  // worktree claim, released below (or by the shutdown hook) like the one-step path.
  let deployShadowPath: string | null = null;
  let stopWorktreeTouch: (() => void) | null = null;
  let prebuiltShadowPath: string | null = null;
  let heldClaim: DeployClaim | null = null;
  let stopHeartbeat: () => Promise<void> = async () => {};

  // Single shutdown hook covering prebuild, claimOrDefer wait, and upload so SIGINT/SIGTERM
  // during `claimOrDefer` never leaks the prod-deploy worktree claim.
  const unregisterShutdown = registerShutdownHook({
    sync: () => {
      if (deployShadowPath) releaseWorktreeClaim(deployShadowPath, opts.processId);
    },
    async: async () => {
      if (markerBucket && heldClaim) await releaseDeployClaim(markerBucket, heldClaim);
    },
  });

  try {
    if (phased) {
      const shadow = await prepareShadow(repoPath, sha, opts.processId, "prod-deploy", note);
      if (shadow.claimed && shadow.shadowPath) deployShadowPath = shadow.shadowPath;
      if (shadow.error || !shadow.shadowPath) {
        return { action: "blocked", message: `shadow: ${shadow.error}`, sha };
      }
      stopWorktreeTouch = startDeployWorktreeTouch(shadow.shadowPath, opts.processId);
      const built = await runBuildPhase(shadow.shadowPath, deployCmd, "prod", sha, note);
      if (built) return built;
      prebuiltShadowPath = shadow.shadowPath;
    }

    const gate = await claimOrDefer(markerBucket, sha, opts.processId, "prod", {
      force,
      onProgress: note,
    });
    if (!gate.proceed) return gate.result;
    heldClaim = gate.claim;

    let claimLost = false;
    stopHeartbeat = startClaimHeartbeat(
      markerBucket,
      heldClaim,
      () => {
        claimLost = true;
        // shouldAbort below is `claimLost && !force`, so with force set losing the claim
        // does not abort anything — say so, rather than telling the operator an upload is
        // aborting while it keeps running.
        note(
          force
            ? "deploy prod: lost soft claim mid-upload — continuing (forced)"
            : "deploy prod: lost soft claim mid-upload — aborting",
        );
      },
      { onProgress: note },
    );

    const lost = await confirmClaimBeforeUpload(markerBucket, heldClaim, sha, "prod", force);
    if (lost) return lost;

    // Phased: the shadow was reset and built before the claim; resetting it again would
    // only cost time (the upload checks the build matches this tree anyway).
    let shadowPath = prebuiltShadowPath;
    if (!shadowPath) {
      const shadow = await prepareShadow(repoPath, sha, opts.processId, "prod-deploy", note);
      if (shadow.claimed && shadow.shadowPath) deployShadowPath = shadow.shadowPath;
      if (shadow.error || !shadow.shadowPath) {
        return { action: "blocked", message: `shadow: ${shadow.error}`, sha };
      }
      shadowPath = shadow.shadowPath;
      stopWorktreeTouch = startDeployWorktreeTouch(shadowPath, opts.processId);
    }

    const stale = await verifyBeforeUpload(
      { target: "prod", sha, claim: heldClaim, liveAtStart: live.commit, force },
      {
        readClaim: () => (markerBucket ? readDeployClaim(markerBucket) : Promise.resolve(null)),
        fetchRemoteTip: null,
        readLiveCommit: async () =>
          (await resolveLiveProdTip(repoPath, { includeTree: false })).commit,
      },
    );
    if (stale && !force) return stale;

    note(
      phased
        ? `deploy prod: uploading the ${sha.slice(0, 7)} build…`
        : `deploy prod: running ${deployCmd}…`,
    );
    const run = await runDeployCommand(shadowPath, deployCmd, deployHistoryPath(repoPath), {
      shouldAbort: () => claimLost && !force,
      logMeta: { target: "prod", sha },
      ...(phased ? { env: { DEPLOY_PHASE: "upload" } } : {}),
    });
    if (run.aborted) {
      return {
        action: "deferred",
        message: "prod deploy aborted — claim stolen mid-upload",
        sha,
      };
    }
    if (!run.ok) {
      const tail = run.output.slice(-1500);
      const where = run.logPath ? ` (full log: ${run.logPath})` : "";
      return {
        action: "error",
        message: `prod deploy failed${where}: ${tail.split("\n").slice(-3).join(" | ") || "non-zero exit"}`,
        sha,
      };
    }

    // Re-check claim ownership after upload before writing live markers: if this machine
    // slept and woke right as upload finished, another watch may have shipped a newer SHA.
    if (!force && markerBucket && heldClaim) {
      const stillOurs = !claimLost && (await readDeployClaim(markerBucket))?.id === heldClaim.id;
      if (!stillOurs) {
        return {
          action: "deferred",
          message: "prod deploy finished after claim was lost — skipping marker overwrite",
          sha,
        };
      }
    }

    // Same order as stage: live markers under the claim, then release it, then the
    // bookkeeping (tags, history, Discord) and the post-deploy jobs without holding it.
    if (markerBucket) {
      const tipTree2 = tipTree ?? (await repo.treeOf(repoPath, sha));
      const shaErr = await writeS3DeployedSha(markerBucket, sha);
      if (shaErr) await alertMarkerMismatch("prod", shaErr, note);
      if (tipTree2) {
        const treeErr = await writeS3DeployedTree(markerBucket, tipTree2);
        if (treeErr) await alertMarkerMismatch("prod", treeErr, note);
      }
    }

    await stopHeartbeat();
    if (markerBucket && heldClaim) {
      const relErr = await releaseDeployClaim(markerBucket, heldClaim);
      if (relErr) note(`deploy prod: claim release failed (${relErr.slice(0, 80)})`);
      heldClaim = null;
    }
    if (phased?.post) await runPostPhase(shadowPath, deployCmd, "prod", sha, note);

    const isAkk = detectVcs(repoPath)?.kind === "akk";
    const refErr = isAkk ? null : await repo.updateLocalBranchIfExists(repoPath, prodBranch, sha);
    if (refErr) {
      note(
        `deploy prod: live, but local ${prodBranch} ref update failed (${refErr.slice(0, 120)})`,
      );
    }

    const releaseTag = prodReleaseTagName(new Date());
    const who = (isAkk ? null : await repo.userName(repoPath)) ?? process.env.USER ?? "unknown";
    const tagErr = isAkk
      ? await akkTag(repoPath, releaseTag, sha, false)
      : await repo.tagAndPush(
          repoPath,
          opts.remote ?? "origin",
          releaseTag,
          sha,
          `prod deploy ${sha.slice(0, 7)} by ${who}`,
        );
    if (tagErr) note(`deploy prod: live, but release tag failed (${tagErr.slice(0, 120)})`);

    const curErr = isAkk
      ? await akkTag(repoPath, "current-prod", sha, true)
      : await repo.moveTagForce(
          repoPath,
          opts.remote ?? "origin",
          "current-prod",
          sha,
          `deployed to production ${new Date().toISOString()}`,
        );
    if (curErr) note(`deploy prod: live, but current-prod tag failed (${curErr.slice(0, 120)})`);

    const tree = await repo.treeOf(repoPath, sha);
    appendDeployHistory(repoPath, {
      target: "prod-local",
      tree: tree ?? "unknown",
      commit: sha,
      who: (await repo.userName(repoPath)) ?? process.env.USER ?? "unknown",
    });

    const tagNote = tagErr ? "(release tag failed)" : `· tag \`${releaseTag}\` pushed`;
    const discordOk = await notifyDiscordStage(
      `✅ FE prod (chong local) deployed! ${sha.slice(0, 7)} — marker updated, not pushed ${tagNote}`,
    );
    if (!discordOk) note("deploy prod: Discord notify failed");

    return {
      action: "deployed",
      message: `deployed ${sha.slice(0, 7)} → production (marker updated, not pushed; ${
        tagErr ? "release tag failed" : `tag ${releaseTag} pushed`
      })`,
      sha,
    };
  } finally {
    unregisterShutdown();
    stopWorktreeTouch?.();
    if (deployShadowPath) {
      releaseWorktreeClaim(deployShadowPath, opts.processId);
    }
    await stopHeartbeat();
    if (markerBucket && heldClaim) {
      const relErr = await releaseDeployClaim(markerBucket, heldClaim);
      if (relErr) note(`deploy prod: claim release failed (${relErr.slice(0, 80)})`);
    }
  }
}

/**
 * Lint (CI parity) then build+upload to the CI bucket from origin/main tip.
 * Does not push the `stage` git branch.
 *
 * Soft-claims the stage marker bucket before uploading so parallel `chong watch`
 * processes defer instead of racing the same bucket. Builds in the `stage-deploy`
 * worktree so a concurrent local prod deploy (or main-shadow maintain) cannot
 * clobber the tree mid-upload.
 */
export async function runLocalStageDeploy(
  repoPath: string,
  remote: string,
  mainBranch: string,
  stageBranch: string,
  deployCmd: string,
  opts: {
    agent?: boolean;
    autoFix?: boolean;
    importScan?: boolean;
    force?: boolean;
    forceGate?: boolean;
    onProgress?: (msg: string) => void;
    processId: string;
  },
): Promise<StageDeployResult> {
  const isAkk = detectVcs(repoPath)?.kind === "akk";
  const force = opts.force === true;
  const forceGate = opts.forceGate === true;
  let tip = "";
  if (isAkk) {
    const akk = await akkTrunkTip(repoPath);
    if (!akk.sha) {
      return {
        action: "error",
        message: akk.error ?? `could not resolve ${remote}/${mainBranch}`,
      };
    }
    tip = akk.sha;
  } else {
    tip = await repo.tip(repoPath, remote, mainBranch);
  }
  if (!tip) return { action: "error", message: `could not resolve ${remote}/${mainBranch}` };

  const live = await resolveLiveStageTip(repoPath, stageBranch);
  const tipTreeRes = isAkk
    ? { ok: false, out: "", err: "" }
    : await git(["rev-parse", `${tip}^{tree}`], repoPath);
  const tipTree = tipTreeRes.ok ? tipTreeRes.out.toLowerCase() : null;
  if (!force && liveTipCoversSha(live, tip, tipTree)) {
    if (!isAkk && live.commit !== tip.toLowerCase()) {
      await markLocalStageDeployed(repoPath, tip, stageBranch);
    }
    return { action: "noop", message: `stage already at ${tip.slice(0, 7)}`, sha: tip };
  }

  const already = live.commit;
  const note = opts.onProgress ?? (() => {});

  const markerBucket = stageDeployedShaBucket(repoPath);

  // Assigned from inside gatesP, so held in an object: TS narrows closure-assigned `let`s to null.
  const deploy: { shadowPath: string | null; stopTouch: (() => void) | null } = {
    shadowPath: null,
    stopTouch: null,
  };
  let stopHeartbeat: () => Promise<void> = async () => {};
  let heldClaim: DeployClaim | null = null;
  let claimLost = false;
  const unregisterShutdown = registerShutdownHook({
    sync: () => {
      if (deploy.shadowPath) releaseWorktreeClaim(deploy.shadowPath, opts.processId);
    },
    async: async () => {
      if (markerBucket && heldClaim) await releaseDeployClaim(markerBucket, heldClaim);
    },
  });

  // The deploy claim blocks every other watch, and a holder that crashes or goes offline
  // blocks them until the claim goes stale, so it is taken as late as possible: only after
  // the shadow reset, the gates and (with a phased deploy script) the build all passed. A
  // tree that does not build or lint never takes it. A one-step deploy command builds under
  // the claim, as it must, but still claims only after the gates.
  const phased = isAkk ? null : await deployPhasesAt(repoPath, tip, deployCmd);

  const gatesP = (async (): Promise<StageDeployResult | null> => {
    note(`deploy stage: resetting shadow to ${tip.slice(0, 7)}…`);

    const shadow = await prepareShadow(repoPath, tip, opts.processId, "stage-deploy", note);
    if (shadow.claimed && shadow.shadowPath) deploy.shadowPath = shadow.shadowPath;
    if (shadow.error || !shadow.shadowPath) {
      return { action: "blocked", message: `shadow: ${shadow.error}`, sha: tip };
    }
    const shadowPath = shadow.shadowPath;
    deploy.stopTouch = startDeployWorktreeTouch(shadowPath, opts.processId);

    // The import scan is ~0.5s and runs first, so it never reads files a build is regenerating.
    if (opts.importScan !== false && !forceGate) {
      note("deploy stage: unresolved-import scan…");
      const importGate = await unresolvedImportGate(shadowPath, tip);
      if (importGate) return importGate;
    }

    let treeTouched = false;
    let abortBuild = false;
    const buildP = phased
      ? runBuildPhase(shadowPath, deployCmd, "stage", tip, note, () => abortBuild)
      : null;

    let lintResult: StageDeployResult | null = null;
    if (!forceGate && !isAkk) {
      note("deploy stage: lint gate…");
      const lintP = lintGate(
        repoPath,
        shadowPath,
        remote,
        mainBranch,
        stageBranch,
        already,
        tip,
        opts.agent !== false,
        async () => {
          treeTouched = true;
          abortBuild = true;
          // Stop any in-flight build BEFORE lint fixes mutate/clean shadowPath.
          if (buildP) await buildP.catch(() => {});
        },
        opts.autoFix !== false,
      );
      lintResult = await lintP;
      if (lintResult) {
        abortBuild = true;
        if (buildP) await buildP.catch(() => {});
        return lintResult;
      }
    }

    if (buildP) {
      const buildRes = await buildP;
      if (!treeTouched && buildRes) return buildRes;
      if (treeTouched) {
        const rebuilt = await runBuildPhase(shadowPath, deployCmd, "stage", tip, note);
        if (rebuilt) return rebuilt;
      }
    }
    return null;
  })();

  try {
    const gatesFailed = await gatesP;
    if (gatesFailed) return gatesFailed;
    const [claimRes] = await Promise.allSettled([
      claimOrDefer(markerBucket, tip, opts.processId, "stage", { force, onProgress: note }),
    ]);

    if (claimRes.status === "fulfilled" && claimRes.value.proceed) {
      heldClaim = claimRes.value.claim;
      stopHeartbeat = startClaimHeartbeat(
        markerBucket,
        heldClaim,
        () => {
          claimLost = true;
          note(
            force
              ? "deploy stage: lost soft claim mid-upload — continuing (forced)"
              : "deploy stage: lost soft claim mid-upload — aborting",
          );
        },
        { onProgress: note },
      );
    }
    if (claimRes.status === "rejected") throw claimRes.reason;
    if (!claimRes.value.proceed) return claimRes.value.result;

    const shadow = { shadowPath: deploy.shadowPath as string };

    note(`deploy stage: confirming claim, ${remote}/${mainBranch} and live stage before upload…`);
    const stale = await verifyBeforeUpload(
      {
        target: "stage",
        sha: tip,
        claim: heldClaim,
        liveAtStart: already,
        remoteRef: `${remote}/${mainBranch}`,
        force,
      },
      {
        readClaim: () => (markerBucket ? readDeployClaim(markerBucket) : Promise.resolve(null)),
        fetchRemoteTip: async () => {
          if (isAkk) {
            const akk = await akkTrunkTip(repoPath);
            if (akk.error) return { error: akk.error };
            return { sha: akk.sha };
          }
          const err = await repo.fetch(repoPath, remote, [mainBranch]);
          if (err) return { error: err };
          return { sha: await repo.tip(repoPath, remote, mainBranch) };
        },
        readLiveCommit: async () =>
          (await resolveLiveStageTip(repoPath, stageBranch, { includeTree: false })).commit,
      },
    );
    if (stale && !force) return stale;

    note(
      phased
        ? `deploy stage: uploading the ${tip.slice(0, 7)} build…`
        : `deploy stage: running ${deployCmd}…`,
    );
    const run = await runDeployCommand(shadow.shadowPath, deployCmd, deployHistoryPath(repoPath), {
      shouldAbort: () => claimLost && !force,
      logMeta: { target: "stage", sha: tip },
      ...(phased ? { env: { DEPLOY_PHASE: "upload" } } : {}),
    });
    if (run.aborted) {
      return {
        action: "deferred",
        message: "stage deploy aborted — claim stolen mid-upload",
        sha: tip,
      };
    }
    if (!run.ok) {
      const tail = run.output.slice(-1500);
      const where = run.logPath ? ` (full log: ${run.logPath})` : "";
      return {
        action: "error",
        message: `deploy failed${where}: ${tail.split("\n").slice(-3).join(" | ") || "non-zero exit"}`,
        sha: tip,
      };
    }

    // Re-check claim ownership after upload before writing live markers: if this machine
    // slept and woke right as upload finished, another watch may have shipped a newer SHA.
    if (!force && markerBucket && heldClaim) {
      const stillOurs = !claimLost && (await readDeployClaim(markerBucket))?.id === heldClaim.id;
      if (!stillOurs) {
        return {
          action: "deferred",
          message: "stage deploy finished after claim was lost — skipping marker overwrite",
          sha: tip,
        };
      }
    }

    // The live markers are part of the deploy, so they are written while we still hold the
    // claim (after release, a newer deploy could already have written its own). Everything
    // after that only records or tidies up, so the claim goes now: another watch is never
    // held up by our tag pushes, bucket report, asset GC or Discord message.
    if (markerBucket) {
      const s3Err = await writeS3DeployedSha(markerBucket, tip);
      if (s3Err) {
        note(`deploy stage: live, but S3 marker failed (${s3Err.slice(0, 120)})`);
        await alertMarkerMismatch("stage", s3Err, note);
      }
      if (!isAkk) {
        const treeRes = await git(["rev-parse", `${tip}^{tree}`], repoPath);
        if (treeRes.ok && treeRes.out) {
          const treeErr = await writeS3DeployedTree(markerBucket, treeRes.out);
          if (treeErr) {
            note(`deploy stage: live, but S3 tree marker failed (${treeErr.slice(0, 120)})`);
            await alertMarkerMismatch("stage", treeErr, note);
          }
        } else {
          note(`deploy stage: live, but could not resolve tree for ${tip.slice(0, 7)}`);
        }
      }
    }

    await stopHeartbeat();
    if (markerBucket && heldClaim) {
      const relErr = await releaseDeployClaim(markerBucket, heldClaim);
      if (relErr) note(`deploy stage: claim release failed (${relErr.slice(0, 80)})`);
      heldClaim = null;
    }
    if (phased?.post) await runPostPhase(shadow.shadowPath, deployCmd, "stage", tip, note);

    let refErr: string | null = null;
    if (isAkk) {
      writeLocalDeployedSha(repoPath, tip);
    } else {
      refErr = await markLocalStageDeployed(repoPath, tip, stageBranch);
    }
    if (refErr) {
      note(
        `deploy stage: live, but local ${stageBranch} ref update failed (${refErr.slice(0, 120)})`,
      );
    }

    const curErr = isAkk
      ? await akkTag(repoPath, "current-stage", tip, true)
      : await repo.moveTagForce(
          repoPath,
          remote,
          "current-stage",
          tip,
          `deployed to stage ${new Date().toISOString()}`,
        );
    if (curErr) note(`deploy stage: live, but current-stage tag failed (${curErr.slice(0, 120)})`);

    const discordOk = await notifyDiscordStage(
      await formatStageDeployDiscordMessage(repoPath, tip, already),
    );
    if (!discordOk) note("deploy stage: Discord notify failed");

    return {
      action: "deployed",
      message: `deployed ${tip.slice(0, 7)} → app-ci (marker updated, not pushed)`,
      sha: tip,
    };
  } finally {
    unregisterShutdown();
    deploy.stopTouch?.();
    if (deploy.shadowPath) {
      releaseWorktreeClaim(deploy.shadowPath, opts.processId);
    }
    await stopHeartbeat();
    if (markerBucket && heldClaim) {
      const relErr = await releaseDeployClaim(markerBucket, heldClaim);
      if (relErr) note(`deploy stage: claim release failed (${relErr.slice(0, 80)})`);
    }
  }
}
