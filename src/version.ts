/**
 * Build stamp, injected by `scripts/build.ts` (`--define`). A plain `bun src/index.ts` run has
 * neither, so it reports "dev" and is never rejected by a repo's `minChongBuild`.
 */
declare const CHONG_BUILD_TIME: string | undefined;
declare const CHONG_BUILD_COMMIT: string | undefined;

export const buildTime: string = typeof CHONG_BUILD_TIME === "string" ? CHONG_BUILD_TIME : "dev";
export const buildCommit: string =
  typeof CHONG_BUILD_COMMIT === "string" ? CHONG_BUILD_COMMIT : "dev";

export function versionLine(): string {
  return `chong ${buildCommit} built ${buildTime}`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * Short build stamp for the watch header, in local time: `(built 08:20)` for a binary
 * built today, `(built Dec 3)` for an older one, `(dev build)` when run from source.
 */
export function builtLabel(now: Date = new Date(), built: string = buildTime): string {
  const t = new Date(built);
  if (built === "dev" || Number.isNaN(t.getTime())) return "(dev build)";
  const sameDay =
    t.getFullYear() === now.getFullYear() &&
    t.getMonth() === now.getMonth() &&
    t.getDate() === now.getDate();
  if (sameDay) {
    const pad = (n: number) => String(n).padStart(2, "0");
    return `(built ${pad(t.getHours())}:${pad(t.getMinutes())})`;
  }
  return `(built ${MONTHS[t.getMonth()]} ${t.getDate()})`;
}
