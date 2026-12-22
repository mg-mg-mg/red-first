import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { response } from "./sonar.js";
import { requireFact, sha } from "./verify.js";
import type { Case } from "./state.js";

export type Change = { status: string; file: string };

/** Fixed search path for the git process (no user-writable directories). */
export const GIT_PATH = "/usr/local/bin:/usr/bin:/bin";
/** Absolute git binary; never resolved through PATH. */
export const GIT_BIN = "/usr/bin/git";

/** A disposable checkout of the target repository, driven through the git CLI. */
export function checkout(dir: string, origin: string, token = "") {
  mkdirSync(dir, { recursive: true });
  function git(...args: string[]): string {
    const auth =
      token.length > 0 && ["fetch", "push", "ls-remote"].includes(args[0] ?? "")
        ? {
            GIT_CONFIG_COUNT: "1",
            GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
            GIT_CONFIG_VALUE_0: "Authorization: Basic " + Buffer.from("x-access-token:" + token).toString("base64"),
          }
        : {};
    return execFileSync(
      GIT_BIN,
      [
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "user.name=Red First",
        "-c",
        "user.email=bot@users.noreply.github.com",
        ...args,
      ],
      {
        cwd: dir,
        encoding: "utf8",
        stdio: "pipe",
        env: { PATH: "/usr/local/bin:/usr/bin:/bin", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", ...auth },
      },
    ).trimEnd();
  }
  if (!existsSync(join(dir, ".git"))) git("init", "-q", "-b", "main");
  const clean = (): void => requireFact(git("status", "--porcelain", "--ignored") === "", "Dirty target");
  const main = (): string => {
    git("fetch", "--no-tags", origin, "refs/heads/main");
    return git("rev-parse", "FETCH_HEAD");
  };
  const known = (rev: string): boolean => {
    try {
      git("rev-parse", "--verify", "--quiet", rev + "^{commit}");
      return true;
    } catch {
      return false;
    }
  };
  const remote = (branch: string): string | null => git("ls-remote", origin, "refs/heads/" + branch).split("\t")[0] || null;
  return {
    dir,
    git,
    clean,
    main,
    remote,
    head: (): string => git("rev-parse", "HEAD"),
    exists: (path: string): boolean => existsSync(join(dir, path)),
    read: (path: string): string => readFileSync(join(dir, path), "utf8"),
    bytes: (path: string): Buffer => readFileSync(join(dir, path)),
    /** Local changes as "status path" rows (`git status --porcelain -z`). */
    changes(): Change[] {
      const raw = git("status", "--porcelain", "-z", "--untracked-files=all").split("\0");
      const out: Change[] = [];
      for (const entry of raw) {
        if (entry.length < 4) continue;
        out.push({ status: entry.slice(0, 2).trim(), file: entry.slice(3) });
      }
      return out;
    },
    /** Discard uncommitted edits and untracked files, returning to HEAD. */
    reset(): void {
      git("checkout", "--", ".");
      git("clean", "-fd");
    },
    /** After a restart: put the local branch back at its pushed remote tip, if it was pushed. */
    restore(branch: string): boolean {
      const tips = remote(branch);
      if (tips === null) return false;
      git("fetch", "--no-tags", origin, "refs/heads/" + branch);
      git("checkout", "-q", "-B", branch, "FETCH_HEAD");
      return true;
    },
    /** After a restart when the branch was never pushed: create it again at the pinned base revision. */
    reopen(branch: string, base: string): void {
      requireFact(sha(base), "Invalid base revision");
      requireFact(remote(branch) === null, "Existing target branch");
      if (!known(base)) git("fetch", "--no-tags", origin, "refs/heads/main");
      if (!known(base)) git("fetch", "--no-tags", origin, base);
      requireFact(known(base), "Pinned base revision is not fetchable");
      git("checkout", "-q", "-B", branch, base);
    },
    ensureBranch(branch: string, base: string): void {
      clean();
      requireFact(remote(branch) === null, "Existing target branch");
      requireFact(sha(base), "Invalid base revision");
      git("checkout", "-B", branch, base);
    },
    commitAll(message: string): string {
      git("add", "-A");
      git("commit", "--no-verify", "-q", "-m", message);
      return git("rev-parse", "HEAD");
    },
    /** Raw diff rows between two commits (no renames), each with its status letter. */
    changed(base: string, head: string): Change[] {
      requireFact(sha(base) && sha(head), "Invalid revision");
      const raw = git("diff", "--raw", "--no-renames", "-z", base, head, "--").split("\0");
      const out: Change[] = [];
      for (let i = 0; i + 1 < raw.length; i += 2) {
        const meta = raw[i] ?? "";
        const file = raw[i + 1] ?? "";
        out.push({ status: meta.slice(-1), file });
      }
      return out;
    },
    push(branch: string, commit: string): void {
      requireFact(sha(commit), "Invalid commit");
      if (remote(branch) === commit) return;
      git("push", origin, commit + ":refs/heads/" + branch);
    },
    includes(descendant: string, ancestor: string): boolean {
      if (!sha(descendant) || !sha(ancestor)) return false;
      try {
        git("merge-base", "--is-ancestor", ancestor, descendant);
        return true;
      } catch {
        return false;
      }
    },
  };
}

export type Target = ReturnType<typeof checkout>;

export type Pull = { pr_number: number; pr_url: string; head_sha: string; base_sha: string; merged: string | null };

type RawPull = {
  number: number;
  html_url: string;
  state: string;
  merged_at: string | null;
  merge_commit_sha: string | null;
  mergeable: boolean | null;
  body: string | null;
  base: { ref: string; sha: string; repo: { full_name: string } };
  head: { ref: string; sha: string; repo: { full_name: string } | null };
};

/** The target repository's pull-request and check-run API. Merges never bypass branch protection. */
export function github(repo: string, token: string, request: typeof fetch = fetch) {
  const api = async (path: string, method = "GET", body?: object): Promise<any> =>
    response(
      await request("https://api.github.com/repos/" + repo + path, {
        method,
        headers: { Authorization: "Bearer " + token, Accept: "application/vnd.github+json" },
        signal: AbortSignal.timeout(20_000),
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
    );
  const marker = (c: Case): string => "<!-- red-first " + c.run_id + " " + c.issue_key + " -->";
  const checkName = (): string => process.env["SONAR_CHECK_NAME"] ?? "SonarCloud Code Analysis";
  function parse(c: Case, p: RawPull): Pull {
    requireFact(
      p.base.repo.full_name === repo &&
        p.head.repo?.full_name === repo &&
        p.head.ref === c.branch &&
        p.base.ref === "main" &&
        typeof p.body === "string" &&
        p.body.includes(marker(c)) &&
        p.head.sha === c.evidence.fix_sha &&
        (p.state === "open" || p.merged_at !== null) &&
        p.mergeable !== false,
      "Foreign, stale or closed PR",
    );
    return {
      pr_number: Number(p.number),
      pr_url: String(p.html_url),
      head_sha: String(p.head.sha),
      base_sha: String(p.base.sha),
      merged: p.merged_at !== null ? String(p.merge_commit_sha) : null,
    };
  }
  return {
    marker,
    async find(c: Case): Promise<Pull | null> {
      const owner = repo.split("/")[0] ?? "";
      const all = (await api("/pulls?" + new URLSearchParams({ head: owner + ":" + c.branch, base: "main", state: "all" }))) as RawPull[];
      // Only a pull request carrying this run's ownership marker belongs to this investigation.
      // A closed PR left on the same branch name by an earlier run is not this run's evidence
      // and must not block a fresh attempt; a closed PR of this run is still rejected by parse().
      const list = all.filter((p) => typeof p.body === "string" && p.body.includes(marker(c)));
      requireFact(list.length <= 1, "Ambiguous PR");
      const only = list[0];
      return only !== undefined ? parse(c, only) : null;
    },
    async create(c: Case): Promise<Pull> {
      const body = marker(c) + "\n\nRepairs " + c.issue_url + "\nFrozen regression test SHA-256: " + String(c.evidence.test_sha256);
      return parse(
        c,
        (await api("/pulls", "POST", { head: c.branch, base: "main", title: "Red-First repair " + c.issue_key, body })) as RawPull,
      );
    },
    async head(c: Case): Promise<Pull> {
      requireFact(c.evidence.pr_number !== null, "No PR number");
      return parse(c, (await api("/pulls/" + String(c.evidence.pr_number))) as RawPull);
    },
    /** Result of the required SonarQube check run on an exact commit. */
    async check(head: string): Promise<{ check: string | null; url: string | null }> {
      const data = (await api("/commits/" + head + "/check-runs?" + new URLSearchParams({ check_name: checkName() }))) as {
        check_runs?: {
          name: string;
          head_sha: string;
          status: string;
          conclusion: string | null;
          html_url?: string;
          app?: { slug?: string } | null;
        }[];
      };
      const appSlug = process.env["SONAR_CHECK_APP"] ?? "sonarqubecloud";
      const runs = (data.check_runs ?? []).filter((x) => x.name === checkName() && x.head_sha === head && x.app?.slug === appSlug);
      const run = runs.length === 1 ? runs[0] : undefined;
      return {
        check: run?.status === "completed" ? String(run.conclusion) : null,
        url: run?.html_url !== undefined ? String(run.html_url) : null,
      };
    },
    async merge(c: Case): Promise<string> {
      requireFact(c.evidence.pr_number !== null && sha(c.evidence.head_sha), "PR is not ready to merge");
      const result = (await api("/pulls/" + String(c.evidence.pr_number) + "/merge", "PUT", {
        sha: c.evidence.head_sha,
        merge_method: "merge",
      })) as { merged?: boolean; sha?: string };
      requireFact(result.merged === true && sha(result.sha), "Merge refused");
      return String(result.sha);
    },
  };
}

export type GitHub = ReturnType<typeof github>;
