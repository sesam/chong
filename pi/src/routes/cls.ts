import { dao } from "../db";
import { git } from "../git";
import type { AuthCtx } from "../types";
import { jsonErr, slugify } from "../util";

export async function createCL(
  auth: AuthCtx,
  body: { title?: string; repo?: string },
): Promise<Response> {
  if (!body.title || !body.repo) return jsonErr(400, "title and repo required");
  try {
    await git.ensureRepo(body.repo);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg.startsWith("invalid repo name:")) return jsonErr(400, msg);
    throw e;
  }

  const id = dao.nextCLId();
  const idLower = id.toLowerCase().replace(/^cl-?/, "");
  const slug = slugify(body.title);
  const userSlug = auth.user.replace(/[^a-zA-Z0-9._-]/g, "-");
  const branch = `chong/${userSlug}/${idLower}-${slug}`;

  dao.insertCL({
    id,
    title: body.title,
    repo: body.repo,
    branch,
    author: auth.user,
    status: "DRAFT",
  });
  return Response.json(dao.getCL(id));
}

export function listCLs(auth: AuthCtx, params: URLSearchParams): Response {
  const status = params.get("status") ?? undefined;
  const author = params.get("author") ?? auth.user;
  const repo = params.get("repo") ?? undefined;
  return Response.json(dao.listCLs({ author, status, repo }));
}

export function getCL(id: string): Response {
  const cl = dao.getCL(id);
  if (!cl) return jsonErr(404, "not found");
  return Response.json(cl);
}

export function deleteCL(auth: AuthCtx, id: string): Response {
  const cl = dao.getCL(id);
  if (!cl) return jsonErr(404, "not found");
  if (cl.author !== auth.user) return jsonErr(403, "not your CL");
  if (cl.status === "LIVE" || cl.status === "BUILDING") {
    return jsonErr(409, `cannot abandon CL in ${cl.status} state`);
  }
  dao.abandonCL(id);
  return Response.json({ ok: true });
}

export function uploadCL(auth: AuthCtx, id: string, body: { sha?: string }): Response {
  const cl = dao.getCL(id);
  if (!cl) return jsonErr(404, "not found");
  if (cl.author !== auth.user) return jsonErr(403, "not your CL");
  if (cl.status !== "DRAFT" && cl.status !== "BUILD_ERROR") {
    return jsonErr(409, `cannot upload CL in ${cl.status} state`);
  }
  if (!body.sha || !/^[0-9a-f]{40}$/i.test(body.sha)) {
    return jsonErr(400, "valid 40-char hex sha required");
  }
  const sha = body.sha;
  // Transition to BUILDING synchronously before returning the stream so concurrent uploads get 409.
  dao.updateCL(cl.id, { status: "BUILDING", sha });

  let closed = false;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const enc = new TextEncoder();
      const send = (event: string, data: string): void => {
        if (closed) return;
        const lines = data.split(/\r?\n/).map((l) => `data: ${l}`);
        try {
          controller.enqueue(enc.encode(`event: ${event}\n${lines.join("\n")}\n\n`));
        } catch {
          closed = true;
        }
      };
      try {
        send("step", `received ${sha.slice(0, 7)} on ${cl.branch}`);

        send("step", "merging to main…");
        const newSha = await git.squashMerge(cl.repo, cl.branch, {
          title: cl.title,
          author: cl.author,
          email: cl.author.includes("@") ? cl.author : `${cl.author}@local`,
          expectedSha: sha,
        });
        dao.updateCL(cl.id, { status: "LIVE", sha: newSha });
        send("done", `merged ${newSha.slice(0, 7)}`);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        dao.updateCL(cl.id, { status: "BUILD_ERROR" });
        send("error", msg);
      } finally {
        if (!closed) {
          closed = true;
          try {
            controller.close();
          } catch {
            /* stream already closed/cancelled */
          }
        }
      }
    },
    cancel() {
      closed = true;
    },
  });

  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    },
  });
}
