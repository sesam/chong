import { c } from "../util";
import { builtLabel } from "../version";
import { gapHotkeys } from "./model";
import { formatDeployStepSuffix } from "./stage-deploy";
import type { CIState, Gap, Lane, Pipeline } from "./types";

const mag = (s: string) => `\x1b[35m${s}\x1b[0m`;
const inverse = (s: string) => `\x1b[7m${s}\x1b[0m`;

export type UIState = {
  selectedGap: number; // index into pipeline.gaps
  expanded: boolean; // show the queued-commit list for the selected gap
  status: string; // transient status / result line
  confirm: number | null; // gap index awaiting y/n confirmation
  /** Set while this chong is older than the repo's minChongBuild (re-checked every poll). */
  staleChong?: string | null;
  busy: boolean; // a promote/fetch is in flight
  newShas: ReadonlySet<string>; // remote head-lane commits first seen since watch started
  newLocalShas: ReadonlySet<string>; // local branch commits first seen since watch started
  notices: string[]; // recent check results, newest first (max 5 shown)
  modal: { title: string; body: string[] } | null; // leftover-files alert
  // manual maintenance pass ([m]); when set, takes over the whole screen
  maintenance: {
    running: boolean;
    steps: string[];
    prompts: { title: string; text: string }[];
  } | null;
  /** Local stage (app-ci) deploy countdown / status when autoDeployStage is on. */
  stageDeploy: {
    kind: "idle" | "countdown" | "deploying" | "live" | "remote-deploying";
    shaShort: string;
    secsLeft: number;
    /** Who holds the soft claim when kind is remote-deploying / deploying. */
    by?: string;
    /** Current deploy phase label (e.g. "lint", "build+upload"). */
    detail?: string;
    /** Epoch ms when `detail` last changed — render derives elapsed seconds from this. */
    stepStartedAt?: number;
  } | null;
  /**
   * This repo can deploy prod locally, so the prod prompt offers [r]emote / [l]ocal
   * instead of a bare [y]. False falls back to the original push-the-branch prompt.
   */
  canDeployProdLocally?: boolean;
  /**
   * When set, another watch owns the shared main-shadow worktree — show [o] override.
   */
  worktreeOverride?: string | null;
  /** True when multi-target deploys are configured so the footer advertises `[s] targets`. */
  hasDeployTargets?: boolean;
  /** `[s]` picker for multi-target repos (see deploy-targets.ts). */
  targetPicker?: {
    loading: boolean;
    items: { name: string; label: string; status: string; auto: boolean }[];
    sel: number;
    /** Set after enter: waiting for y/n on the selected item. */
    confirm: string | null;
  } | null;
};

const cols = () => process.stdout.columns || 100;

const PRINTABLE_ASCII_RE = /^[\x20-\x7e]*$/;
const GRAPHEME_SEGMENTER =
  typeof (Intl as unknown as { Segmenter?: typeof Intl.Segmenter }).Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;

/**
 * Grapheme clusters of `s` — a base letter plus any combining marks, or a ZWJ/emoji
 * sequence, counts as one visual unit rather than one per code point. Falls back to
 * splitting on code points when `Intl.Segmenter` isn't available.
 */
function graphemes(s: string): string[] {
  if (!GRAPHEME_SEGMENTER) return Array.from(s);
  return Array.from(GRAPHEME_SEGMENTER.segment(s), (x) => x.segment);
}

// Code point ranges rendered double-width by (nearly) every terminal: CJK ideographs,
// Hangul, kana, fullwidth forms, etc. Not exhaustive, but covers the common wide scripts
// well enough to keep column layout from drifting on wide input.
const WIDE_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x1100, 0x115f],
  [0x2e80, 0x303e],
  [0x3041, 0x33ff],
  [0x3400, 0x4dbf],
  [0x4e00, 0x9fff],
  [0xa000, 0xa4cf],
  [0xac00, 0xd7a3],
  [0xf900, 0xfaff],
  [0xfe30, 0xfe4f],
  [0xff00, 0xff60],
  [0xffe0, 0xffe6],
  [0x20000, 0x2fffd],
  [0x30000, 0x3fffd],
];

function clusterWidth(cluster: string): number {
  const cp = cluster.codePointAt(0);
  if (cp === undefined) return 0;
  for (const [lo, hi] of WIDE_RANGES) if (cp >= lo && cp <= hi) return 2;
  return 1;
}

/** Display width of `s`, counting wide (CJK-ish) grapheme clusters as 2 columns. */
export function stringWidth(s: string): number {
  if (PRINTABLE_ASCII_RE.test(s)) return s.length;
  let w = 0;
  for (const g of graphemes(s)) w += clusterWidth(g);
  return w;
}

/** Truncate `s` to a display width of `n`, respecting grapheme clusters and wide chars. */
function trunc(s: string, n: number): string {
  if (n <= 1) return "";
  if (PRINTABLE_ASCII_RE.test(s)) {
    return s.length <= n ? s : `${s.slice(0, n - 1)}…`;
  }
  if (stringWidth(s) <= n) return s;
  let out = "";
  let w = 0;
  for (const g of graphemes(s)) {
    const gw = clusterWidth(g);
    if (w + gw > n - 1) break;
    out += g;
    w += gw;
  }
  return `${out}…`;
}

function ciBadge(ci: CIState): string {
  switch (ci) {
    case "pass":
      return c.green("✓ ci ");
    case "fail":
      return c.red("✗ ci ");
    case "pending":
      return c.yellow("● ci ");
    case "none":
      return c.dim("· ci ");
    default:
      return c.dim("? ci ");
  }
}

function ago(ms: number): string {
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  return `${Math.round(s / 3600)}h`;
}

function laneRow(lane: Lane): string {
  const subj = lane.commit?.subject ?? "(no commits)";
  const meta = lane.commit ? `${lane.commit.rel} ${lane.commit.author}` : "";
  const left = `  ${mag("●")} ${c.bold(lane.name.padEnd(7))} ${ciBadge(lane.ci)} ${c.yellow(lane.short)}  `;
  // budget the subject so the meta tail fits on the right (author is attacker-influenced
  // commit metadata, so measure its display width rather than its UTF-16 .length)
  const budget = cols() - 2 - 2 - 8 - 6 - 9 - stringWidth(meta) - 3;
  return `${left}${trunc(subj, Math.max(10, budget))}  ${c.dim(meta)}`;
}

function gapRows(
  gap: Gap,
  key: string,
  selected: boolean,
  confirming: boolean,
  localStageDeploy: boolean,
  localProdDeploy = false,
): string[] {
  const stageLocal = localStageDeploy && gap.to === "stage";
  const prodLocalOption = localProdDeploy && gap.to === "prod";
  const how = stageLocal ? "local deploy" : gap.ff ? "fast-forward" : "merge";
  const drift = gap.behind > 0 ? c.red(`  ⚠ ${gap.behind} behind (drift)`) : "";

  let body: string;
  if (confirming) {
    if (stageLocal) {
      body = c.bold(
        c.yellow(
          `▸ deploy ${gap.ahead} commit(s) from ${gap.from} → app-ci (no git push)?  [y] yes  [n] no`,
        ),
      );
    } else if (prodLocalOption && gap.ff) {
      // Prod can ship either way, and the two are not interchangeable: [r] hands the
      // build to GitHub Actions, [l] builds and uploads from this machine. No [y] —
      // a single "yes" would silently pick one of them.
      body = c.bold(
        c.yellow(
          `▸ ship ${gap.ahead} commit(s) to PRODUCTION?  [r] remote (GHA)  [l] local  [f] force local  [n] no`,
        ),
      );
    } else if (prodLocalOption && !gap.ff) {
      // Diverged prod with local deploy enabled: [r] merges remotely via GitHub, [f] force-uploads locally.
      body = c.bold(
        c.red(
          `⚠ NOT a fast-forward — ${gap.to} has ${gap.behind} commit(s) ${gap.from} lacks.  [r] merge (GHA)  [f] force local  [n] cancel`,
        ),
      );
    } else {
      body = gap.ff
        ? c.bold(
            c.yellow(
              `▸ fast-forward ${gap.ahead} commit(s)  ${gap.from} → ${gap.to}?  [y] yes  [n] no`,
            ),
          )
        : c.bold(
            c.red(
              `⚠ NOT a fast-forward — ${gap.to} has ${gap.behind} commit(s) ${gap.from} lacks.  Create a MERGE commit?  [y] merge  [n] cancel`,
            ),
          );
    }
  } else if (gap.ahead === 0) {
    body =
      c.dim(
        stageLocal
          ? `✓ app-ci is up to date with ${gap.from}`
          : `✓ ${gap.to} is up to date with ${gap.from}`,
      ) + drift;
  } else {
    const action = c.cyan(stageLocal ? `[${key}] deploy` : `[${key}] promote`);
    body = `${c.bold(`${gap.ahead}`)} queued for ${stageLocal ? "app-ci" : gap.to}   ${action} → ${stageLocal ? "app-ci" : gap.to} ${c.dim(`(${how})`)}${drift}`;
  }

  const marker = selected ? c.cyan("▼") : c.dim("│");
  const line = `  ${marker}   ${body}`;
  return [
    `  ${c.dim("│")}`,
    selected && !confirming ? inverse(` ${line.trimStart()} `) : line,
    `  ${c.dim("│")}`,
  ];
}

function renderModal(title: string, body: string[], W: number): string {
  const inner = Math.max(10, Math.min(W - 4, 72));
  const hbar = "─".repeat(inner - 2);
  const contentW = Math.max(1, inner - 6);
  const pad = (s: string, style?: (t: string) => string) => {
    const plain = s.slice(0, contentW).padEnd(contentW);
    return `  │  ${style ? style(plain) : plain}  │`;
  };
  const lines = [
    `  ┌─ ${title} ${"─".repeat(Math.max(0, inner - 4 - title.length))}┐`,
    pad(""),
    ...body.map((b) => pad(b)),
    pad(""),
    pad("press any key to dismiss", c.dim),
    `  └${hbar}┘`,
    "",
  ];
  return lines.join("\n");
}

function renderMaintenance(m: NonNullable<UIState["maintenance"]>, W: number): string {
  const out: string[] = [];
  const rule = (label = "") =>
    label
      ? c.dim(`── ${label} ${"─".repeat(Math.max(0, W - label.length - 5))}`)
      : c.dim("─".repeat(W));

  out.push(
    `${c.bold(mag("chong watch"))} ${c.dim(builtLabel())} ${c.dim("·")} ${c.bold("MAINTENANCE")}   (main-shadow)`,
  );
  out.push("");
  out.push(rule("STEPS"));
  for (const s of m.steps) {
    const col = s.startsWith("✓") ? c.green : s.startsWith("⚠") ? c.yellow : c.red;
    out.push(`  ${col(s)}`);
  }
  if (m.running) out.push(`  ${c.yellow("… running")}`);
  out.push("");

  // Prompts are printed flush-left and color-free so they select & paste cleanly.
  for (const p of m.prompts) {
    out.push(rule(`COPY PROMPT — ${p.title}`));
    out.push("");
    for (const line of p.text.split("\n")) out.push(line);
    out.push("");
  }

  out.push(rule());
  out.push(c.dim(m.running ? "  running…" : "  [m] re-run   [esc] back"));
  return out.join("\n");
}

export function render(p: Pipeline, ui: UIState): string {
  const W = cols();
  if (ui.maintenance) return renderMaintenance(ui.maintenance, W);
  const out: string[] = [];
  const rule = (label = "") =>
    label
      ? c.dim(`── ${label} ${"─".repeat(Math.max(0, W - label.length - 5))}`)
      : c.dim("─".repeat(W));

  // ── header
  const title = p.ghRepo ?? p.repoPath;
  const fetched = `↻ ${ago(p.fetchedAt)} ago`;
  const status = ui.busy ? c.yellow("working…") : c.dim(fetched);
  out.push(
    `${c.bold(mag("chong watch"))} ${c.dim(builtLabel())} ${c.dim("·")} ${c.bold(title)}   ${status}`,
  );
  if (ui.staleChong) {
    out.push(
      c.red(
        c.bold("⚠ CHONG TOO OLD FOR THIS REPO — auto-deploy paused; manual deploys ask for [F]"),
      ),
    );
    for (const line of ui.staleChong.split("\n")) out.push(c.red(`  ${line.trim()}`));
  }
  out.push("");

  // ── incoming (local branch + remote head lane, merged by time)
  const headLane = p.lanes[0]?.name ?? "main";
  out.push(rule(`INCOMING · ${p.localBranch} · ${p.remote}/${headLane}`));
  type Tagged = { cm: (typeof p.incoming)[0]; src: "local" | "remote" };
  const localSet = new Set(p.localCommits.map((c) => c.sha));
  const tagged: Tagged[] = [
    ...p.localCommits.map((cm): Tagged => ({ cm, src: "local" })),
    ...p.incoming
      .filter((cm) => !localSet.has(cm.sha))
      .map((cm): Tagged => ({ cm, src: "remote" })),
  ];
  tagged.sort((a, b) => (a.cm.iso < b.cm.iso ? 1 : a.cm.iso > b.cm.iso ? -1 : 0));
  if (tagged.length === 0) {
    out.push(c.dim("  (no commits)"));
  } else {
    for (const { cm, src } of tagged.slice(0, 8)) {
      const isNew = src === "local" ? ui.newLocalShas.has(cm.sha) : ui.newShas.has(cm.sha);
      const srcTag = src === "local" ? c.cyan("local ") : c.dim("remote");
      const meta = c.dim(`${cm.rel} ${cm.author}`);
      const subj = trunc(cm.subject, W - 30 - stringWidth(cm.author));
      const row = `  ${srcTag}  ${c.yellow(cm.short)}  ${subj}  ${meta}`;
      out.push(isNew ? c.bgNew(row) : row);
    }
  }
  out.push("");

  // ── check notices
  if (ui.notices.length > 0) {
    out.push(rule("CHECKS"));
    for (const n of ui.notices.slice(0, 5)) out.push(`  ${n}`);
    out.push("");
  }

  // ── pipeline
  const localStage = !!ui.stageDeploy;
  out.push(
    rule(localStage ? "PIPELINE  main → app-ci (local) → prod" : "PIPELINE  main → stage → prod"),
  );
  if (ui.stageDeploy) {
    const sd = ui.stageDeploy;
    let line: string;
    if (sd.kind === "countdown") {
      line = c.yellow(
        `  ⏳ stage deploy in ${sd.secsLeft}s  (${sd.shaShort}) — quiet window; new main commits reset the timer`,
      );
    } else if (sd.kind === "deploying") {
      const by = sd.by ? ` (${sd.by})` : "";
      const step = formatDeployStepSuffix(sd.detail, sd.stepStartedAt);
      line = c.yellow(`  🚀 deploying ${sd.shaShort} → app-ci…${by}${step}`);
    } else if (sd.kind === "remote-deploying") {
      line = c.yellow(
        `  🚀 app-ci deploy in progress by ${sd.by ?? "someone"} (${sd.shaShort}) — waiting`,
      );
    } else if (sd.kind === "live") {
      line = c.green(`  ● app-ci live @ ${sd.shaShort}`);
    } else {
      line = c.dim("  · stage deploy idle");
    }
    out.push(line);
  }
  out.push("");
  const keys = gapHotkeys(p.gaps);
  for (let i = 0; i < p.lanes.length; i++) {
    out.push(laneRow(p.lanes[i]));
    if (i < p.gaps.length) {
      const selected = ui.selectedGap === i;
      const confirming = ui.confirm === i;
      out.push(
        ...gapRows(p.gaps[i], keys[i], selected, confirming, localStage, !!ui.canDeployProdLocally),
      );
    }
  }
  out.push("");

  // ── detail (queued commits for the selected gap)
  if (ui.expanded && p.gaps[ui.selectedGap]) {
    const gap = p.gaps[ui.selectedGap];
    out.push(rule(`QUEUED ${gap.from} → ${gap.to}`));
    if (gap.queued.length === 0) {
      out.push(c.dim("  (nothing queued)"));
    } else {
      for (const cm of gap.queued.slice(0, 12)) {
        const isNew = ui.newShas.has(cm.sha);
        const subj = trunc(cm.subject, W - 24 - stringWidth(cm.author));
        const row = `  ${c.yellow(cm.short)}  ${subj}  ${c.dim(`${cm.rel} ${cm.author}`)}`;
        out.push(isNew ? c.bgNew(row) : row);
      }
      if (gap.queued.length > 12) out.push(c.dim(`  … and ${gap.queued.length - 12} more`));
    }
    out.push("");
  }

  // ── deploy-target picker
  if (ui.targetPicker) {
    const tp = ui.targetPicker;
    out.push(rule("DEPLOY TARGETS  (no staging: a deploy goes live)"));
    if (tp.loading) out.push(c.dim("  loading…"));
    tp.items.forEach((it, i) => {
      const row = `  ${it.name.padEnd(26)} ${it.status}${it.auto ? c.dim("  auto") : ""}`;
      out.push(i === tp.sel && !tp.confirm ? inverse(row) : row);
    });
    out.push(
      tp.confirm
        ? c.yellow(`  ${tp.confirm}  [y] deploy  [n] cancel`)
        : c.dim("  [↑/↓] select  [enter] deploy  [esc] close"),
    );
    out.push("");
  }

  // ── status line + footer
  if (ui.status) out.push(`  ${ui.status}`);
  out.push(rule());
  const promoteParts = p.gaps.map((g, i) => {
    const label = localStage && g.to === "stage" ? "app-ci" : g.to;
    return `[${keys[i]}] →${label}`;
  });
  if (ui.hasDeployTargets && !promoteParts.some((k) => k.startsWith("[s]"))) {
    promoteParts.unshift("[s] targets");
  }
  const promoteKeys = promoteParts.join("  ");
  out.push(
    c.dim(
      `  ${promoteKeys}   [↑/↓] select  [space] details  [m] maintain  [f] fetch  [r] CI  [q] quit` +
        (ui.worktreeOverride ? `  [o] take worktree (${ui.worktreeOverride})` : ""),
    ),
  );

  const frame = out.join("\n");
  if (ui.modal) return renderModal(ui.modal.title, ui.modal.body, W) + frame;
  return frame;
}
