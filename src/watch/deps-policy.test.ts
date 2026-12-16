import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  classifyRelease,
  decideAutoApplyUpdate,
  filterDepsByReleasePolicy,
  isRegistrySigned,
  isVettedForFreshRelease,
  parseTarget,
  releaseShapeFromManifest,
  resetDepsMetaCache,
  trustMetaFromManifest,
} from "./deps-policy";

afterEach(() => {
  resetDepsMetaCache();
  (globalThis.fetch as unknown as { mockRestore?: () => void }).mockRestore?.();
});

describe("parseTarget", () => {
  test("scoped package", () => {
    expect(parseTarget("@eslint/js@9.39.4")).toEqual({ name: "@eslint/js", version: "9.39.4" });
  });

  test("unscoped package", () => {
    expect(parseTarget("lodash@4.18.1")).toEqual({ name: "lodash", version: "4.18.1" });
  });

  test("invalid", () => {
    expect(parseTarget("nover")).toBeNull();
  });
});

describe("isVettedForFreshRelease", () => {
  test("provenance alone counts as vetted", () => {
    expect(
      isVettedForFreshRelease({
        hasProvenance: true,
        hasSignatures: true,
        hasStagedPublish: false,
        hasTrustedPublisher: false,
      }),
    ).toBe(true);
  });

  test("signatures alone are not vetted", () => {
    expect(
      isVettedForFreshRelease({
        hasProvenance: false,
        hasSignatures: true,
        hasStagedPublish: false,
        hasTrustedPublisher: false,
      }),
    ).toBe(false);
  });

  test("staged publish counts as vetted", () => {
    expect(
      isVettedForFreshRelease({
        hasProvenance: false,
        hasSignatures: true,
        hasStagedPublish: true,
        hasTrustedPublisher: false,
      }),
    ).toBe(true);
  });
});

describe("decideAutoApplyUpdate", () => {
  const policy = { minimumReleaseAge: 2880 };

  test("blocks fresh signed-only release", () => {
    const trust = trustMetaFromManifest({
      dist: { signatures: [{}] },
      publishedAt: new Date().toISOString(),
    });
    const decision = decideAutoApplyUpdate(trust, 30, policy);
    expect(decision.allow).toBe(false);
    expect(decision.reason).toContain("untrusted tier needs 72h: no provenance");
  });

  test("a fresh provenanced release still waits for its tier", () => {
    const trust = trustMetaFromManifest({
      dist: { attestations: { provenance: {} }, signatures: [{}] },
      _npmUser: { trustedPublisher: { id: "github" } },
      publishedAt: new Date().toISOString(),
    });
    const decision = decideAutoApplyUpdate(trust, 30, { minimumReleaseAge: 60 });
    expect(decision.allow).toBe(false);
    expect(decision.tier).toBe("normal");
    expect(decideAutoApplyUpdate(trust, 13 * 60, { minimumReleaseAge: 60 }).allow).toBe(true);
  });

  test("allows aged signed-only release", () => {
    const trust = trustMetaFromManifest({
      dist: { signatures: [{}] },
    });
    const decision = decideAutoApplyUpdate(trust, 5000, policy);
    expect(decision.allow).toBe(true);
  });

  test("blocks release with no trust evidence", () => {
    const trust = trustMetaFromManifest({});
    expect(isRegistrySigned(trust!)).toBe(false);
    const decision = decideAutoApplyUpdate(trust, 5000, policy);
    expect(decision.allow).toBe(false);
  });
});

describe("filterDepsByReleasePolicy fetch deduplication", () => {
  test("fetches registry metadata only once per package instead of twice", async () => {
    let fetchCount = 0;
    const oldTime = new Date(Date.now() - 100 * 60 * 60_000).toISOString();
    spyOn(globalThis, "fetch").mockImplementation((async () => {
      fetchCount += 1;
      return new Response(
        JSON.stringify({
          versions: { "1.2.3": { dist: { signatures: [{}] } } },
          time: { "1.2.3": oldTime },
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch);

    const r1 = await filterDepsByReleasePolicy(["example-pkg@1.2.3"], { minimumReleaseAge: 2880 });
    expect(r1.allowed).toEqual(["example-pkg@1.2.3"]);
    expect(fetchCount).toBe(1);

    // Second pass hits the in-memory cache (0 additional fetches).
    const r2 = await filterDepsByReleasePolicy(["example-pkg@1.2.3"], { minimumReleaseAge: 2880 });
    expect(r2.allowed).toEqual(["example-pkg@1.2.3"]);
    expect(fetchCount).toBe(1);
  });
});

describe("classifyRelease tiers", () => {
  const vetted = {
    hasProvenance: true,
    hasSignatures: true,
    hasStagedPublish: false,
    hasTrustedPublisher: true,
  };
  const signedOnly = { ...vetted, hasProvenance: false, hasTrustedPublisher: false };
  const gh = { name: "GitHub Actions", trustedPublisher: { id: "github", oidcConfigId: "cfg-1" } };
  const shape = (over: Record<string, unknown> = {}) =>
    releaseShapeFromManifest({
      _npmUser: gh,
      dist: { fileCount: 100, unpackedSize: 1_000_000 },
      dependencies: { a: "^1" },
      scripts: {},
      ...over,
    });

  test("small: vetted, same publisher, same shape", () => {
    const r = classifyRelease(
      {
        version: "1.2.4",
        trust: vetted,
        shape: shape({ dist: { fileCount: 101, unpackedSize: 1_010_000 } }),
      },
      { version: "1.2.3", trust: vetted, shape: shape() },
    );
    expect(r).toEqual({ tier: "small", reasons: [] });
  });

  test("normal: new dependency or size jump", () => {
    const newDep = classifyRelease(
      { version: "1.3.0", trust: vetted, shape: shape({ dependencies: { a: "^1", b: "^2" } }) },
      { version: "1.2.3", trust: vetted, shape: shape() },
    );
    expect(newDep.tier).toBe("normal");
    expect(newDep.reasons.join()).toContain("new dependency: b");

    const grew = classifyRelease(
      {
        version: "1.2.4",
        trust: vetted,
        shape: shape({ dist: { fileCount: 100, unpackedSize: 1_500_000 } }),
      },
      { version: "1.2.3", trust: vetted, shape: shape() },
    );
    expect(grew.tier).toBe("normal");
  });

  test("normal when the installed version is unknown", () => {
    expect(classifyRelease({ version: "1.2.4", trust: vetted, shape: shape() }, null).tier).toBe(
      "normal",
    );
  });

  test("untrusted: no provenance, provenance lost, publisher change, install script", () => {
    expect(
      classifyRelease(
        { version: "1.2.4", trust: signedOnly, shape: shape() },
        { version: "1.2.3", trust: vetted, shape: shape() },
      ).reasons,
    ).toContain("provenance lost since installed version");

    const otherPublisher = classifyRelease(
      { version: "1.2.4", trust: vetted, shape: shape({ _npmUser: { name: "someone-new" } }) },
      { version: "1.2.3", trust: vetted, shape: shape() },
    );
    expect(otherPublisher.tier).toBe("untrusted");

    const script = classifyRelease(
      { version: "1.2.4", trust: vetted, shape: shape({ scripts: { postinstall: "node x.js" } }) },
      { version: "1.2.3", trust: vetted, shape: shape() },
    );
    expect(script.tier).toBe("untrusted");
    expect(script.reasons.join()).toContain("postinstall");
  });

  test("tier cooldowns: 3h small, 12h normal, 72h untrusted, never below the floor", () => {
    const policy = { minimumReleaseAge: 60 };
    const small = { tier: "small" as const, reasons: [] };
    expect(decideAutoApplyUpdate(vetted, 2 * 60, policy, small).allow).toBe(false);
    expect(decideAutoApplyUpdate(vetted, 3 * 60, policy, small).allow).toBe(true);
    const untrusted = { tier: "untrusted" as const, reasons: ["no provenance"] };
    expect(decideAutoApplyUpdate(signedOnly, 71 * 60, policy, untrusted).allow).toBe(false);
    expect(decideAutoApplyUpdate(signedOnly, 72 * 60, policy, untrusted).allow).toBe(true);
    expect(decideAutoApplyUpdate(vetted, 3 * 60, { minimumReleaseAge: 2880 }, small).allow).toBe(
      false,
    );
  });
});

describe("filterDepsByReleasePolicy uses the installed version", () => {
  test("small same-shape bump passes after 3h; one fetch covers both versions", async () => {
    let fetchCount = 0;
    const gh = {
      name: "GitHub Actions",
      trustedPublisher: { id: "github", oidcConfigId: "cfg-1" },
    };
    const v = {
      _npmUser: gh,
      dist: {
        attestations: { provenance: {} },
        signatures: [{}],
        fileCount: 10,
        unpackedSize: 50_000,
      },
      dependencies: {},
    };
    spyOn(globalThis, "fetch").mockImplementation((async () => {
      fetchCount += 1;
      return new Response(
        JSON.stringify({
          versions: { "2.0.0": v, "2.0.1": v },
          time: {
            "2.0.0": new Date(Date.now() - 30 * 24 * 60 * 60_000).toISOString(),
            "2.0.1": new Date(Date.now() - 4 * 60 * 60_000).toISOString(),
          },
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch);

    const r = await filterDepsByReleasePolicy(
      ["pkg@2.0.1"],
      { minimumReleaseAge: 180 },
      new Set(),
      { pkg: "2.0.0" },
    );
    expect(r.allowed).toEqual(["pkg@2.0.1"]);
    expect(fetchCount).toBe(1);

    resetDepsMetaCache();
    const unknown = await filterDepsByReleasePolicy(["pkg@2.0.1"], { minimumReleaseAge: 180 });
    expect(unknown.blocked[0]?.reason).toContain("normal tier");
  });
});
