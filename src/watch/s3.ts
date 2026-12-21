import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
/**
 * Lightweight S3 object transport for chong's tiny markers (`deployed-git-sha.txt`,
 * `deployed-tree-sha.txt`) and soft deploy claims (`deploy-claim.json`).
 *
 * Uses Bun's native `S3Client` (`Bun.s3`) whenever static AWS credentials are available
 * (from env vars or `~/.aws/credentials` + `~/.aws/config` for the active deploy profile).
 * That eliminates 6× Python `aws` CLI cold-starts every 15-second poll (~300MB burst RAM
 * and 1.5–3s CPU per poll → ~15ms and ~0MB).
 *
 * Automatically falls back to the `aws` CLI (bounded by a hard timeout, with both pipes
 * drained and all spawn errors caught) when:
 *   - credentials come from SSO, `credential_process`, `role_arn`, or EC2 IMDS;
 *   - `CHONG_S3_TRANSPORT=aws` is set;
 *   - `Bun.spawn` is mocked by tests (`spyOn(Bun, "spawn")`);
 *   - a native S3 call fails with a non-404 error (e.g. region redirect or expired creds).
 */
import { S3Client } from "bun";
import { deployAwsEnv, getDeployAwsProfile } from "./runtime";

export const S3_OP_TIMEOUT_MS = 25_000;

export type StaticAwsCreds = {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  region?: string;
  endpoint?: string;
};

/** Parse a minimal INI section from `~/.aws/credentials` or `~/.aws/config`. */
export function parseIniSection(text: string, sectionNames: string[]): Record<string, string> {
  const want = new Set(sectionNames);
  const out: Record<string, string> = {};
  let active = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const sec = line.match(/^\[(.+)\]$/);
    if (sec) {
      active = want.has(sec[1].trim());
      continue;
    }
    if (!active) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const k = line.slice(0, eq).trim();
    const v = line.slice(eq + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

type CredsCache = {
  key: string;
  credsMtime: number;
  configMtime: number;
  value: StaticAwsCreds | null;
};

let credsCache: CredsCache | null = null;

function safeMtime(p: string): number {
  try {
    return existsSync(p) ? statSync(p).mtimeMs : -1;
  } catch {
    return -1;
  }
}

/**
 * Resolve static AWS credentials from env or `~/.aws/{credentials,config}` for the active
 * deploy profile (`CHONG_DEPLOY_AWS_PROFILE` > `AWS_PROFILE` > `default`).
 * Returns null if dynamic credentials (SSO, role_arn, credential_process, IMDS) are in use.
 */
export function resolveStaticAwsCreds(
  env: Record<string, string> = deployAwsEnv(),
  awsDir = path.join(homedir(), ".aws"),
): StaticAwsCreds | null {
  const endpoint = env.AWS_ENDPOINT_URL_S3 || env.AWS_ENDPOINT_URL || undefined;
  const envRegion = env.AWS_REGION || env.AWS_DEFAULT_REGION || undefined;
  const profile = getDeployAwsProfile() || env.AWS_PROFILE || env.AWS_DEFAULT_PROFILE || "default";
  const credsFile = env.AWS_SHARED_CREDENTIALS_FILE || path.join(awsDir, "credentials");
  const configFile = env.AWS_CONFIG_FILE || path.join(awsDir, "config");

  if (env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY) {
    let region = envRegion;
    if (!region) {
      try {
        const configMtime = safeMtime(configFile);
        if (configMtime >= 0) {
          const configSections =
            profile === "default" ? ["default"] : [`profile ${profile}`, profile];
          const cfg = parseIniSection(readFileSync(configFile, "utf8"), configSections);
          region = cfg.region || undefined;
        }
      } catch {
        /* best effort */
      }
    }
    return {
      accessKeyId: env.AWS_ACCESS_KEY_ID,
      secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
      ...(env.AWS_SESSION_TOKEN ? { sessionToken: env.AWS_SESSION_TOKEN } : {}),
      ...(region ? { region } : {}),
      ...(endpoint ? { endpoint } : {}),
    };
  }

  const cacheKey = `${profile}|${credsFile}|${configFile}|${envRegion ?? ""}|${endpoint ?? ""}`;
  const credsMtime = safeMtime(credsFile);
  const configMtime = safeMtime(configFile);

  if (
    credsCache &&
    credsCache.key === cacheKey &&
    credsCache.credsMtime === credsMtime &&
    credsCache.configMtime === configMtime
  ) {
    return credsCache.value;
  }

  // Credentials or config changed on disk — give native S3 a fresh chance if it was disabled.
  nativeDisabledBuckets.clear();

  let value: StaticAwsCreds | null = null;
  try {
    const configSections = profile === "default" ? ["default"] : [`profile ${profile}`, profile];
    const cfg =
      configMtime >= 0 ? parseIniSection(readFileSync(configFile, "utf8"), configSections) : {};
    // Dynamic credential providers must go through the aws CLI.
    if (cfg.role_arn || cfg.credential_process || cfg.sso_start_url || cfg.sso_session) {
      value = null;
    } else {
      const cred =
        credsMtime >= 0 ? parseIniSection(readFileSync(credsFile, "utf8"), [profile]) : {};
      const accessKeyId = cred.aws_access_key_id || cfg.aws_access_key_id;
      const secretAccessKey = cred.aws_secret_access_key || cfg.aws_secret_access_key;
      const sessionToken = cred.aws_session_token || cfg.aws_session_token;
      const region = envRegion || cfg.region || cred.region;
      if (accessKeyId && secretAccessKey) {
        value = {
          accessKeyId,
          secretAccessKey,
          ...(sessionToken ? { sessionToken } : {}),
          ...(region ? { region } : {}),
          ...(endpoint ? { endpoint } : {}),
        };
      }
    }
  } catch {
    value = null;
  }

  credsCache = { key: cacheKey, credsMtime, configMtime, value };
  return value;
}

/** Reset cached credentials/clients (for tests). */
export function resetS3Cache(): void {
  credsCache = null;
  clientPool.clear();
  nativeDisabledBuckets.clear();
}

export type S3ClientLike = {
  file(key: string): { text(): Promise<string> };
  write(key: string, data: string, options?: { type?: string }): Promise<number>;
  delete(key: string): Promise<void>;
};

let customClientFactory: ((bucket: string, creds: StaticAwsCreds) => S3ClientLike) | null = null;

/** Test hook to inject a fake S3Client without touching network or Bun.spawn. */
export function setS3ClientFactoryForTest(
  factory: ((bucket: string, creds: StaticAwsCreds) => S3ClientLike) | null,
): void {
  customClientFactory = factory;
  clientPool.clear();
  nativeDisabledBuckets.clear();
}

const clientPool = new Map<string, S3ClientLike>();
/** Buckets where native S3Client hit a structural error (e.g. region mismatch) → use aws CLI. */
const nativeDisabledBuckets = new Set<string>();

function isSpawnMocked(): boolean {
  return Boolean((Bun.spawn as unknown as { mock?: unknown }).mock);
}

function getNativeClient(bucket: string): S3ClientLike | null {
  if (process.env.CHONG_S3_TRANSPORT === "aws") return null;
  if (isSpawnMocked() && !customClientFactory) return null;
  if (nativeDisabledBuckets.has(bucket)) return null;

  const creds = customClientFactory
    ? (resolveStaticAwsCreds() ?? {
        accessKeyId: "test",
        secretAccessKey: "test",
        region: "us-east-1",
      })
    : resolveStaticAwsCreds();
  if (!creds) return null;

  const poolKey = `${bucket}|${creds.accessKeyId}|${creds.sessionToken ?? ""}|${creds.region ?? ""}|${creds.endpoint ?? ""}`;
  let client = clientPool.get(poolKey);
  if (!client) {
    if (clientPool.size > 32) clientPool.clear();
    client = customClientFactory
      ? customClientFactory(bucket, creds)
      : new S3Client({
          bucket,
          accessKeyId: creds.accessKeyId,
          secretAccessKey: creds.secretAccessKey,
          ...(creds.sessionToken ? { sessionToken: creds.sessionToken } : {}),
          ...(creds.region ? { region: creds.region } : {}),
          ...(creds.endpoint ? { endpoint: creds.endpoint } : {}),
        });
    clientPool.set(poolKey, client);
  }
  return client;
}

function withOpTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>((_res, rej) => {
    timer = setTimeout(() => rej(new Error(`${label} timed out after ${ms}ms`)), ms);
    timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function isS3NotFoundError(err: unknown): boolean {
  const code = String((err as { code?: unknown })?.code ?? "");
  const msg = err instanceof Error ? err.message : String(err);
  return (
    code === "NoSuchKey" ||
    code === "ENOENT" ||
    code === "ERR_S3_NOT_FOUND" ||
    /\b(NoSuchKey|404|Not\s*Found)\b/i.test(msg)
  );
}

function isS3StructuralRedirect(err: unknown): boolean {
  const code = String((err as { code?: unknown })?.code ?? "");
  const msg = err instanceof Error ? err.message : String(err);
  // Bun's S3Client puts the AWS XML error code in `err.code` and prose in `err.message`.
  // Exclude transient ExpiredToken so refreshed credentials can still use native S3.
  return /PermanentRedirect|AuthorizationHeaderMalformed|InvalidAccessKeyId|301/i.test(
    `${code} ${msg}`,
  );
}

// ── aws CLI fallback (bounded timeout + full pipe drain + try/catch) ─────────

export type S3ReadDetailed = { ok: true; text: string | null } | { ok: false; error: string };

async function awsReadTextDetailed(
  bucket: string,
  key: string,
  timeoutMs = S3_OP_TIMEOUT_MS,
): Promise<S3ReadDetailed> {
  const uri = `s3://${bucket}/${key}`;
  try {
    const proc = Bun.spawn(["aws", "s3", "cp", uri, "-", "--quiet"], {
      stdout: "pipe",
      stderr: "pipe",
      timeout: timeoutMs,
      env: deployAwsEnv(process.env, { AWS_PAGER: "" }),
    });
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (proc.signalCode !== null && proc.killed) {
      return { ok: false, error: `aws s3 cp timed out after ${Math.round(timeoutMs / 1000)}s` };
    }
    if (code !== 0) {
      const msg = err.trim();
      if (!msg || /\b(NoSuchKey|404|Not\s*Found|does not exist)\b/i.test(msg)) {
        return { ok: true, text: null };
      }
      return { ok: false, error: msg };
    }
    return { ok: true, text: out };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

async function awsWriteText(
  bucket: string,
  key: string,
  body: string,
  timeoutMs = S3_OP_TIMEOUT_MS,
): Promise<string | null> {
  const uri = `s3://${bucket}/${key}`;
  try {
    const proc = Bun.spawn(
      [
        "aws",
        "s3",
        "cp",
        "-",
        uri,
        "--cache-control",
        "no-store",
        "--content-type",
        key.endsWith(".json") ? "application/json" : "text/plain",
        "--quiet",
      ],
      {
        stdin: new Blob([body]),
        stdout: "pipe",
        stderr: "pipe",
        timeout: timeoutMs,
        env: deployAwsEnv(process.env, { AWS_PAGER: "" }),
      },
    );
    const [_out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (proc.signalCode !== null && proc.killed) {
      return `aws s3 cp timed out after ${Math.round(timeoutMs / 1000)}s`;
    }
    return code === 0 ? null : err.trim() || `aws s3 cp failed (${code})`;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

async function awsDeleteObject(
  bucket: string,
  key: string,
  timeoutMs = S3_OP_TIMEOUT_MS,
): Promise<string | null> {
  const uri = `s3://${bucket}/${key}`;
  try {
    const proc = Bun.spawn(["aws", "s3", "rm", uri, "--quiet"], {
      stdout: "pipe",
      stderr: "pipe",
      timeout: timeoutMs,
      env: deployAwsEnv(process.env, { AWS_PAGER: "" }),
    });
    const [_out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (proc.signalCode !== null && proc.killed) {
      return `aws s3 rm timed out after ${Math.round(timeoutMs / 1000)}s`;
    }
    return code === 0 ? null : err.trim() || `aws s3 rm failed (${code})`;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

// ── Public S3 object helpers ─────────────────────────────────────────────────

export async function s3ReadTextDetailed(
  bucket: string,
  key: string,
  timeoutMs = S3_OP_TIMEOUT_MS,
): Promise<S3ReadDetailed> {
  const client = getNativeClient(bucket);
  if (client) {
    try {
      const text = await withOpTimeout(
        client.file(key).text(),
        timeoutMs,
        `s3 get ${bucket}/${key}`,
      );
      return { ok: true, text };
    } catch (err) {
      if (isS3NotFoundError(err)) return { ok: true, text: null };
      if (isS3StructuralRedirect(err)) nativeDisabledBuckets.add(bucket);
      if (customClientFactory) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
      return awsReadTextDetailed(bucket, key, timeoutMs);
    }
  }
  return awsReadTextDetailed(bucket, key, timeoutMs);
}

export async function s3ReadText(
  bucket: string,
  key: string,
  timeoutMs = S3_OP_TIMEOUT_MS,
): Promise<string | null> {
  const res = await s3ReadTextDetailed(bucket, key, timeoutMs);
  return res.ok ? res.text : null;
}

export async function s3WriteText(
  bucket: string,
  key: string,
  value: string,
  timeoutMs = S3_OP_TIMEOUT_MS,
): Promise<string | null> {
  const body = value.endsWith("\n") || value === "" ? value : `${value}\n`;
  const client = getNativeClient(bucket);
  if (client) {
    try {
      await withOpTimeout(
        client.write(key, body, {
          type: key.endsWith(".json") ? "application/json" : "text/plain",
        }),
        timeoutMs,
        `s3 put ${bucket}/${key}`,
      );
      return null;
    } catch (err) {
      if (isS3StructuralRedirect(err)) nativeDisabledBuckets.add(bucket);
      if (customClientFactory) return err instanceof Error ? err.message : String(err);
      return awsWriteText(bucket, key, body, timeoutMs);
    }
  }
  return awsWriteText(bucket, key, body, timeoutMs);
}

export async function s3DeleteObject(
  bucket: string,
  key: string,
  timeoutMs = S3_OP_TIMEOUT_MS,
): Promise<string | null> {
  const client = getNativeClient(bucket);
  if (client) {
    try {
      await withOpTimeout(client.delete(key), timeoutMs, `s3 del ${bucket}/${key}`);
      return null;
    } catch (err) {
      if (isS3NotFoundError(err)) return null;
      if (isS3StructuralRedirect(err)) nativeDisabledBuckets.add(bucket);
      if (customClientFactory) return err instanceof Error ? err.message : String(err);
      return awsDeleteObject(bucket, key, timeoutMs);
    }
  }
  return awsDeleteObject(bucket, key, timeoutMs);
}

// ── Conditional S3 operations (atomic deploy claims via ETag / If-None-Match / If-Match) ──

export type S3ObjectMeta = {
  text: string;
  etag?: string;
  /** S3 server-side LastModified timestamp (epoch ms), immune to local laptop clock skew. */
  lastModifiedMs?: number;
};

export type S3ReadMetaResult =
  | { ok: true; obj: S3ObjectMeta | null }
  | { ok: false; error: string };

export type S3WriteCondition = { ifNoneMatch: "*" } | { ifMatch: string } | "unconditional";

export type S3ConditionalWriteResult =
  | { ok: true; etag?: string }
  | { ok: false; preconditionFailed: true; error: string }
  | { ok: false; preconditionFailed?: false; error: string };

export type S3ConditionalOps = {
  readWithMeta(bucket: string, key: string, timeoutMs?: number): Promise<S3ReadMetaResult>;
  writeConditional(
    bucket: string,
    key: string,
    body: string,
    condition: S3WriteCondition,
    timeoutMs?: number,
  ): Promise<S3ConditionalWriteResult>;
  deleteConditional(
    bucket: string,
    key: string,
    ifMatchEtag?: string,
    timeoutMs?: number,
  ): Promise<string | null>;
};

let customConditionalOps: S3ConditionalOps | null = null;

/** Test hook to inject an atomic conditional S3 store (ETag / 412 / LastModified). */
export function setS3ConditionalOpsForTest(ops: S3ConditionalOps | null): void {
  customConditionalOps = ops;
}

function isPreconditionError(errText: string): boolean {
  return /PreconditionFailed|ConditionalRequestConflict|\(412\)|\(409\)/i.test(errText);
}

function isUnknownIfOption(errText: string): boolean {
  return /Unknown options:.*--if-/i.test(errText);
}

async function awsS3ApiGetObject(
  bucket: string,
  key: string,
  timeoutMs = S3_OP_TIMEOUT_MS,
): Promise<S3ReadMetaResult> {
  const tmpFile = path.join(tmpdir(), `chong-s3get-${process.pid}-${randomUUID()}`);
  try {
    const proc = Bun.spawn(
      ["aws", "s3api", "get-object", "--bucket", bucket, "--key", key, tmpFile],
      {
        stdout: "pipe",
        stderr: "pipe",
        timeout: timeoutMs,
        env: deployAwsEnv(process.env, { AWS_PAGER: "" }),
      },
    );
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (proc.signalCode !== null && proc.killed) {
      return {
        ok: false,
        error: `aws s3api get-object timed out after ${Math.round(timeoutMs / 1000)}s`,
      };
    }
    if (code !== 0) {
      const msg = err.trim();
      if (!msg || /\b(NoSuchKey|404|Not\s*Found|does not exist)\b/i.test(msg)) {
        return { ok: true, obj: null };
      }
      return { ok: false, error: msg };
    }
    const text = readFileSync(tmpFile, "utf8");
    let etag: string | undefined;
    let lastModifiedMs: number | undefined;
    try {
      const meta = JSON.parse(out) as { ETag?: string; LastModified?: string };
      if (typeof meta.ETag === "string" && meta.ETag) etag = meta.ETag;
      if (typeof meta.LastModified === "string") {
        const parsed = Date.parse(meta.LastModified);
        if (!Number.isNaN(parsed)) lastModifiedMs = parsed;
      }
    } catch {
      /* metadata parse is best-effort */
    }
    return { ok: true, obj: { text, etag, lastModifiedMs } };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  } finally {
    try {
      unlinkSync(tmpFile);
    } catch {
      /* ignore */
    }
  }
}

async function awsS3ApiPutObject(
  bucket: string,
  key: string,
  body: string,
  condition: S3WriteCondition,
  timeoutMs = S3_OP_TIMEOUT_MS,
): Promise<S3ConditionalWriteResult> {
  const tmpFile = path.join(tmpdir(), `chong-s3put-${process.pid}-${randomUUID()}`);
  try {
    writeFileSync(tmpFile, body, { mode: 0o600 });
    const args = [
      "aws",
      "s3api",
      "put-object",
      "--bucket",
      bucket,
      "--key",
      key,
      "--body",
      tmpFile,
      "--cache-control",
      "no-store",
      "--content-type",
      key.endsWith(".json") ? "application/json" : "text/plain",
    ];
    if (condition !== "unconditional") {
      if ("ifNoneMatch" in condition) {
        args.push("--if-none-match", condition.ifNoneMatch);
      } else {
        args.push("--if-match", condition.ifMatch);
      }
    }
    const proc = Bun.spawn(args, {
      stdout: "pipe",
      stderr: "pipe",
      timeout: timeoutMs,
      env: deployAwsEnv(process.env, { AWS_PAGER: "" }),
    });
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (proc.signalCode !== null && proc.killed) {
      return {
        ok: false,
        error: `aws s3api put-object timed out after ${Math.round(timeoutMs / 1000)}s`,
      };
    }
    if (code !== 0) {
      const msg = err.trim() || `aws s3api put-object failed (${code})`;
      if (isPreconditionError(msg)) {
        return { ok: false, preconditionFailed: true, error: msg };
      }
      if (condition !== "unconditional" && isUnknownIfOption(msg)) {
        // Older AWS CLI without conditional-write flags: degrade to unconditional write
        // (the caller's settle wait + read-back verification still guards against races).
        const fbErr = await s3WriteText(bucket, key, body, timeoutMs);
        return fbErr ? { ok: false, error: fbErr } : { ok: true };
      }
      return { ok: false, error: msg };
    }
    let etag: string | undefined;
    try {
      const meta = JSON.parse(out) as { ETag?: string };
      if (typeof meta.ETag === "string" && meta.ETag) etag = meta.ETag;
    } catch {
      /* ignore */
    }
    return { ok: true, etag };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  } finally {
    try {
      unlinkSync(tmpFile);
    } catch {
      /* ignore */
    }
  }
}

async function awsS3ApiDeleteObject(
  bucket: string,
  key: string,
  ifMatchEtag: string,
  timeoutMs = S3_OP_TIMEOUT_MS,
): Promise<string | null> {
  try {
    const proc = Bun.spawn(
      [
        "aws",
        "s3api",
        "delete-object",
        "--bucket",
        bucket,
        "--key",
        key,
        "--if-match",
        ifMatchEtag,
      ],
      {
        stdout: "pipe",
        stderr: "pipe",
        timeout: timeoutMs,
        env: deployAwsEnv(process.env, { AWS_PAGER: "" }),
      },
    );
    const [_out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (proc.signalCode !== null && proc.killed) {
      return `aws s3api delete-object timed out after ${Math.round(timeoutMs / 1000)}s`;
    }
    if (code === 0) return null;
    const msg = err.trim() || `aws s3api delete-object failed (${code})`;
    // 412 means another writer replaced the claim — leave their live claim untouched!
    if (isPreconditionError(msg) || /\b(NoSuchKey|404|Not\s*Found)\b/i.test(msg)) {
      return null;
    }
    if (isUnknownIfOption(msg)) {
      return s3DeleteObject(bucket, key, timeoutMs);
    }
    return msg;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

/**
 * Read an S3 object along with its authoritative `ETag` and S3 server `LastModified`.
 * Uses fast native `S3Client` on the common 404/absent path (zero Python overhead during
 * 15s idle polling) and `aws s3api get-object` when an object actually exists.
 */
export async function s3ReadObjectWithMeta(
  bucket: string,
  key: string,
  timeoutMs = S3_OP_TIMEOUT_MS,
): Promise<S3ReadMetaResult> {
  if (customConditionalOps) return customConditionalOps.readWithMeta(bucket, key, timeoutMs);
  if (isSpawnMocked() || customClientFactory) {
    const res = await s3ReadTextDetailed(bucket, key, timeoutMs);
    if (!res.ok) return res;
    return { ok: true, obj: res.text === null ? null : { text: res.text } };
  }
  const client = getNativeClient(bucket);
  if (client) {
    try {
      await withOpTimeout(client.file(key).text(), timeoutMs, `s3 get ${bucket}/${key}`);
      // Object exists — fetch atomic body + ETag + LastModified via s3api.
    } catch (err) {
      if (isS3NotFoundError(err)) return { ok: true, obj: null };
      if (isS3StructuralRedirect(err)) nativeDisabledBuckets.add(bucket);
    }
  }
  return awsS3ApiGetObject(bucket, key, timeoutMs);
}

/**
 * Write an S3 object with optional atomic `If-None-Match: *` (create) or `If-Match: <etag>` (CAS).
 */
export async function s3WriteTextConditional(
  bucket: string,
  key: string,
  value: string,
  condition: S3WriteCondition,
  timeoutMs = S3_OP_TIMEOUT_MS,
): Promise<S3ConditionalWriteResult> {
  const body = value.endsWith("\n") || value === "" ? value : `${value}\n`;
  if (customConditionalOps) {
    return customConditionalOps.writeConditional(bucket, key, body, condition, timeoutMs);
  }
  if (isSpawnMocked() || customClientFactory) {
    const err = await s3WriteText(bucket, key, body, timeoutMs);
    return err ? { ok: false, error: err } : { ok: true };
  }
  return awsS3ApiPutObject(bucket, key, body, condition, timeoutMs);
}

/**
 * Delete an S3 object, guarded by `If-Match: <etag>` when an ETag is known so we can
 * never accidentally delete a newer claim acquired by another user.
 */
export async function s3DeleteObjectConditional(
  bucket: string,
  key: string,
  ifMatchEtag?: string,
  timeoutMs = S3_OP_TIMEOUT_MS,
): Promise<string | null> {
  if (customConditionalOps) {
    return customConditionalOps.deleteConditional(bucket, key, ifMatchEtag, timeoutMs);
  }
  if (!ifMatchEtag || isSpawnMocked() || customClientFactory) {
    return s3DeleteObject(bucket, key, timeoutMs);
  }
  return awsS3ApiDeleteObject(bucket, key, ifMatchEtag, timeoutMs);
}
