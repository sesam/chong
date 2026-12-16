import { readFile } from "node:fs/promises";
import path from "node:path";

/** Defaults when pnpm-workspace.yaml has no supply-chain block (48h cooldown). */
export const DEFAULT_MINIMUM_RELEASE_AGE_MINUTES = 2880;

/**
 * Risk-tiered cooldowns (minutes). A release waits for the tier its signals put it in;
 * the repo's `minimumReleaseAge` is the floor under every tier.
 *
 * - small:     vetted publish (provenance / staged), same publisher, patch or minor,
 *              no new dependencies or install scripts, package size and file count
 *              barely move. Most 2025–26 npm compromises were caught within hours.
 * - normal:    vetted publish, but the change is bigger than "small".
 * - untrusted: signatures only (no provenance), provenance lost vs the installed
 *              version, a different publisher, new install scripts, or a major bump.
 */
export const RELEASE_TIER_MINUTES = {
  small: 180,
  normal: 720,
  untrusted: 4320,
} as const;

export type ReleaseTier = keyof typeof RELEASE_TIER_MINUTES;

/** "Barely moves": unpacked size within ±10% (or ±20 KB) and file count within ±5. */
const SMALL_SIZE_RATIO = 0.1;
const SMALL_SIZE_BYTES = 20_000;
const SMALL_FILE_DELTA = 5;

export type DepsPolicy = {
  /** Floor in minutes under every tier. 0 = off (trust check only). */
  minimumReleaseAge: number;
};

/** Registry trust signals for a single package version. */
export type TrustMeta = {
  hasProvenance: boolean;
  hasSignatures: boolean;
  hasStagedPublish: boolean;
  hasTrustedPublisher: boolean;
};

/** What a version looks like, from the packument alone (no tarball download). */
export type ReleaseShape = {
  fileCount: number | null;
  unpackedSize: number | null;
  dependencies: string[];
  installScripts: string[];
  /** Trusted-publisher config id when present, else the npm user name. */
  publisher: string | null;
};

export type FilteredTarget = {
  target: string;
  reason: string;
};

export type AutoApplyDecision = {
  allow: boolean;
  reason?: string;
  tier?: ReleaseTier;
};

export type TierDecision = {
  tier: ReleaseTier;
  reasons: string[];
};

/** Read `minimumReleaseAge` from the repo's pnpm-workspace.yaml (if present). */
export async function readDepsPolicy(repoPath: string): Promise<DepsPolicy> {
  const file = path.join(repoPath, "pnpm-workspace.yaml");
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch {
    return { minimumReleaseAge: DEFAULT_MINIMUM_RELEASE_AGE_MINUTES };
  }

  const match = text.match(/^minimumReleaseAge:\s*(\d+)\s*(?:#.*)?$/m);
  const minimumReleaseAge = match
    ? Number.parseInt(match[1], 10)
    : DEFAULT_MINIMUM_RELEASE_AGE_MINUTES;

  return {
    minimumReleaseAge: Number.isFinite(minimumReleaseAge)
      ? minimumReleaseAge
      : DEFAULT_MINIMUM_RELEASE_AGE_MINUTES,
  };
}

export function parseTarget(target: string): { name: string; version: string } | null {
  if (target.startsWith("@")) {
    const slash = target.indexOf("/");
    const at = target.indexOf("@", slash + 1);
    if (slash === -1 || at === -1) return null;
    return { name: target.slice(0, at), version: target.slice(at + 1) };
  }
  const at = target.indexOf("@");
  if (at <= 0) return null;
  return { name: target.slice(0, at), version: target.slice(at + 1) };
}

function encodePackage(name: string): string {
  return name.startsWith("@") ? `@${encodeURIComponent(name.slice(1))}` : encodeURIComponent(name);
}

const REGISTRY = "https://registry.npmjs.org";

/** True when the release was vetted by a trustable publisher (not just npm-signed). */
export function isVettedForFreshRelease(trust: TrustMeta): boolean {
  if (trust.hasStagedPublish) return true;
  return trust.hasProvenance;
}

/** Minimum bar: npm registry signature and/or SLSA provenance attestation. */
export function isRegistrySigned(trust: TrustMeta): boolean {
  return trust.hasProvenance || trust.hasSignatures;
}

function bumpKind(from: string, to: string): "patch" | "minor" | "major" | "unknown" {
  const parse = (v: string) =>
    v
      .replace(/^[^\d]*/, "")
      .split(/[.+-]/)
      .map((n) => Number.parseInt(n, 10));
  const [a, b] = [parse(from), parse(to)];
  if (a.length < 3 || b.length < 3 || [a[0], a[1], b[0], b[1]].some((n) => !Number.isFinite(n))) {
    return "unknown";
  }
  if (a[0] !== b[0]) return "major";
  if (a[1] !== b[1]) return "minor";
  return "patch";
}

function sizeBarelyMoves(from: ReleaseShape, to: ReleaseShape): boolean {
  if (from.unpackedSize == null || to.unpackedSize == null) return false;
  if (from.fileCount == null || to.fileCount == null) return false;
  const delta = Math.abs(to.unpackedSize - from.unpackedSize);
  const sizeOk = delta <= SMALL_SIZE_BYTES || delta <= from.unpackedSize * SMALL_SIZE_RATIO;
  return sizeOk && Math.abs(to.fileCount - from.fileCount) <= SMALL_FILE_DELTA;
}

/**
 * Put a release in a cooldown tier from its own trust signals and, when the installed
 * version is known, from how much it differs from that version.
 */
export function classifyRelease(
  target: { version: string; trust: TrustMeta; shape: ReleaseShape | null },
  current: { version: string; trust: TrustMeta | null; shape: ReleaseShape | null } | null,
): TierDecision {
  const untrusted: string[] = [];
  const notSmall: string[] = [];

  if (!isVettedForFreshRelease(target.trust)) untrusted.push("no provenance");
  if (
    current?.trust &&
    isVettedForFreshRelease(current.trust) &&
    !isVettedForFreshRelease(target.trust)
  ) {
    untrusted.push("provenance lost since installed version");
  }

  if (!current || !current.shape || !target.shape) {
    notSmall.push("installed version unknown");
  } else {
    const kind = bumpKind(current.version, target.version);
    if (kind === "major") untrusted.push("major bump");
    if (kind === "unknown") notSmall.push("unparseable version");

    const { shape: from } = current;
    const to = target.shape;
    if (from.publisher && to.publisher && from.publisher !== to.publisher) {
      untrusted.push(`publisher changed (${from.publisher} → ${to.publisher})`);
    }
    const newScripts = to.installScripts.filter((s) => !from.installScripts.includes(s));
    if (newScripts.length > 0) untrusted.push(`new install script: ${newScripts.join(", ")}`);

    const newDeps = to.dependencies.filter((d) => !from.dependencies.includes(d));
    if (newDeps.length > 0) notSmall.push(`new dependency: ${newDeps.slice(0, 3).join(", ")}`);
    if (!sizeBarelyMoves(from, to)) notSmall.push("size/file count changed");
  }

  if (untrusted.length > 0) return { tier: "untrusted", reasons: untrusted };
  if (notSmall.length > 0) return { tier: "normal", reasons: notSmall };
  return { tier: "small", reasons: [] };
}

/** Cooldown for a tier, never below the repo floor. */
export function tierMinutes(tier: ReleaseTier, policy: DepsPolicy): number {
  return Math.max(policy.minimumReleaseAge, RELEASE_TIER_MINUTES[tier]);
}

/**
 * Maintenance may auto-apply a bump once it has aged past its tier's cooldown.
 * `tier` defaults to the trust-only classification (no comparison with the installed version).
 */
export function decideAutoApplyUpdate(
  trust: TrustMeta | null,
  ageMin: number | null,
  policy: DepsPolicy,
  tier?: TierDecision,
): AutoApplyDecision {
  if (!trust) {
    return { allow: false, reason: "could not verify registry metadata" };
  }

  if (!isRegistrySigned(trust)) {
    return { allow: false, reason: "no registry provenance or signatures" };
  }

  if (policy.minimumReleaseAge <= 0) {
    return { allow: true };
  }

  if (ageMin === null) {
    return { allow: false, reason: "could not verify publish time" };
  }

  const decision =
    tier ??
    (isVettedForFreshRelease(trust)
      ? { tier: "normal" as const, reasons: ["installed version unknown"] }
      : { tier: "untrusted" as const, reasons: ["no provenance"] });
  const wait = tierMinutes(decision.tier, policy);
  if (ageMin >= wait) return { allow: true, tier: decision.tier };

  const hoursLeft = Math.ceil((wait - ageMin) / 60);
  const why = decision.reasons.length > 0 ? `: ${decision.reasons.join("; ")}` : "";
  return {
    allow: false,
    tier: decision.tier,
    reason: `published ${Math.floor(ageMin / 60)}h ago, ${decision.tier} tier needs ${Math.round(wait / 60)}h${why} (wait ~${hoursLeft}h)`,
  };
}

type RegistryVersionMeta = {
  _npmUser?: unknown;
  dist?: {
    attestations?: { provenance?: unknown };
    signatures?: unknown[];
    fileCount?: number;
    unpackedSize?: number;
  };
  dependencies?: Record<string, string>;
  scripts?: Record<string, string>;
  publishedAt?: string | null;
};

export function trustMetaFromManifest(
  manifest: RegistryVersionMeta | null | undefined,
): TrustMeta | null {
  if (!manifest) return null;
  const npmUser = parseNpmUser(manifest._npmUser);
  return {
    hasProvenance: Boolean(manifest.dist?.attestations?.provenance),
    hasSignatures: Array.isArray(manifest.dist?.signatures) && manifest.dist.signatures.length > 0,
    hasStagedPublish: npmUser.hasStagedPublish,
    hasTrustedPublisher: npmUser.hasTrustedPublisher,
  };
}

const INSTALL_SCRIPTS = ["preinstall", "install", "postinstall", "prepare"];

export function releaseShapeFromManifest(
  manifest: RegistryVersionMeta | null | undefined,
): ReleaseShape | null {
  if (!manifest) return null;
  return {
    fileCount: typeof manifest.dist?.fileCount === "number" ? manifest.dist.fileCount : null,
    unpackedSize:
      typeof manifest.dist?.unpackedSize === "number" ? manifest.dist.unpackedSize : null,
    dependencies: Object.keys(manifest.dependencies ?? {}),
    installScripts: INSTALL_SCRIPTS.filter((s) => Boolean(manifest.scripts?.[s])),
    publisher: parseNpmUser(manifest._npmUser).publisher,
  };
}

function parseNpmUser(raw: unknown): {
  hasStagedPublish: boolean;
  hasTrustedPublisher: boolean;
  publisher: string | null;
} {
  if (!raw || typeof raw !== "object") {
    return { hasStagedPublish: false, hasTrustedPublisher: false, publisher: null };
  }
  const user = raw as {
    name?: unknown;
    approver?: unknown;
    trustedPublisher?: { id?: unknown; oidcConfigId?: unknown } | unknown;
  };
  const tp = user.trustedPublisher as { id?: unknown; oidcConfigId?: unknown } | undefined;
  const publisher =
    tp && typeof tp === "object" && tp.oidcConfigId
      ? `${String(tp.id ?? "oidc")}:${String(tp.oidcConfigId)}`
      : typeof user.name === "string"
        ? user.name
        : null;
  return {
    hasStagedPublish: Boolean(user.approver),
    hasTrustedPublisher: Boolean(user.trustedPublisher),
    publisher,
  };
}

const META_CACHE_TTL_MS = 15 * 60_000;
const META_CACHE_MAX = 256;
const META_FETCH_CONCURRENCY = 5;

const metaCache = new Map<string, { meta: RegistryVersionMeta | null; expiresAt: number }>();

/** Clear registry metadata cache (for tests). */
export function resetDepsMetaCache(): void {
  metaCache.clear();
}

function setMetaCache(key: string, meta: RegistryVersionMeta | null, now: number): void {
  if (metaCache.has(key)) metaCache.delete(key);
  metaCache.set(key, { meta, expiresAt: now + META_CACHE_TTL_MS });
  if (metaCache.size > META_CACHE_MAX) {
    const oldest = metaCache.keys().next().value;
    if (oldest !== undefined) metaCache.delete(oldest);
  }
}

function slimVersion(v: RegistryVersionMeta, publishedAt: string | null): RegistryVersionMeta {
  return {
    _npmUser: v._npmUser,
    dist: v.dist
      ? {
          attestations: v.dist.attestations
            ? { provenance: v.dist.attestations.provenance }
            : undefined,
          signatures: v.dist.signatures,
          fileCount: v.dist.fileCount,
          unpackedSize: v.dist.unpackedSize,
        }
      : undefined,
    dependencies: v.dependencies,
    scripts: v.scripts
      ? Object.fromEntries(INSTALL_SCRIPTS.filter((s) => v.scripts?.[s]).map((s) => [s, "1"]))
      : undefined,
    publishedAt,
  };
}

/**
 * Fetch only the minimal fields needed for each of `versions` of `name` (cached 15m), from
 * one request, rather than downloading and retaining the full multi-MB packument.
 *
 * When `needPublishTime` is false we only need trust metadata, which lives at
 * `/<pkg>/<version>` (a few KB). Otherwise one packument fetch covers the target and the
 * installed version, and the rest of the JSON is GC'd immediately.
 */
async function fetchVersionsMeta(
  name: string,
  versions: string[],
  needPublishTime = true,
): Promise<Map<string, RegistryVersionMeta | null>> {
  const out = new Map<string, RegistryVersionMeta | null>();
  const mode = needPublishTime ? "full" : "ver";
  const now = Date.now();
  const missing = versions.filter((version) => {
    const cached = metaCache.get(`${name}@${version}|${mode}`);
    if (cached && now < cached.expiresAt) {
      out.set(version, cached.meta);
      return false;
    }
    return true;
  });
  if (missing.length === 0) return out;

  const remember = (version: string, meta: RegistryVersionMeta | null) => {
    setMetaCache(`${name}@${version}|${mode}`, meta, now);
    out.set(version, meta);
  };

  try {
    if (!needPublishTime) {
      for (const version of missing) {
        const verUrl = `${REGISTRY}/${encodePackage(name)}/${encodeURIComponent(version)}`;
        const res = await fetch(verUrl, {
          headers: { accept: "application/json" },
          signal: AbortSignal.timeout(20_000),
        });
        remember(
          version,
          res.ok ? slimVersion((await res.json()) as RegistryVersionMeta, null) : null,
        );
      }
      return out;
    }

    const res = await fetch(`${REGISTRY}/${encodePackage(name)}`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) {
      for (const version of missing) remember(version, null);
      return out;
    }
    const pack = (await res.json()) as {
      versions?: Record<string, RegistryVersionMeta>;
      time?: Record<string, string>;
    };
    for (const version of missing) {
      const v = pack.versions?.[version];
      remember(version, v ? slimVersion(v, pack.time?.[version] ?? null) : null);
    }
    return out;
  } catch {
    for (const version of missing) if (!out.has(version)) out.set(version, null);
    return out;
  }
}

/**
 * Filter maintenance bump targets against release age + risk-tier rules.
 * `currentVersions` (name → installed version) lets small, same-shape releases through
 * after the short cooldown; without it a vetted release waits the normal tier.
 * Fetches each package's registry metadata once with bounded concurrency.
 */
export async function filterDepsByReleasePolicy(
  targets: string[],
  policy: DepsPolicy,
  exceptionPackages: Set<string> = new Set(),
  currentVersions: Record<string, string> = {},
): Promise<{ allowed: string[]; blocked: FilteredTarget[] }> {
  const allowed: string[] = [];
  const blocked: FilteredTarget[] = [];
  const toCheck: Array<{ target: string; name: string; version: string }> = [];

  for (const target of targets) {
    const parsed = parseTarget(target);
    if (!parsed) {
      blocked.push({ target, reason: "unparseable target" });
      continue;
    }

    const { name, version } = parsed;
    if (name.startsWith("@fortawesome/") || name.startsWith("@awesome.me/")) {
      allowed.push(target);
      continue;
    }
    if (exceptionPackages.has(name)) {
      allowed.push(target);
      continue;
    }
    toCheck.push({ target, name, version });
  }

  const needPublishTime = policy.minimumReleaseAge > 0;
  for (let i = 0; i < toCheck.length; i += META_FETCH_CONCURRENCY) {
    const batch = toCheck.slice(i, i + META_FETCH_CONCURRENCY);
    const results = await Promise.all(
      batch.map(async ({ target, name, version }) => {
        const currentVersion = currentVersions[name];
        const metas = await fetchVersionsMeta(
          name,
          currentVersion && currentVersion !== version ? [version, currentVersion] : [version],
          needPublishTime,
        );
        const meta = metas.get(version) ?? null;
        const trust = trustMetaFromManifest(meta);
        const pubMs = meta?.publishedAt ? Date.parse(meta.publishedAt) : Number.NaN;
        const ageMin = Number.isFinite(pubMs) ? (Date.now() - pubMs) / 60_000 : null;
        const currentMeta = currentVersion ? (metas.get(currentVersion) ?? null) : null;
        const tier = trust
          ? classifyRelease(
              { version, trust, shape: releaseShapeFromManifest(meta) },
              currentVersion
                ? {
                    version: currentVersion,
                    trust: trustMetaFromManifest(currentMeta),
                    shape: releaseShapeFromManifest(currentMeta),
                  }
                : null,
            )
          : undefined;
        return { target, decision: decideAutoApplyUpdate(trust, ageMin, policy, tier) };
      }),
    );
    for (const { target, decision } of results) {
      if (decision.allow) allowed.push(target);
      else blocked.push({ target, reason: decision.reason ?? "blocked by release policy" });
    }
  }

  return { allowed, blocked };
}
