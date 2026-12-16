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
import { s3DeleteObject, s3ReadText, s3ReadTextDetailed, s3WriteText } from "./s3";
import { sanitizeDisplayText } from "./sanitize-display";

export const DEPLOY_CLAIM_KEY = "deploy-claim.json";

/** Wait after writing a claim so concurrent writers can race and settle. */
export const CLAIM_PROPAGATION_MS = 3_000;

/**
 * Claims not rewritten for this long are treated as abandoned (the holder crashed, lost
 * its network or went to sleep). The heartbeat gives up after 3 failed beats (~45s), so 2
 * minutes leaves room for a slow S3 round-trip without letting a dead claim wedge the
 * bucket. It was 20 minutes while claims also covered the build.
 */
export const CLAIM_STALE_MS = 2 * 60 * 1_000;

/** How often the holder rewrites the claim while an upload is in flight. */
export const CLAIM_HEARTBEAT_MS = 15_000;

export type DeployClaim = {
  v: 1;
  id: string;
  user: string;
  sha: string;
  at: string;
  host?: string;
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
  return `${JSON.stringify(claim)}\n`;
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

export function isClaimStale(claim: DeployClaim, nowMs = Date.now()): boolean {
  const t = Date.parse(claim.at);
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
  const raw = await readS3Text(bucket, `${prefix}${DEPLOY_CLAIM_KEY}`);
  if (raw === null) return null;
  return parseDeployClaim(raw);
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
 * Avoids wiping a newer claim another process just took. Runs on shutdown paths, so a
 * delete that fails (or a key that is already gone) is swallowed rather than thrown —
 * same tolerance the previous empty-write had.
 */
export async function releaseDeployClaim(
  bucket: string,
  ours: DeployClaim,
  prefix = "",
): Promise<string | null> {
  const current = await readDeployClaim(bucket, prefix);
  if (!current || current.id !== ours.id) return null;
  return deleteS3Object(bucket, `${prefix}${DEPLOY_CLAIM_KEY}`);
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
 * Returns `false` only when S3 confirms the claim is gone or owned by someone else;
 * throws on transient S3 read/write errors so the heartbeat caller's retry budget
 * (`HEARTBEAT_FAILURE_LIMIT`) is actually honored instead of aborting on a single blip.
 */
export async function heartbeatDeployClaim(
  bucket: string,
  ours: DeployClaim,
  prefix = "",
  timeoutMs?: number,
): Promise<boolean> {
  const read = await s3ReadTextDetailed(bucket, `${prefix}${DEPLOY_CLAIM_KEY}`, timeoutMs);
  if (!read.ok) {
    throw new Error(`claim read failed: ${read.error}`);
  }
  const current = read.text === null ? null : parseDeployClaim(read.text);
  if (!current || current.id !== ours.id) return false;
  const next: DeployClaim = { ...ours, at: new Date().toISOString() };
  const err = await s3WriteText(
    bucket,
    `${prefix}${DEPLOY_CLAIM_KEY}`,
    formatDeployClaim(next),
    timeoutMs,
  );
  if (err) {
    throw new Error(`claim write failed: ${err}`);
  }
  ours.at = next.at;
  return true;
}

/**
 * Soft-acquire the right to deploy `sha` into `bucket`.
 *
 * @param processId stable UUID for this `chong watch` process
 * @param force when true (prod only), overwrite and proceed even if another claim wins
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
  const existing = await readDeployClaim(bucket, prefix);
  if (existing && !isClaimStale(existing) && existing.id !== processId && !force) {
    return { ok: false, reason: "held", claim: existing };
  }

  const claim = makeDeployClaim(sha, processId);
  note(`deploy claim: writing as ${formatClaimHolder(claim)}…`);
  const writeErr = await writeDeployClaim(bucket, claim, prefix);
  if (writeErr) return { ok: false, reason: "write", error: writeErr };

  if (waitMs > 0) {
    note(`deploy claim: waiting ${Math.round(waitMs / 1000)}s for competing writers…`);
    await sleep(waitMs);
  }

  const got = await readDeployClaimRetrying(bucket, verifyRetries, verifyRetryDelayMs, prefix);
  if (got && got.id === claim.id) {
    return { ok: true, claim };
  }

  if (force) {
    note(`deploy claim: FORCE — overwriting ${got ? formatClaimHolder(got) : "(empty)"}`);
    const forced = makeDeployClaim(sha, processId);
    const forceErr = await writeDeployClaim(bucket, forced, prefix);
    if (forceErr) return { ok: false, reason: "write", error: forceErr };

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
    if (gotAfterForce && gotAfterForce.id === forced.id) {
      return { ok: true, claim: forced, forced: true };
    }

    let cleanupNote = "wrote claim release unconfirmed";
    if (gotAfterForce === null) {
      // We know the PUT above succeeded; the verifying read still can't see it even
      // after retrying. Best-effort delete our write; only report released if delete succeeds.
      const delErr = await deleteS3Object(bucket, `${prefix}${DEPLOY_CLAIM_KEY}`);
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
    // Same reasoning as the force branch above: our own write succeeded, the read-back
    // just can't confirm it, so delete the key rather than leaving a phantom claim behind.
    const delErr = await deleteS3Object(bucket, `${prefix}${DEPLOY_CLAIM_KEY}`);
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
