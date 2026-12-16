import { randomUUID } from "node:crypto";
import { c, parseArgs } from "../util";
import {
  defaultGateDeps,
  describeTarget,
  effectiveTargetCmd,
  formatStatus,
  resolveDeployTargets,
  runTargetDeploy,
  targetStatus,
} from "../watch/deploy-targets";
import { staleChongMessage } from "../watch/freshness";
import { repo } from "../watch/repo";
import {
  defaultProdDeployCmd,
  defaultStageDeployCmd,
  loadRepoDeployConfigAt,
  prodDeployedShaBucket,
  resolveLiveProdTip,
  resolveLiveStageTip,
  runLocalProdDeploy,
  runLocalStageDeploy,
  stageDeployedShaBucket,
} from "../watch/stage-deploy";
import { akkTrunkTip, detectVcs, sameSha } from "../watch/vcs";

const USAGE =
  "usage: chong deploy <target> [--sha <sha>] [--yes] [--force] [--force-gate] [--allow-old-chong]\n       chong deploy --list";

async function revParse(cwd: string, rev: string): Promise<string | null> {
  const proc = Bun.spawn(["git", "rev-parse", "--verify", `${rev}^{commit}`], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  const out = (await new Response(proc.stdout).text()).trim();
  return (await proc.exited) === 0 ? out : null;
}

async function confirm(question: string): Promise<boolean> {
  process.stdout.write(question);
  for await (const line of console) return /^y(es)?$/i.test(line.trim());
  return false;
}

type LaneEntry = {
  name: "stage" | "prod";
  label: string;
  cmd: string;
  bucket: string | null;
};

function resolveLanes(repoPath: string): LaneEntry[] {
  const lanes: LaneEntry[] = [];
  const stageCmd = defaultStageDeployCmd(repoPath);
  const prodCmd = defaultProdDeployCmd(repoPath);
  if (stageCmd) {
    lanes.push({
      name: "stage",
      label: "stage (lane)",
      cmd: stageCmd,
      bucket: stageDeployedShaBucket(repoPath),
    });
  }
  if (prodCmd) {
    lanes.push({
      name: "prod",
      label: "prod (lane)",
      cmd: prodCmd,
      bucket: prodDeployedShaBucket(repoPath),
    });
  }
  return lanes;
}

async function cmdLaneDeploy(
  repoPath: string,
  remote: string,
  mainBranch: string,
  isAkk: boolean,
  lanes: LaneEntry[],
  positional: string[],
  flags: Record<string, string | boolean>,
): Promise<void> {
  if (!isAkk) await repo.fetch(repoPath, remote, [mainBranch]);

  const remoteTip = isAkk
    ? (await akkTrunkTip(repoPath)).sha || null
    : await revParse(repoPath, `${remote}/${mainBranch}`);
  const sha =
    typeof flags.sha === "string"
      ? isAkk
        ? flags.sha
        : await revParse(repoPath, flags.sha)
      : remoteTip;
  if (!sha) {
    console.error(c.red("✗ could not resolve the SHA to deploy"));
    process.exit(1);
  }

  if (flags.list === true) {
    for (const lane of lanes) {
      const live =
        lane.name === "stage"
          ? await resolveLiveStageTip(repoPath, "stage", { includeTree: false })
          : await resolveLiveProdTip(repoPath, { includeTree: false });
      const liveSha = live.commit;
      const status = !liveSha
        ? c.yellow("unknown (no marker)")
        : sameSha(liveSha, sha)
          ? c.green(`fresh (${liveSha.slice(0, 7)})`)
          : c.yellow(`stale (live ${liveSha.slice(0, 7)} → ${sha.slice(0, 7)})`);
      console.log(`${lane.label.padEnd(28)} ${status}`);
      console.log(c.dim(`${"".padEnd(28)} $ ${lane.cmd}`));
    }
    return;
  }

  const lane = lanes.find((l) => l.name === positional[0]);
  if (!lane) {
    console.error(c.red(`✗ unknown target: ${positional[0] ?? "(none)"}`));
    console.error(c.dim(`  known: ${lanes.map((l) => l.name).join(", ")}`));
    console.error(c.dim(USAGE));
    process.exit(1);
  }

  if (!isAkk && remoteTip && !(await repo.isAncestor(repoPath, sha, remoteTip))) {
    console.error(
      c.red(`✗ ${sha.slice(0, 7)} is not on ${remote}/${mainBranch} — push first before deploying`),
    );
    process.exit(1);
  }

  const stale = staleChongMessage(
    loadRepoDeployConfigAt(repoPath, isAkk ? null : `${remote}/${mainBranch}`),
  );
  if (stale && flags["allow-old-chong"] !== true) {
    console.error(c.red(`✗ ${stale}`));
    console.error(c.dim("  to deploy with this chong anyway, knowingly: add --allow-old-chong"));
    process.exit(1);
  }
  if (stale)
    console.error(
      c.yellow("⚠ deploying with a chong older than minChongBuild (--allow-old-chong)"),
    );

  if (lane.name === "stage" && typeof flags.sha === "string" && remoteTip && sha !== remoteTip) {
    console.error(
      c.red(`✗ lane stage deploy always ships ${remote}/${mainBranch} (${remoteTip.slice(0, 7)})`),
    );
    process.exit(1);
  }

  // Keep `--force` (override S3 claim / already-live check) strictly separate from
  // `--force-gate` (bypass lint/import gates) so skipping lint never steals another machine's upload.
  const force = flags.force === true;
  const forceGate = flags["force-gate"] === true;
  if (flags.yes !== true) {
    const suffix = [force ? "forced" : "", forceGate ? "no gate" : ""].filter(Boolean).join(", ");
    const ok = await confirm(
      c.yellow(
        `Deploy ${lane.label} @ ${sha.slice(0, 7)} from this machine (\`${lane.cmd}\`)${
          suffix ? ` (${suffix})` : ""
        }? [y/N] `,
      ),
    );
    if (!ok) {
      console.log(c.dim("aborted"));
      return;
    }
  }

  const processId = randomUUID();
  const onProgress = (m: string) => console.log(c.dim(`  ${m}`));
  const res =
    lane.name === "prod"
      ? await runLocalProdDeploy(repoPath, "prod", sha, lane.cmd, {
          force,
          processId,
          remote,
          onProgress,
        })
      : await runLocalStageDeploy(repoPath, remote, mainBranch, "stage", lane.cmd, {
          agent: false,
          importScan: true,
          force,
          forceGate,
          processId,
          onProgress,
        });

  if (res.action === "deployed") console.log(c.green(`✓ ${res.message}`));
  else if (res.action === "noop") console.log(c.dim(res.message));
  else {
    console.error(c.red(`✗ ${res.message}`));
    process.exit(1);
  }
}

/**
 * `chong deploy <target>` — gated local deploy of one declared target (see
 * `watch/deploy-targets.ts`), or of a lane (`stage` / `prod`) on single-lane repos
 * like FRONTEND and lynxcraft-renovation. Always deploys a commit that is on
 * `<remote>/main`; always asks first unless `--yes`.
 */
export async function cmdDeploy(argv: string[]): Promise<void> {
  const { positional, flags } = parseArgs(argv);
  if (flags.help === true || flags.h === true) {
    console.log(USAGE);
    return;
  }
  const vcs = detectVcs(process.cwd());
  const isAkk = vcs?.kind === "akk";
  if (!isAkk && !(await repo.isGitRepo(process.cwd()))) {
    console.error(c.red(`✗ ${process.cwd()} is not a git or akk repository`));
    process.exit(1);
  }
  const repoPath = isAkk && vcs ? vcs.root : await repo.topLevel(process.cwd());
  const remote = typeof flags.remote === "string" ? flags.remote : "origin";
  const mainBranch = typeof flags.branch === "string" ? flags.branch : isAkk ? "trunk" : "main";

  const { targets, errors } = await resolveDeployTargets(repoPath);
  for (const e of errors) console.error(c.red(`✗ .chong/config.json ${e}`));
  if (targets.length === 0) {
    const lanes = resolveLanes(repoPath);
    if (lanes.length > 0) {
      return await cmdLaneDeploy(repoPath, remote, mainBranch, isAkk, lanes, positional, flags);
    }
    console.error(c.red("✗ no deploy targets configured (`targets` in .chong/config.json)"));
    process.exit(1);
  }

  // Best effort: the staleness / on-remote checks are only meaningful against a fresh ref.
  if (!isAkk) await repo.fetch(repoPath, remote, [mainBranch]);

  const sha =
    typeof flags.sha === "string"
      ? isAkk
        ? flags.sha
        : await revParse(repoPath, flags.sha)
      : isAkk
        ? (await akkTrunkTip(repoPath)).sha || null
        : await revParse(repoPath, `${remote}/${mainBranch}`);
  if (!sha) {
    console.error(c.red("✗ could not resolve the SHA to deploy"));
    process.exit(1);
  }

  if (flags.list === true) {
    for (const t of targets) {
      const st = await targetStatus(repoPath, t, sha);
      console.log(
        `${describeTarget(t).padEnd(28)} ${formatStatus(st)}${t.auto ? c.dim("  auto") : ""}`,
      );
      console.log(c.dim(`${"".padEnd(28)} $ ${effectiveTargetCmd(repoPath, t)}`));
    }
    return;
  }

  const target = targets.find((t) => t.name === positional[0]);
  if (!target) {
    console.error(c.red(`✗ unknown target: ${positional[0] ?? "(none)"}`));
    console.error(c.dim(`  known: ${targets.map((t) => t.name).join(", ")}`));
    console.error(c.dim(USAGE));
    process.exit(1);
  }

  const stale = staleChongMessage(
    loadRepoDeployConfigAt(repoPath, isAkk ? null : `${remote}/${mainBranch}`),
  );
  if (stale && flags["allow-old-chong"] !== true) {
    console.error(c.red(`✗ ${stale}`));
    console.error(c.dim("  to deploy with this chong anyway, knowingly: add --allow-old-chong"));
    process.exit(1);
  }
  if (stale)
    console.error(
      c.yellow("⚠ deploying with a chong older than minChongBuild (--allow-old-chong)"),
    );

  if (flags.yes !== true) {
    const ok = await confirm(
      c.yellow(
        `Deploy ${describeTarget(target)} @ ${sha.slice(0, 7)} from this machine (\`${effectiveTargetCmd(repoPath, target)}\`)${
          flags["force-gate"] === true ? " WITHOUT the check/CI gate" : ""
        }? [y/N] `,
      ),
    );
    if (!ok) {
      console.log(c.dim("aborted"));
      return;
    }
  }

  const res = await runTargetDeploy(repoPath, remote, mainBranch, sha, target, {
    force: flags.force === true,
    forceGate: flags["force-gate"] === true,
    gate: defaultGateDeps(repoPath, (m) => console.log(c.dim(`  ${m}`))),
    onProgress: (m) => console.log(c.dim(`  ${m}`)),
  });
  if (res.action === "deployed") console.log(c.green(`✓ ${res.message}`));
  else if (res.action === "noop") console.log(c.dim(res.message));
  else {
    console.error(c.red(`✗ ${res.message}`));
    process.exit(1);
  }
}
