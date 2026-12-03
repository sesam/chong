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

const HELP = `chong — ship change-lists to the company git backend

  chong commit -m "<msg>" [<path>...] [--rm <a,b>] [--patch <file>] [--no-verify]
                                        atomic commit that bypasses the shared git
                                        index — safe alongside parallel agents in the
                                        same worktree
  chong verify [<path>] [--phase commit|deploy] [--fix] [--all] [--json]
                                        run the repo's checks (ruff for Python repos,
                                        or "checks" in .chong/config.json); exits non-zero
                                        on failure. Default: changed files only
  chong deploy <target> [--sha <sha>] [--yes] [--force-gate] | --list
                                        gated local deploy of one "targets" entry from
                                        .chong/config.json (checks + CI must pass; never
                                        automatic unless the target sets auto: true)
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
                                         (--headless, --log-file <path>, --deploy-aws-profile <p>,
                                          --no-agent, --no-auto-maintain, --no-auto-inject,
                                          --no-auto-rebase,
                                          --no-auto-deploy-stage, --deploy-cooldown <s>,
                                          --no-import-scan)
  chong shadow-work [<path>] [--remote <r>] [--format-cmd <cmd>]
                                        manually run i18n + format checks on the
                                        latest origin/main commit via main-shadow
  chong check i18n [<path>] [--json]    list hardcoded user-facing strings not
                                        wrapped in t() (detection feedback view)
  chong --version                       build commit + timestamp (repos can require a minimum
                                        via "minChongBuild" in .chong/config.json)
  chong auth login                      save server URL + PAT to ~/.chong/auth.json
`;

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

  switch (cmd) {
    case "auth": {
      const sub = rest[0];
      if (sub === "login") return await authLogin(rest.slice(1));
      console.error(c.red(`unknown auth subcommand: ${sub ?? "(none)"}`));
      process.exit(1);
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
