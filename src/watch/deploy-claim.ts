/**
 * Soft, eventually-consistent deploy claim for shared S3 marker buckets.
 *
 * Two (or more) `chong watch` processes can decide to deploy the same tip. There is no
 * distributed lock service — instead each writer:
 *   1. puts `deploy-claim.json` with this watch's process UUID + username (+ sha, host, time)
 *   2. waits briefly so overlapping writers can overwrite each other
 *   3. reads the claim back; only the surviving UUID proceeds
 *
 * The process UUID is minted once per `chong watch` start — two watches on the same
 * machine/user never share an id, so they cannot accidentally treat each other as "self".
 *
 * Mid-upload, the holder heartbeats the claim; if another writer steals it, the upload
 * is aborted. Losers surface "deploying by <user>" in the TUI and defer. Prod can `force`
 * past a foreign claim. Stale claims expire after {@link CLAIM_STALE_MS}: the holder
 * rewrites the claim every {@link CLAIM_HEARTBEAT_MS} for as long as it holds it, so the
 * timeout only has to outlast a few missed heartbeats, not a whole deploy. A watch that
 * crashes or goes offline holding the claim blocks the others for that long and no longer.
 */
import { hostname, userInfo } from "node:os";
import { HEX_SHA_RE } from "./runtime";
import {
  type S3WriteCondition,
  s3DeleteObject,
  s3DeleteObjectConditional,
  s3ReadObjectWithMeta,
  s3ReadText,
  s3WriteText,
  s3WriteTextConditional,
} from "./s3";
import { sanitizeDisplayText } from "./sanitize-display";

export const DEPLOY_CLAIM_KEY = "deploy-claim.json";

/**
 * Wait after writing a claim so any competing legacy (unconditional) writer or force-override
 * can settle before read-back verification. Slightly conservative (5s): losing a few seconds is
 * far better than running two parallel deploys against the same environment.
 */
export const CLAIM_PROPAGATION_MS = 5_000;

/**
 * Claims not rewritten for this long are treated as abandoned (the holder crashed, lost
 * its network or went to sleep). The heartbeat gives up after 5 failed beats (~2.5m at 30s
 * intervals), so 4 minutes leaves comfortable margin for slow S3 round-trips under heavy
 * build/upload load without letting a dead claim wedge the bucket.
 */
export const CLAIM_STALE_MS = 4 * 60 * 1_000;

/** How often the holder rewrites the claim while an upload is in flight. */
export const CLAIM_HEARTBEAT_MS = 30_000;

export type DeployClaim = {
  v: 1;
  id: string;
  user: string;
  sha: string;
  at: string;
  host?: string;
  /** S3 ETag of this exact claim object (runtime-only, not written into JSON body). */
  etag?: string;
  /** S3 server-side LastModified epoch ms (runtime-only, immune to local clock skew). */
  serverAtMs?: number;
};

export type ClaimAcquireResult =
  | { ok: true; claim: DeployClaim; forced?: boolean }
  | { ok: false; reason: "held"; claim: DeployClaim }
  | {
      ok: false;
      reason: "verify";
      expected: DeployClaim;
      got: DeployClaim | null;
      error?: string;
    }
  | { ok: false; reason: "write"; error: string }
  | { ok: false; reason: "no-bucket" };

export function claimIdentity(): { user: string; host: string } {
  let user = process.env.USER || process.env.LOGNAME || "";
  try {
    if (!user) user = userInfo().username;
  } catch {
    /* ignore */
  }
  if (!user) user = "unknown";
  let host = "";
  try {
    host = hostname();
  } catch {
    host = "";
  }
  return { user, host };
}

/** Build a claim for `sha` owned by this watch process (`processId`). */
export function makeDeployClaim(sha: string, processId: string, now = new Date()): DeployClaim {
  const { user, host } = claimIdentity();
  return {
    v: 1,
    id: processId,
    user,
    sha: sha.toLowerCase(),
    at: now.toISOString(),
    ...(host ? { host } : {}),
  };
}

export function formatDeployClaim(claim: DeployClaim): string {
  // Serialize only the canonical v1 wire fields so older chong clients stay 100% compatible.
  const wire = {
    v: claim.v,
    id: claim.id,
    user: claim.user,
    sha: claim.sha,
    at: claim.at,
    ...(claim.host ? { host: claim.host } : {}),
  };
  return `${JSON.stringify(wire)}\n`;
}

/** Max length kept for a display field after sanitizing (longer input is truncated). */
const CLAIM_FIELD_MAX_LEN = 64;

export function parseDeployClaim(raw: string): DeployClaim | null {
  const text = raw.trim();
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as Partial<DeployClaim>;
    if (parsed?.v !== 1) return null;
    if (typeof parsed.id !== "string" || !parsed.id) return null;
    if (typeof parsed.user !== "string" || !parsed.user) return null;
    if (typeof parsed.sha !== "string" || !HEX_SHA_RE.test(parsed.sha)) return null;
    if (typeof parsed.at !== "string" || !parsed.at) return null;
    const user = sanitizeDisplayText(parsed.user, CLAIM_FIELD_MAX_LEN) || "unknown";
    const hostRaw =
      typeof parsed.host === "string" ? sanitizeDisplayText(parsed.host, CLAIM_FIELD_MAX_LEN) : "";
    const host = hostRaw || undefined;
    return {
      v: 1,
      id: parsed.id,
      user,
      sha: parsed.sha.toLowerCase(),
      at: parsed.at,
      ...(host ? { host } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * True when the claim has not been refreshed within {@link CLAIM_STALE_MS}.
 * Prefers S3's authoritative server-side `LastModified` (`serverAtMs`) when available so a
 * laptop with a skewed local clock can never write an already-stale or immortal claim.
 */
export function isClaimStale(claim: DeployClaim, nowMs = Date.now()): boolean {
  const t =
    typeof claim.serverAtMs === "number" && Number.isFinite(claim.serverAtMs)
      ? claim.serverAtMs
      : Date.parse(claim.at);
  if (Number.isNaN(t)) return true;
  return nowMs - t > CLAIM_STALE_MS;
}

export function formatClaimHolder(claim: DeployClaim): string {
  const short = claim.sha.slice(0, 7);
  const where = claim.host ? `@${claim.host}` : "";
  return `${claim.user}${where} (${short})`;
}

/**
 * `prefix` scopes the claim per deploy target in a multi-target repo
 * (`<prefix>deploy-claim.json`). Empty = the original root-level key, byte-identical.
 */
export async function readDeployClaim(bucket: string, prefix = ""): Promise<DeployClaim | null> {
  const res = await s3ReadObjectWithMeta(bucket, `${prefix}${DEPLOY_CLAIM_KEY}`);
  if (!res.ok || !res.obj) return null;
  const parsed = parseDeployClaim(res.obj.text);
  if (!parsed) return null;
  return {
    ...parsed,
    ...(res.obj.etag ? { etag: res.obj.etag } : {}),
    ...(res.obj.lastModifiedMs !== undefined ? { serverAtMs: res.obj.lastModifiedMs } : {}),
  };
}

export async function writeDeployClaim(
  bucket: string,
  claim: DeployClaim,
  prefix = "",
): Promise<string | null> {
  return writeS3Text(bucket, `${prefix}${DEPLOY_CLAIM_KEY}`, formatDeployClaim(claim));
}

/**
 * Clear the claim only if we still own it (or it is already gone / stale garbage).
 * Uses atomic S3 `DeleteObject --if-match <etag>` when our ETag is known so we can never
 * accidentally delete a newer claim that another user acquired in the meantime.
 */
export async function releaseDeployClaim(
  bucket: string,
  ours: DeployClaim,
  prefix = "",
): Promise<string | null> {
  const key = `${prefix}${DEPLOY_CLAIM_KEY}`;
  if (ours.etag) {
    return s3DeleteObjectConditional(bucket, key, ours.etag);
  }
  const current = await readDeployClaim(bucket, prefix);
  if (!current || current.id !== ours.id) return null;
  return s3DeleteObjectConditional(bucket, key, current.etag);
}

/**
 * Bounded retries for the write-then-read-back verification in {@link acquireDeployClaim}.
 * A transient GET blip immediately after our own successful PUT must not be mistaken for
 * "another writer's claim won" (there is nothing to fall back to — the bucket really does
 * hold our claim) nor left unresolved: an acquire that gives up on a single failed read
 * abandons a live claim in the bucket with nobody left to release it, so the next watch
 * to read it reports a foreign "deploying by <user>" for up to the full stale window.
 * Retrying rides out the blip; only once it stays unreadable do we treat it as a real
 * failure (see the `got === null` handling at each call site, which releases our own
 * write before returning).
 */
const VERIFY_READBACK_RETRIES = 2;
const VERIFY_READBACK_RETRY_DELAY_MS = 200;

async function readDeployClaimRetrying(
  bucket: string,
  retries: number,
  delayMs: number,
  prefix = "",
): Promise<DeployClaim | null> {
  let got = await readDeployClaim(bucket, prefix);
  for (let attempt = 0; got === null && attempt < retries; attempt++) {
    await sleep(delayMs);
    got = await readDeployClaim(bucket, prefix);
  }
  return got;
}

/**
 * Rewrite `at` for a claim we still own.
 *
 * When `ours.etag` is known, performs a single atomic S3 CAS (`PutObject --if-match <etag>`),
 * eliminating any GET→PUT TOCTOU window where we could clobber a claim stolen between read
 * and write. Returns `false` when S3 confirms the claim was stolen/deleted (`412`/`404`);
 * throws on transient S3 read/write errors so `HEARTBEAT_FAILURE_LIMIT` is honoured.
 */
export async function heartbeatDeployClaim(
  bucket: string,
  ours: DeployClaim,
  prefix = "",
  timeoutMs?: number,
): Promise<boolean> {
  const key = `${prefix}${DEPLOY_CLAIM_KEY}`;
  if (ours.etag) {
    const next: DeployClaim = { ...ours, at: new Date().toISOString() };
    const res = await s3WriteTextConditional(
      bucket,
      key,
      formatDeployClaim(next),
      { ifMatch: ours.etag },
      timeoutMs,
    );
    if (res.ok) {
      ours.at = next.at;
      if (res.etag) ours.etag = res.etag;
      return true;
    }
    if (res.preconditionFailed) return false;
    throw new Error(`claim write failed: ${res.error}`);
  }

  const read = await s3ReadObjectWithMeta(bucket, key, timeoutMs);
  if (!read.ok) {
    throw new Error(`claim read failed: ${read.error}`);
  }
  const current = read.obj === null ? null : parseDeployClaim(read.obj.text);
  if (!current || current.id !== ours.id) return false;
  const next: DeployClaim = { ...ours, at: new Date().toISOString() };
  const condition: S3WriteCondition = read.obj?.etag ? { ifMatch: read.obj.etag } : "unconditional";
  const res = await s3WriteTextConditional(
    bucket,
    key,
    formatDeployClaim(next),
    condition,
    timeoutMs,
  );
  if (!res.ok) {
    if (res.preconditionFailed) return false;
    throw new Error(`claim write failed: ${res.error}`);
  }
  ours.at = next.at;
  if (res.etag) ours.etag = res.etag;
  return true;
}

/**
 * Atomically acquire the right to deploy `sha` into `bucket`.
 *
 * Uses S3 conditional writes (`If-None-Match: *` on create, `If-Match: <etag>` on stale
 * takeover) so two concurrent users/machines cannot both win — S3 rejects the loser with
 * HTTP 412. Also keeps the settle wait + read-back verification (checking both `id` and
 * `etag`) so mixed-version environments with an older unconditional `chong` client still
 * never run parallel deploys.
 *
 * @param processId stable UUID for this `chong watch` process
 * @param force when true (explicit `--force` / `[f]`), overwrite a live foreign claim
 */
export async function acquireDeployClaim(
  bucket: string,
  sha: string,
  processId: string,
  opts: {
    force?: boolean;
    /** Key prefix for a per-target claim (see {@link readDeployClaim}). Default: none. */
    prefix?: string;
    waitMs?: number;
    onProgress?: (msg: string) => void;
    /** Test hook: override the read-back retry count (default {@link VERIFY_READBACK_RETRIES}). */
    verifyRetries?: number;
    /** Test hook: override the read-back retry delay (default {@link VERIFY_READBACK_RETRY_DELAY_MS}). */
    verifyRetryDelayMs?: number;
  } = {},
): Promise<ClaimAcquireResult> {
  const note = opts.onProgress ?? (() => {});
  const waitMs = opts.waitMs ?? CLAIM_PROPAGATION_MS;
  const force = opts.force === true;
  const verifyRetries = opts.verifyRetries ?? VERIFY_READBACK_RETRIES;
  const verifyRetryDelayMs = opts.verifyRetryDelayMs ?? VERIFY_READBACK_RETRY_DELAY_MS;

  const prefix = opts.prefix ?? "";
  const key = `${prefix}${DEPLOY_CLAIM_KEY}`;
  const existing = await readDeployClaim(bucket, prefix);
  if (existing && !isClaimStale(existing) && existing.id !== processId && !force) {
    return { ok: false, reason: "held", claim: existing };
  }

  const claim = makeDeployClaim(sha, processId);
  const condition: S3WriteCondition = force
    ? "unconditional"
    : !existing
      ? { ifNoneMatch: "*" }
      : existing.etag
        ? { ifMatch: existing.etag }
        : "unconditional";

  note(`deploy claim: writing as ${formatClaimHolder(claim)}…`);
  const writeRes = await s3WriteTextConditional(bucket, key, formatDeployClaim(claim), condition);
  if (!writeRes.ok) {
    if (writeRes.preconditionFailed) {
      // Another user/machine won the atomic S3 race right before us — read who holds it and defer.
      const winner = await readDeployClaimRetrying(
        bucket,
        verifyRetries,
        verifyRetryDelayMs,
        prefix,
      );
      if (winner && winner.id !== processId) {
        return { ok: false, reason: "held", claim: winner };
      }
      return {
        ok: false,
        reason: "verify",
        expected: claim,
        got: winner,
        error: "deploy claim contested by another writer (S3 412 precondition failed)",
      };
    }
    return { ok: false, reason: "write", error: writeRes.error };
  }
  if (writeRes.etag) claim.etag = writeRes.etag;

  if (waitMs > 0) {
    note(`deploy claim: waiting ${Math.round(waitMs / 1000)}s for competing writers…`);
    await sleep(waitMs);
  }

  const got = await readDeployClaimRetrying(bucket, verifyRetries, verifyRetryDelayMs, prefix);
  const etagMatches = !claim.etag || !got?.etag || got.etag === claim.etag;
  if (got && got.id === claim.id && etagMatches) {
    return {
      ok: true,
      claim: {
        ...claim,
        ...(got.etag ? { etag: got.etag } : {}),
        ...(got.serverAtMs !== undefined ? { serverAtMs: got.serverAtMs } : {}),
      },
    };
  }

  if (force) {
    note(`deploy claim: FORCE — overwriting ${got ? formatClaimHolder(got) : "(empty)"}`);
    const forced = makeDeployClaim(sha, processId);
    const forceRes = await s3WriteTextConditional(
      bucket,
      key,
      formatDeployClaim(forced),
      "unconditional",
    );
    if (!forceRes.ok) return { ok: false, reason: "write", error: forceRes.error };
    if (forceRes.etag) forced.etag = forceRes.etag;

    if (waitMs > 0) {
      note(`deploy claim: waiting ${Math.round(waitMs / 1000)}s for competing writers…`);
      await sleep(waitMs);
    }

    const gotAfterForce = await readDeployClaimRetrying(
      bucket,
      verifyRetries,
      verifyRetryDelayMs,
      prefix,
    );
    const forcedEtagMatches =
      !forced.etag || !gotAfterForce?.etag || gotAfterForce.etag === forced.etag;
    if (gotAfterForce && gotAfterForce.id === forced.id && forcedEtagMatches) {
      return {
        ok: true,
        claim: {
          ...forced,
          ...(gotAfterForce.etag ? { etag: gotAfterForce.etag } : {}),
          ...(gotAfterForce.serverAtMs !== undefined
            ? { serverAtMs: gotAfterForce.serverAtMs }
            : {}),
        },
        forced: true,
      };
    }

    let cleanupNote = "wrote claim release unconfirmed";
    if (gotAfterForce === null) {
      const delErr = await s3DeleteObjectConditional(bucket, key, forced.etag);
      cleanupNote = delErr ? `cleanup delete failed (${delErr})` : "wrote claim released";
    }

    return {
      ok: false,
      reason: "verify",
      expected: forced,
      got: gotAfterForce,
      error: gotAfterForce
        ? `claim read-back mismatch (got ${formatClaimHolder(gotAfterForce)})`
        : `claim read-back empty after write, even after retrying — ${cleanupNote}`,
    };
  }

  if (got && !isClaimStale(got)) {
    return { ok: false, reason: "held", claim: got };
  }

  let cleanupNote = "wrote claim release unconfirmed";
  if (got === null) {
    const delErr = await s3DeleteObjectConditional(bucket, key, claim.etag);
    cleanupNote = delErr ? `cleanup delete failed (${delErr})` : "wrote claim released";
  }

  return {
    ok: false,
    reason: "verify",
    expected: claim,
    got,
    error: got
      ? `claim read-back mismatch (got ${formatClaimHolder(got)})`
      : `claim read-back empty after write, even after retrying — ${cleanupNote}`,
  };
}

/** Write then read back; returns mismatch details when the store does not echo our value. */
export async function writeS3TextVerified(
  bucket: string,
  key: string,
  value: string,
): Promise<{
  ok: boolean;
  error?: string;
  mismatch?: { expected: string; actual: string | null };
}> {
  const expected = value.endsWith("\n") ? value : `${value}\n`;
  const writeErr = await writeS3Text(bucket, key, expected);
  if (writeErr) return { ok: false, error: writeErr };

  const actual = await readS3Text(bucket, key);
  const norm = (s: string | null) => (s ?? "").replace(/\r\n/g, "\n").trim();
  if (norm(actual) !== norm(expected)) {
    return {
      ok: false,
      mismatch: { expected: norm(expected), actual: actual === null ? null : norm(actual) },
    };
  }
  return { ok: true };
}

export async function writeS3ShaMarkerVerified(
  bucket: string,
  key: string,
  sha: string,
): Promise<{
  ok: boolean;
  error?: string;
  mismatch?: { expected: string; actual: string | null };
}> {
  return writeS3TextVerified(bucket, key, `${sha.toLowerCase()}\n`);
}

export async function writeS3Text(
  bucket: string,
  key: string,
  value: string,
): Promise<string | null> {
  return s3WriteText(bucket, key, value);
}

async function deleteS3Object(bucket: string, key: string): Promise<string | null> {
  return s3DeleteObject(bucket, key);
}

export async function readS3Text(bucket: string, key: string): Promise<string | null> {
  return s3ReadText(bucket, key);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
