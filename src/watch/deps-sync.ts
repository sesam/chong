/**
 * Lockfile-driven dependency sync for shadow worktrees (`node_modules` / `.venv`).
 *
 * Shadow worktrees symlink `node_modules` (and `.venv`) from the source checkout so builds
 * stay fast (`DEPLOY_SKIP_INSTALL=1`). On a developer's laptop, the dev runs `pnpm install`
 * periodically; on an always-on VM, nobody runs it manually while incoming commits and
 * auto-maintain keep advancing `pnpm-lock.yaml` / `uv.lock`.
 *
 * Before a build/deploy, this checks the SHA-256 of the lockfile against the last synced
 * hash recorded in `<repo>/.chong/deps-sync.json`:
 *   - Unchanged + deps dir exists ⇒ O(1) no-op (<1ms).
 *   - Shadow lockfile matches source lockfile, but hash changed or deps dir missing ⇒
 *     serialized `pnpm install --frozen-lockfile` (or `uv sync --frozen`) in `repoPath`,
 *     updating all symlinked shadows at once.
 *   - Shadow lockfile differs from source lockfile (e.g. source is on an older branch) and
 *     `allowShadowInstall` is true ⇒ replaces only the shadow's symlink with a shadow-local
 *     frozen install so the deploy ships the exact dependency graph of the target commit.
 *
 * npm (`package-lock.json`, parcele-be) differs in one way: `npm ci` wipes node_modules, so a
 * missing hash record must not trigger it. npm's own record of the installed tree
 * (`node_modules/.package-lock.json`) is compared with the lockfile instead; only real drift
 * installs. On an always-on VM that is what keeps a deploy from refusing (or shipping) a tree
 * that lacks the packages a new commit added.
 */
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { readStreamCapped } from "./runtime";

const SYNC_TIMEOUT_MS = 10 * 60 * 1000;

export type DepsSyncState = {
  pnpmLockHash?: string;
  uvLockHash?: string;
  npmLockHash?: string;
  updatedAt?: string;
};

export type DepsSyncResult = {
  action: "noop" | "synced-repo" | "synced-shadow" | "skipped" | "error";
  tool?: "pnpm" | "uv" | "npm";
  message: string;
};

type LockPackages = Record<string, { version?: string; optional?: boolean; link?: boolean }>;

function readLockPackages(file: string): LockPackages | null {
  try {
    const j = JSON.parse(readFileSync(file, "utf8")) as { packages?: LockPackages };
    return j.packages ?? null;
  } catch {
    return null;
  }
}

/**
 * True when `<dir>/node_modules` holds every non-optional package of `<dir>/package-lock.json`
 * at its locked version, per npm's hidden lockfile. Optional entries are skipped: they are the
 * other platforms' native binaries, which npm never installs on this one.
 */
export function npmTreeMatchesLock(dir: string): boolean {
  const lock = readLockPackages(path.join(dir, "package-lock.json"));
  const installed = readLockPackages(path.join(dir, "node_modules", ".package-lock.json"));
  if (!lock || !installed) return false;
  for (const [key, pkg] of Object.entries(lock)) {
    // Skip root (""), npm workspace source entries (e.g. "packages/api" — not under node_modules/),
    // optional platform binaries, and symlinks.
    if (!key || !key.startsWith("node_modules/") || pkg.optional || pkg.link) continue;
    const have = installed[key];
    if (!have || (pkg.version && have.version !== pkg.version)) return false;
  }
  return true;
}

export function hashFileSync(filePath: string): string | null {
  try {
    if (!existsSync(filePath)) return null;
    const buf = readFileSync(filePath);
    return createHash("sha256").update(buf).digest("hex");
  } catch {
    return null;
  }
}

function syncStatePath(repoPath: string): string {
  return path.join(repoPath, ".chong", "deps-sync.json");
}

export function readDepsSyncState(repoPath: string): DepsSyncState {
  try {
    const p = syncStatePath(repoPath);
    if (!existsSync(p)) return {};
    const parsed = JSON.parse(readFileSync(p, "utf8")) as DepsSyncState;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export function writeDepsSyncState(repoPath: string, state: DepsSyncState): void {
  const p = syncStatePath(repoPath);
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(
    p,
    `${JSON.stringify({ ...state, updatedAt: new Date().toISOString() }, null, 2)}\n`,
    "utf8",
  );
}

type Installer = (cmd: string[], cwd: string) => Promise<{ ok: boolean; err: string }>;

async function defaultInstaller(cmd: string[], cwd: string): Promise<{ ok: boolean; err: string }> {
  try {
    const proc = Bun.spawn(cmd, {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
      timeout: SYNC_TIMEOUT_MS,
      env: { ...process.env, CI: "true", GIT_TERMINAL_PROMPT: "0" },
    });
    const [out, err, code] = await Promise.all([
      readStreamCapped(proc.stdout, 32 * 1024),
      readStreamCapped(proc.stderr, 32 * 1024),
      proc.exited,
    ]);
    if (proc.signalCode !== null && proc.killed) {
      return {
        ok: false,
        err: `${cmd[0]} timed out after ${Math.round(SYNC_TIMEOUT_MS / 60000)}m`,
      };
    }
    if (code !== 0) {
      const msg = (err || out).trim().split("\n").slice(-4).join(" | ");
      return { ok: false, err: msg || `${cmd.join(" ")} exited ${code}` };
    }
    return { ok: true, err: "" };
  } catch (e) {
    return { ok: false, err: e instanceof Error ? e.message : String(e) };
  }
}

/** Serialize installs per repoPath so parallel stage + prod deploys never race pnpm/uv. */
const repoSyncLocks = new Map<string, Promise<unknown>>();

function withRepoLock<T>(repoPath: string, fn: () => Promise<T>): Promise<T> {
  const prev = repoSyncLocks.get(repoPath) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const cleanup = next.finally(() => {
    if (repoSyncLocks.get(repoPath) === cleanup) repoSyncLocks.delete(repoPath);
  });
  repoSyncLocks.set(repoPath, cleanup);
  return next;
}

/** Unlink `dirPath` ONLY if it is a symlink (never removes a real directory in repoPath). */
function unlinkIfSymlink(dirPath: string): void {
  try {
    if (lstatSync(dirPath).isSymbolicLink()) unlinkSync(dirPath);
  } catch {
    /* nothing there */
  }
}

function ensureShadowDepSymlink(repoPath: string, shadowPath: string, name: string): void {
  const src = path.join(repoPath, name);
  const dst = path.join(shadowPath, name);
  if (!existsSync(src)) return;
  try {
    lstatSync(dst);
    return; // already linked or shadow-local dir exists
  } catch {
    /* missing — create symlink */
  }
  try {
    symlinkSync(src, dst);
  } catch {
    /* best effort */
  }
}

export async function ensureShadowDepsSynced(
  repoPath: string,
  shadowPath: string,
  opts: {
    /** If shadow lockfile != source lockfile, install into shadowPath (for deploys). */
    allowShadowInstall?: boolean;
    onProgress?: (msg: string) => void;
    installer?: Installer;
    /** Override binary availability check for tests. */
    hasBin?: (bin: string) => boolean;
  } = {},
): Promise<DepsSyncResult> {
  const run = opts.installer ?? defaultInstaller;
  const hasBin = opts.hasBin ?? ((b: string) => Boolean(Bun.which(b)));

  const results: DepsSyncResult[] = [];

  // ── Node / pnpm
  const shadowPnpmHash = hashFileSync(path.join(shadowPath, "pnpm-lock.yaml"));
  if (shadowPnpmHash) {
    if (!hasBin("pnpm")) {
      results.push({ action: "skipped", tool: "pnpm", message: "pnpm not on PATH" });
    } else {
      const res = await withRepoLock(repoPath, async (): Promise<DepsSyncResult> => {
        const repoPnpmHash = hashFileSync(path.join(repoPath, "pnpm-lock.yaml"));
        const state = readDepsSyncState(repoPath);
        const repoHasNm = existsSync(path.join(repoPath, "node_modules"));

        if (repoPnpmHash === shadowPnpmHash) {
          if (repoHasNm && state.pnpmLockHash === shadowPnpmHash) {
            ensureShadowDepSymlink(repoPath, shadowPath, "node_modules");
            return {
              action: "noop",
              tool: "pnpm",
              message: "node_modules matches pnpm-lock.yaml",
            };
          }
          opts.onProgress?.(
            "deps sync: pnpm-lock.yaml changed — running pnpm install --frozen-lockfile…",
          );
          const r = await run(["pnpm", "install", "--frozen-lockfile"], repoPath);
          if (!r.ok) {
            return { action: "error", tool: "pnpm", message: `pnpm install failed: ${r.err}` };
          }
          writeDepsSyncState(repoPath, { ...state, pnpmLockHash: shadowPnpmHash });
          ensureShadowDepSymlink(repoPath, shadowPath, "node_modules");
          return {
            action: "synced-repo",
            tool: "pnpm",
            message: "synced node_modules with pnpm-lock.yaml",
          };
        }

        if (!opts.allowShadowInstall) {
          return {
            action: "skipped",
            tool: "pnpm",
            message: "shadow pnpm-lock.yaml differs from source checkout — skipped repo install",
          };
        }
        opts.onProgress?.(
          "deps sync: shadow lockfile differs from checkout — installing into deploy shadow…",
        );
        unlinkIfSymlink(path.join(shadowPath, "node_modules"));
        const r = await run(["pnpm", "install", "--frozen-lockfile"], shadowPath);
        if (!r.ok) {
          return {
            action: "error",
            tool: "pnpm",
            message: `shadow pnpm install failed: ${r.err}`,
          };
        }
        return {
          action: "synced-shadow",
          tool: "pnpm",
          message: "installed exact shadow node_modules",
        };
      });
      if (res.action === "error") return res;
      results.push(res);
    }
  }

  // ── Python / uv
  const shadowUvHash = hashFileSync(path.join(shadowPath, "uv.lock"));
  if (shadowUvHash) {
    if (!hasBin("uv")) {
      results.push({ action: "skipped", tool: "uv", message: "uv not on PATH" });
    } else {
      const res = await withRepoLock(repoPath, async (): Promise<DepsSyncResult> => {
        const repoUvHash = hashFileSync(path.join(repoPath, "uv.lock"));
        const state = readDepsSyncState(repoPath);
        const repoHasVenv = existsSync(path.join(repoPath, ".venv"));

        if (repoUvHash === shadowUvHash) {
          if (repoHasVenv && state.uvLockHash === shadowUvHash) {
            ensureShadowDepSymlink(repoPath, shadowPath, ".venv");
            return { action: "noop", tool: "uv", message: ".venv matches uv.lock" };
          }
          opts.onProgress?.("deps sync: uv.lock changed — running uv sync --frozen…");
          const r = await run(["uv", "sync", "--frozen"], repoPath);
          if (!r.ok) {
            return { action: "error", tool: "uv", message: `uv sync failed: ${r.err}` };
          }
          writeDepsSyncState(repoPath, { ...state, uvLockHash: shadowUvHash });
          ensureShadowDepSymlink(repoPath, shadowPath, ".venv");
          return { action: "synced-repo", tool: "uv", message: "synced .venv with uv.lock" };
        }

        if (!opts.allowShadowInstall) {
          return {
            action: "skipped",
            tool: "uv",
            message: "shadow uv.lock differs from source checkout — skipped repo sync",
          };
        }
        opts.onProgress?.("deps sync: shadow uv.lock differs — syncing inside deploy shadow…");
        unlinkIfSymlink(path.join(shadowPath, ".venv"));
        const r = await run(["uv", "sync", "--frozen"], shadowPath);
        if (!r.ok) {
          return { action: "error", tool: "uv", message: `shadow uv sync failed: ${r.err}` };
        }
        return { action: "synced-shadow", tool: "uv", message: "installed exact shadow .venv" };
      });
      if (res.action === "error") return res;
      results.push(res);
    }
  }

  // ── Node / npm (only when pnpm-lock.yaml is absent)
  const shadowNpmHash = shadowPnpmHash
    ? null
    : hashFileSync(path.join(shadowPath, "package-lock.json"));
  if (shadowNpmHash) {
    if (!hasBin("npm")) {
      results.push({ action: "skipped", tool: "npm", message: "npm not on PATH" });
    } else {
      const res = await withRepoLock(repoPath, async (): Promise<DepsSyncResult> => {
        const repoNpmHash = hashFileSync(path.join(repoPath, "package-lock.json"));
        const state = readDepsSyncState(repoPath);

        if (repoNpmHash === shadowNpmHash) {
          if (npmTreeMatchesLock(repoPath)) {
            if (state.npmLockHash !== shadowNpmHash) {
              writeDepsSyncState(repoPath, { ...state, npmLockHash: shadowNpmHash });
            }
            ensureShadowDepSymlink(repoPath, shadowPath, "node_modules");
            return {
              action: "noop",
              tool: "npm",
              message: "node_modules matches package-lock.json",
            };
          }
          opts.onProgress?.(
            "deps sync: node_modules differs from package-lock.json — running npm ci…",
          );
          const r = await run(["npm", "ci", "--no-audit", "--no-fund"], repoPath);
          if (!r.ok) {
            return { action: "error", tool: "npm", message: `npm ci failed: ${r.err}` };
          }
          writeDepsSyncState(repoPath, { ...state, npmLockHash: shadowNpmHash });
          ensureShadowDepSymlink(repoPath, shadowPath, "node_modules");
          return {
            action: "synced-repo",
            tool: "npm",
            message: "synced node_modules with package-lock.json",
          };
        }

        if (!opts.allowShadowInstall) {
          return {
            action: "skipped",
            tool: "npm",
            message: "shadow package-lock.json differs from source checkout — skipped repo install",
          };
        }
        opts.onProgress?.(
          "deps sync: shadow package-lock.json differs from checkout — npm ci inside deploy shadow…",
        );
        unlinkIfSymlink(path.join(shadowPath, "node_modules"));
        if (npmTreeMatchesLock(shadowPath)) {
          return {
            action: "noop",
            tool: "npm",
            message: "shadow node_modules matches package-lock.json",
          };
        }
        const r = await run(["npm", "ci", "--no-audit", "--no-fund"], shadowPath);
        if (!r.ok) {
          return { action: "error", tool: "npm", message: `shadow npm ci failed: ${r.err}` };
        }
        return {
          action: "synced-shadow",
          tool: "npm",
          message: "installed exact shadow node_modules",
        };
      });
      if (res.action === "error") return res;
      results.push(res);
    }
  }

  if (results.length === 0) {
    return { action: "noop", message: "no pnpm-lock.yaml, uv.lock or package-lock.json" };
  }
  if (results.length === 1) return results[0];
  const priority: Record<DepsSyncResult["action"], number> = {
    error: 5,
    "synced-shadow": 4,
    "synced-repo": 3,
    skipped: 2,
    noop: 1,
  };
  const top = [...results].sort((a, b) => priority[b.action] - priority[a.action])[0];
  return {
    action: top.action,
    tool: top.tool,
    message: results.map((r) => r.message).join("; "),
  };
}
