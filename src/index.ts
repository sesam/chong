#!/usr/bin/env bun
import { cmdAbandon } from "./commands/abandon";
import { authLogin } from "./commands/auth";
import { cmdCheck } from "./commands/check";
import { cmdCommit } from "./commands/commit";
import { cmdDeploy } from "./commands/deploy";
import { cmdHistory } from "./commands/history";
import { cmdNew } from "./commands/new";
import { cmdShadowWork } from "./commands/shadow-work";
import { cmdShow } from "./commands/show";
import { cmdStatus } from "./commands/status";
import { cmdUpload } from "./commands/upload";
import { cmdVerify } from "./commands/verify";
import { cmdWatch } from "./commands/watch";
import { c } from "./util";
import { versionLine } from "./version";
import { runAllShutdownHooks } from "./watch/runtime";

const HELP = `chong — ship change-lists to the company git backend

  chong commit -m "<msg>" [<path>...] [--rm <a,b>] [--patch <file>] [--no-verify] [--allow-branch]
                                        atomic commit that bypasses the shared git
                                        index — safe alongside parallel agents in the
                                        same worktree
  chong verify [<path>] [--phase commit|deploy] [--fix] [--all] [--json]
                                        run the repo's checks (ruff for Python repos,
                                        or "checks" in .chong/config.json); exits non-zero
                                        on failure. Default: changed files only
  chong deploy <target|stage|prod> [--sha <sha>] [--yes] [--force] [--force-gate] [--allow-old-chong] | --list
                                        gated local deploy of one "targets" entry or a
                                        stage/prod lane from .chong/config.json
  chong new "<title>" [--repo <name>]   create a CL + worktree off latest main
  chong upload                          format, push, squash-merge to main
  chong status                          your open chongs (local + remote)
  chong abandon [<id>]                  drop a chong (worktree + branch + server)
  chong history [--repo <name>] [--author <u>]
                                        recent commits on main
  chong show <sha> [--repo <name>]      commit + diff + AI coaching
  chong show --latest [--repo <name>]   most recent commit on main
  chong watch [<path>] [--branches main,stage,prod] [--interval <s>] [--remote <r>]
              [--format-cmd <cmd>]      live TUI of commits queueing through the
                                        promotion pipeline; stage/prod lanes do not need
                                        remote git branches (trunk-based: --branches main).
                                        Default: agent Auto conflicts/i18n, auto-maintain
                                        on start / every 20 commits / 2h, auto-inject local
                                        main commits onto origin (30s grace window before
                                        push, to allow a commit --amend), auto fast-forward /
                                        rebase of local main onto origin when clean, and (FRONTEND)
                                        local stage deploy after 60s quiet on origin/main
                                         (--headless, --deploy-only, --no-auto-fix,
                                          --auto-format, --log-file <path>, --deploy-aws-profile <p>,
                                          --no-agent, --no-auto-maintain, --no-auto-inject,
                                          --no-auto-rebase,
                                          --no-auto-deploy-stage, --deploy-cooldown <s>,
                                          --no-import-scan)
  chong shadow-work [<path>] [--remote <r>] [--format-cmd <cmd>]
                                        manually run i18n + format checks on the
                                        latest origin/main commit via main-shadow
  chong check i18n [<path>] [--all] [--json]
                                        list hardcoded user-facing strings not
                                        wrapped in t() (detection feedback view)
  chong --version                       build commit + timestamp (repos can require a minimum
                                        via "minChongBuild" in .chong/config.json)
  chong auth login                      save server URL + PAT to ~/.chong/auth.json
`;

function hasHelpFlag(args: string[]): boolean {
  for (const a of args) {
    if (a === "--") return false;
    if (a === "-h" || a === "--help") return true;
  }
  return false;
}

function installCliShutdownHandlers(): void {
  let stopping = false;
  const onSignal = (sig: "SIGINT" | "SIGTERM" | "SIGHUP", code: number) => {
    if (stopping) return;
    stopping = true;
    console.error(
      c.yellow(`\n⚠ ${sig} — stopping active deploy/child processes and releasing claims…`),
    );
    void runAllShutdownHooks(5_000).finally(() => process.exit(code));
  };
  process.on("SIGINT", () => onSignal("SIGINT", 130));
  process.on("SIGTERM", () => onSignal("SIGTERM", 143));
  process.on("SIGHUP", () => onSignal("SIGHUP", 129));
}

async function main(): Promise<void> {
  const [, , cmd, ...rest] = process.argv;

  if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
    process.stdout.write(HELP);
    return;
  }

  if (cmd === "--version" || cmd === "-v" || cmd === "version") {
    process.stdout.write(`${versionLine()}\n`);
    return;
  }

  // Centralized --help / -h guard before dispatch so `chong watch --help` or
  // `chong shadow-work --help` can never launch a daemon or mutate a repo.
  // Commands with dedicated subcommand usage (`commit`, `deploy`, `check`) handle it themselves.
  if (hasHelpFlag(rest) && cmd !== "commit" && cmd !== "deploy" && cmd !== "check") {
    process.stdout.write(HELP);
    return;
  }

  // `watch` installs its own terminal-restoring shutdown handlers; every other command
  // (especially `chong deploy` and `chong shadow-work`) needs graceful cleanup so Ctrl-C
  // kills detached deploy child groups and releases S3 + worktree claims.
  if (cmd !== "watch") installCliShutdownHandlers();

  switch (cmd) {
    case "auth": {
      const sub = rest[0];
      if (sub === "login") return await authLogin(rest.slice(1));
      console.error(c.red(`unknown auth subcommand: ${sub ?? "(none)"}`));
      process.exit(1);
      return;
    }
    case "commit":
      return await cmdCommit(rest);
    case "new":
      return await cmdNew(rest);
    case "upload":
      return await cmdUpload(rest);
    case "status":
      return await cmdStatus(rest);
    case "abandon":
      return await cmdAbandon(rest);
    case "history":
      return await cmdHistory(rest);
    case "show":
      return await cmdShow(rest);
    case "watch":
      return await cmdWatch(rest);
    case "shadow-work":
      return await cmdShadowWork(rest);
    case "deploy":
      return await cmdDeploy(rest);
    case "verify":
      return await cmdVerify(rest);
    case "check":
      return await cmdCheck(rest);
    default:
      console.error(c.red(`unknown command: ${cmd}`));
      process.stdout.write(HELP);
      process.exit(1);
  }
}

/**
 * Generic crash net for commands other than `watch`. `main()`'s own `.catch` below only
 * sees rejections in its own awaited chain — it misses a truly unhandled rejection from a
 * fire-and-forget promise, and Bun kills the process on either kind with no handler at
 * all otherwise. `watch` needs more than this (restore the terminal, release the shared
 * worktree claim), so `runWatch` in `src/watch/app.ts` replaces these two listeners with
 * its own before it does any async work — see the comment there.
 */
process.on("unhandledRejection", (reason) => {
  const msg = reason instanceof Error ? (reason.stack ?? reason.message) : String(reason);
  console.error(c.red(`✗ unhandled rejection: ${msg}`));
  process.exit(1);
});
process.on("uncaughtException", (err) => {
  console.error(c.red(`✗ uncaught exception: ${err.stack ?? err.message}`));
  process.exit(1);
});

main().catch((e: unknown) => {
  const msg = e instanceof Error ? e.message : String(e);
  console.error(c.red(`✗ ${msg}`));
  process.exit(1);
});
