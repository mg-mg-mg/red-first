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

/** Read the two-space-indented YAML diagnostic block that starts after a result line. */
function readBlock(lines: string[], from: number): { fields: Record<string, string>; next: number } {
  const fields: Record<string, string> = {};
  let key = "";
  let j = from;
  while (j < lines.length) {
    const body = lines[j] ?? "";
    if (body === "  ...") {
      j += 1;
      break;
    }
    if (body.startsWith("    ") && key !== "") {
      fields[key] = (fields[key] ?? "") + body.slice(4) + "\n";
      j += 1;
      continue;
    }
    const m = /^ {2}([\w-]+): ?(.*)$/.exec(body);
    if (m !== null) {
      key = m[1] ?? "";
      const value = m[2] ?? "";
      fields[key] = value === "|-" || value === "|" ? "" : value;
    }
    j += 1;
  }
  return { fields, next: j };
}

function applyFields(result: Result, fields: Record<string, string>): void {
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

/** Parse the stdout of `node --test` (TAP reporter). */
export function parseTap(stdout: string): TapSummary {
  const lines = stdout.split(/\r?\n/);
  const tests: Result[] = [];
  let total = 0;
  let pass = 0;
  let fail = 0;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    const footer = /^# (tests|pass|fail|cancelled|skipped) (\d+)$/.exec(line);
    if (footer !== null) {
      const n = Number(footer[2]);
      if (footer[1] === "tests") total = n;
      else if (footer[1] === "pass") pass = n;
      else if (footer[1] === "fail") fail = n;
      i += 1;
      continue;
    }
    const top = /^(not )?ok \d+ - (.*)$/.exec(line);
    if (top !== null) {
      let name = top[2] ?? "";
      let skipped = false;
      const directive = / # (SKIP|TODO)(?: |$)/.exec(name);
      if (directive?.index !== undefined) {
        skipped = true;
        name = name.slice(0, directive.index);
      }
      const result: Result = { name: name.trim(), pass: top[1] === undefined };
      if (skipped) result.skipped = true;
      i += 1;
      if ((lines[i] ?? "") === "  ---") {
        const block = readBlock(lines, i + 1);
        applyFields(result, block.fields);
        i = block.next;
      }
      tests.push(result);
      continue;
    }
    i += 1;
  }
  if (total === 0) total = tests.length;
  if (pass === 0 && fail === 0) {
    pass = tests.filter((t) => t.pass && t.skipped !== true).length;
    fail = tests.filter((t) => !t.pass).length;
  }
  return { tests, total, pass, fail };
}
