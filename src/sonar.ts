import { id, safe } from "./state.js";
import { gateStatus, requireFact, type Finding } from "./verify.js";

export class Transient extends Error {}

export async function response(r: Response): Promise<any> {
  if (r.status === 429 || r.status >= 500) throw new Transient("Service unavailable (HTTP " + r.status + ")");
  requireFact(r.ok, "HTTP " + r.status);
  return r.json();
}

type SonarIssue = {
  key: string;
  rule: string;
  component: string;
  line?: number;
  message?: string;
  type: string;
  severity: string;
  status: string;
};

const SOURCE_FILE = /^[\w/-]+(?:[.-][\w-]+)*\.(?:m?js|cjs)$/;
const NOT_SOURCE = /(^|\/)(tests?|node_modules|__tests__|dist|config|coverage|vendor)(\/|$)|\.(test|spec|config)\./i;

export function sonar(project: string, request: typeof fetch = fetch) {
  const host = process.env["SONAR_HOST_URL"] ?? "https://sonarcloud.io";
  const token = process.env["SONAR_TOKEN"];
  const headers: Record<string, string> = token !== undefined && token.length > 0 ? { Authorization: "Bearer " + token } : {};
  const get = async (path: string, params: Record<string, string>): Promise<any> =>
    response(
      await request(host + "/api/" + path + "?" + new URLSearchParams(params).toString(), {
        signal: AbortSignal.timeout(20_000),
        headers,
      }),
    );
  return {
    /** Open issues of the project, restricted to tracked JavaScript sources (not tests/config). */
    async scan(exclude: string[]): Promise<Finding[]> {
      const list: Finding[] = [];
      for (let p = 1; ; p++) {
        const data = (await get("issues/search", {
          componentKeys: project,
          resolved: "false",
          types: "BUG,VULNERABILITY,CODE_SMELL",
          ps: "100",
          p: String(p),
        })) as { issues: SonarIssue[]; paging?: { total?: number }; total?: number };
        for (const i of data.issues) {
          if (exclude.includes(i.key)) continue;
          if (!i.component.startsWith(project + ":")) continue;
          const file = i.component.slice(project.length + 1);
          if (!SOURCE_FILE.test(file) || NOT_SOURCE.test(file)) continue;
          const issue_key = id(i.key);
          list.push({
            issue_key,
            file,
            rule: i.rule,
            component: i.component,
            line: i.line ?? 1,
            message: String(i.message ?? "").slice(0, 500),
            type: i.type,
            severity: i.severity,
            status: i.status,
            issue_url: host + "/project/issues?" + new URLSearchParams({ id: project, open: issue_key }).toString(),
          });
        }
        if (data.issues.length === 0 || p * 100 >= (data.paging?.total ?? data.total ?? 0)) break;
      }
      safe(list);
      return list;
    },
    async gate(pr: number): Promise<string | null> {
      return gateStatus(await get("qualitygates/project_status", { projectKey: project, pullRequest: String(pr) }));
    },
    /** The current status of the exact issue key (OPEN, RESOLVED, CLOSED, ...), or null when absent. */
    async issue(key: string): Promise<string | null> {
      const data = (await get("issues/search", { issues: id(key) })) as { issues: SonarIssue[] };
      return data.issues.find((i) => i.key === key)?.status ?? null;
    },
    /** The latest analysis of main: its revision and a link to the activity page. */
    async analysis(): Promise<{ sha: string; url: string } | null> {
      const data = (await get("project_analyses/search", { project, branch: "main", ps: "1" })) as {
        analyses?: { key: string; revision?: string }[];
      };
      const a = data.analyses?.[0];
      if (a?.revision === undefined) return null;
      return { sha: String(a.revision), url: host + "/project/activity?" + new URLSearchParams({ id: project, selected: a.key }).toString() };
    },
  };
}

export type Sonar = ReturnType<typeof sonar>;
