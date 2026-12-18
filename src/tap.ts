import type { Result } from "./verify.js";

export type TapSummary = { tests: Result[]; total: number; pass: number; fail: number };

function scalar(raw: string): unknown {
  const t = raw.trim();
  if (t.startsWith("'") && t.endsWith("'") && t.length >= 2) return t.slice(1, -1).replace(/''/g, "'");
  if (t.startsWith('"') && t.endsWith('"') && t.length >= 2) {
    try {
      return JSON.parse(t);
    } catch {
      return t.slice(1, -1);
    }
  }
  if (t === "true") return true;
  if (t === "false") return false;
  if (t === "null") return null;
  if (/^-?\d+(?:\.\d+)?$/.test(t)) return Number(t);
  return t;
}

/** Parse the stdout of `node --test` (TAP reporter). */
export function parseTap(stdout: string): TapSummary {
  const lines = stdout.split(/\r?\n/);
  const tests: Result[] = [];
  let total = 0;
  let pass = 0;
  let fail = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const footer = /^# (tests|pass|fail|cancelled|skipped) (\d+)$/.exec(line);
    if (footer) {
      const n = Number(footer[2]);
      if (footer[1] === "tests") total = n;
      else if (footer[1] === "pass") pass = n;
      else if (footer[1] === "fail") fail = n;
      continue;
    }
    const top = /^(not )?ok \d+ - (.+?)(?: # (SKIP|TODO)\b.*)?$/.exec(line);
    if (!top) continue;
    const result: Result = { name: (top[2] ?? "").replace(/\s+#.*$/, "").trim(), pass: top[1] === undefined };
    if (top[3] === "SKIP" || top[3] === "TODO") result.skipped = true;
    // The YAML diagnostic block that follows at a two-space indent.
    if ((lines[i + 1] ?? "") === "  ---") {
      const fields: Record<string, string> = {};
      let key = "";
      for (let j = i + 2; j < lines.length; j++) {
        const body = lines[j] ?? "";
        if (body === "  ...") {
          i = j;
          break;
        }
        if (body.startsWith("    ") && key !== "") {
          fields[key] = (fields[key] ?? "") + body.slice(4) + "\n";
          continue;
        }
        const m = /^  ([\w-]+): ?(.*)$/.exec(body);
        if (!m) continue;
        key = m[1] ?? "";
        const value = m[2] ?? "";
        fields[key] = value === "|-" || value === "|" ? "" : value;
      }
      const codeVal = fields["code"] === undefined ? "" : String(scalar(fields["code"]));
      if (codeVal !== "" && codeVal !== "ERR_TEST_FAILURE") result.code = codeVal;
      const operator = fields["operator"];
      if (operator !== undefined) result.operator = String(scalar(operator));
      if (fields["expected"] !== undefined) result.expected = scalar(fields["expected"]);
      if (fields["actual"] !== undefined) result.actual = scalar(fields["actual"]);
      if (fields["stack"] !== undefined) {
        const first = fields["stack"].split("\n").find((l) => l.trim().length > 0);
        if (first !== undefined) result.frame = first.trim();
      }
    }
    tests.push(result);
  }
  if (total === 0) total = tests.length;
  if (pass === 0 && fail === 0) {
    pass = tests.filter((t) => t.pass && t.skipped !== true).length;
    fail = tests.filter((t) => !t.pass).length;
  }
  return { tests, total, pass, fail };
}
