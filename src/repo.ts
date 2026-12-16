import { existsSync } from "node:fs";
import { join } from "node:path";
import { git } from "./git";

export async function defaultRepo(): Promise<string> {
  try {
    const main = await git.mainWorktree();
    const cfgPath = join(main, ".chong", "config.json");
    if (existsSync(cfgPath)) {
      const cfg = JSON.parse(await Bun.file(cfgPath).text()) as { repo?: string };
      if (cfg.repo) return cfg.repo;
    }
  } catch {
    // not in a git repo / no config
  }

  try {
    const url = await git.remoteUrl();
    let repoPath = "";
    if (url.startsWith("http://") || url.startsWith("https://")) {
      repoPath = url.replace(/^https?:\/\/[^/]+\//, "").replace(/\.git$/, "");
    } else if (url.startsWith("ssh://")) {
      repoPath = url.replace(/^ssh:\/\/[^/]+\//, "").replace(/\.git$/, "");
    } else if (url.startsWith("git@")) {
      repoPath = url.replace(/^git@[^:]+:/, "").replace(/\.git$/, "");
    }
    // Strip chong-pi's `/repos/<name>.git` prefix so `defaultRepo()` matches its repo grammar.
    if (repoPath.startsWith("repos/") && !repoPath.slice("repos/".length).includes("/")) {
      return repoPath.slice("repos/".length);
    }
    return repoPath;
  } catch {
    // no remote
  }
  return "";
}
