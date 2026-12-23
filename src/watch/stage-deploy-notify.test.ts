import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  DISCORD_NOTIFY_REPO_PATH,
  notifyDiscordStage,
  resolveDiscordNotifyToken,
} from "./stage-deploy";

const dirs: string[] = [];
function tempHome(): string {
  const d = mkdtempSync(path.join(tmpdir(), "chong-notify-test-"));
  dirs.push(d);
  return d;
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("resolveDiscordNotifyToken & notifyDiscordStage", () => {
  test("auto-fetches token from akk env chong and caches it at ~/.chong/notify-token", async () => {
    const homeDir = tempHome();
    let akkCalls = 0;
    const tok1 = await resolveDiscordNotifyToken({
      env: {},
      homeDir,
      fetchFromAkk: async () => {
        akkCalls += 1;
        return "tok_from_akk_123456";
      },
    });
    expect(tok1).toBe("tok_from_akk_123456");
    expect(akkCalls).toBe(1);
    expect(readFileSync(path.join(homeDir, ".chong", "notify-token"), "utf8").trim()).toBe(
      "tok_from_akk_123456",
    );

    // Second call hits the cached file without calling akk again.
    const tok2 = await resolveDiscordNotifyToken({
      env: {},
      homeDir,
      fetchFromAkk: async () => {
        akkCalls += 1;
        return "should_not_run";
      },
    });
    expect(tok2).toBe("tok_from_akk_123456");
    expect(akkCalls).toBe(1);
  });

  test("mints token from DISCORD_MINT_SEED when akk is unavailable and caches it", async () => {
    const homeDir = tempHome();
    const seenUrls: string[] = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      seenUrls.push(String(url));
      const body = JSON.parse(String(init?.body || "{}"));
      expect(body.repoPath).toBe(DISCORD_NOTIFY_REPO_PATH);
      expect(body.mintProof).toMatch(/^[0-9a-f]{64}$/);
      return new Response(JSON.stringify({ repoPath: body.repoPath, token: "minted_tok_999" }), {
        status: 200,
      });
    }) as typeof fetch;

    const tok = await resolveDiscordNotifyToken({
      env: { DISCORD_MINT_SEED: "super-secret-seed" },
      homeDir,
      fetchFromAkk: async () => "",
      fetchImpl,
    });
    expect(tok).toBe("minted_tok_999");
    expect(seenUrls[0]).toMatch(/\/mint$/);
    expect(readFileSync(path.join(homeDir, ".chong", "notify-token"), "utf8").trim()).toBe(
      "minted_tok_999",
    );
  });

  test("always identifies repoPath, source, and chong User-Agent even when unauthenticated", async () => {
    const homeDir = tempHome();
    let sentBody: Record<string, unknown> = {};
    let sentUa = "";
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      sentBody = JSON.parse(String(init?.body || "{}"));
      sentUa = String((init?.headers as Record<string, string>)?.["User-Agent"] || "");
      return new Response("ok", { status: 200 });
    }) as typeof fetch;

    const ok = await notifyDiscordStage("test message", {
      env: {},
      homeDir,
      fetchFromAkk: async () => "",
      fetchImpl,
    });
    expect(ok).toBe(true);
    expect(sentBody.repoPath).toBe(DISCORD_NOTIFY_REPO_PATH);
    expect(String(sentBody.source)).toMatch(/^chong\/stage-deploy@/);
    expect("token" in sentBody).toBe(false);
    expect(sentUa).toMatch(/^chong \(Bun\//);
  });
});
