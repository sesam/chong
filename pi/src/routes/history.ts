import { generateCoaching } from "../coaching";
import { config } from "../config";
import { dao } from "../db";
import { git } from "../git";
import { jsonErr } from "../util";

export async function listHistory(params: URLSearchParams): Promise<Response> {
  const repo = params.get("repo");
  const author = params.get("author") ?? undefined;
  const rawLimit = Number(params.get("limit") ?? "50");
  const limit = Number.isFinite(rawLimit) ? Math.min(200, Math.max(1, Math.floor(rawLimit))) : 50;
  if (!repo) return jsonErr(400, "repo query param required");

  let commits: Awaited<ReturnType<typeof git.log>>;
  try {
    commits = await git.log(repo, { limit, author });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg.startsWith("invalid repo name:")) return jsonErr(400, msg);
    throw e;
  }
  return Response.json(
    commits.map((cmt) => ({
      sha: cmt.sha,
      repo,
      author: cmt.email || cmt.author,
      message: cmt.subject,
      cl_id: dao.getCLBySha(cmt.sha)?.id ?? null,
      date: cmt.date,
    })),
  );
}

export async function showCommit(sha: string, params: URLSearchParams): Promise<Response> {
  const repo = params.get("repo");
  if (!repo) return jsonErr(400, "repo query param required");

  let data: Awaited<ReturnType<typeof git.show>>;
  try {
    data = await git.show(repo, sha);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg.startsWith("invalid repo name:") || msg.startsWith("invalid commit sha:")) {
      return jsonErr(400, msg);
    }
    if (msg.startsWith("repo not found:")) return jsonErr(404, msg);
    throw e;
  }

  let coaching: string | null = null;
  if (config.anthropicApiKey) {
    // Key by repo + canonical full SHA so `main`/`HEAD`/short SHAs never return stale or cross-repo cache entries.
    const cacheKey = `${repo}:${data.sha}`;
    coaching = dao.getCoaching(cacheKey);
    if (!coaching) {
      try {
        coaching = await generateCoaching(config.anthropicApiKey, {
          sha: data.sha,
          repo,
          message: data.message,
          diff: data.diff,
        });
        dao.putCoaching(cacheKey, repo, coaching);
      } catch (e) {
        // Coaching is best-effort; failure shouldn't break show.
        console.error("coaching failed:", (e as Error).message);
      }
    }
  }

  return Response.json({
    commit: {
      sha: data.sha,
      repo,
      author: data.email || data.author,
      message: data.message,
      cl_id: dao.getCLBySha(data.sha)?.id ?? null,
      date: data.date,
    },
    diff: data.diff,
    coaching,
  });
}
