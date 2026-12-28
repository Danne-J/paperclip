import { describe, expect, it } from "vitest";
import { evaluateDoneEvidence, parseAcceptanceCriteria, parseDoneEvidence } from "./done-gate.js";

const now = new Date("2026-12-28T10:00:00Z");
const createdAt = new Date("2026-12-20T00:00:00Z");
const entry = (n: number, over: Partial<Record<"command" | "environment" | "sha" | "at" | "output", string>> = {}) => {
  const v = { command: "`curl -si https://demo/v1/me`", environment: "demo", sha: "1d5bb538", at: "2026-12-28T09:14:00Z", output: "HTTP/2 401", ...over };
  return `## ${n}. text\n\n- Command: ${v.command}\n- Environment: ${v.environment}\n- **SHA:** \`${v.sha}\`\n- Observed at: ${v.at}\n- Output:\n\n\`\`\`\n${v.output}\n\`\`\`\n`;
};
const check = (description: string | null, evidence: string | null, originKind = "manual") =>
  evaluateDoneEvidence({ description, originKind, createdAt }, evidence, now);
const problems = (over: Parameters<typeof entry>[1]) => check("Acceptance: it works", entry(1, over)).missing[0]?.problems ?? [];

describe("parseAcceptanceCriteria", () => {
  it.each([
    ["heading with a list", "Intro\n\n## Done when\nAll of:\n- [ ] one\n  - detail\n- two\n  continued\n\n## Notes\n- not this", ["one", "two continued"]],
    ["numbered Swedish heading", "### Acceptanskriterier\n1. ett\n2. två", ["ett", "två"]],
    ["bold lead-in", "**Acceptans.** skärmdump i demo\n\nAnnat stycke", ["skärmdump i demo"]],
    ["lead-in before a list", "Klart när:\n\n- a\n- b\n\nEfteråt", ["a", "b"]],
    ["sentence without a colon", "Fix the job. Done when it exits cleanly and alerts.", ["Done when it exits cleanly and alerts."]],
    ["marker inside a code block", "```\n## Done when\n- no\n```\n", []],
    ["mention in prose", "Found during TRY-1 acceptance testing.", []],
    ["nothing", null, []],
  ])("reads %s", (_name, description, expected) => {
    expect(parseAcceptanceCriteria(description)).toEqual(expected);
  });
});

describe("evaluateDoneEvidence", () => {
  it("accepts one complete observation per criterion and names the ones without", () => {
    const description = "## Acceptance\n- refuses\n- logs";
    expect(check(description, entry(1) + entry(2)).satisfied).toBe(true);
    expect(check(description, entry(1)).missing).toEqual([{ criterion: 2, text: "logs", problems: ["missing"] }]);
  });

  it("accepts the documented example with Swedish field names", () => {
    const body = "## Kriterium 1\nAnrop: GET /v1/me\nMiljö: demo\nSHA: 1d5bb538\nTidpunkt: 2026-12-28T10:14:00+01:00\nUtdata: 401\n";
    expect(check("Acceptans: nekar", body).satisfied).toBe(true);
  });

  it.each([
    [{ output: "" }, "output"],
    [{ environment: "" }, "environment"],
    [{ sha: "0000000" }, "sha"],
    [{ sha: "main" }, "sha"],
    [{ at: "2026-12-28" }, "observed_at"],
    [{ at: "2026-12-29T09:00:00Z" }, "observed_at"],
    [{ at: "2026-12-01T09:00:00Z" }, "observed_at"],
    [{ command: "`git merge-base --is-ancestor abc main`" }, "merge_or_ci_only"],
    [{ command: "`cd repo && gh pr view 12 --json state`" }, "merge_or_ci_only"],
    [{ command: "`gh api repos/o/r/commits/abc/check-runs`" }, "merge_or_ci_only"],
    [{ environment: "CI" }, "merge_or_ci_only"],
  ])("refuses %j", (over, problem) => {
    expect(problems(over)).toEqual([problem]);
  });

  it("accepts a delivery read that is part of a real check, and reading a published document", () => {
    expect(problems({ command: "`git log -1 && curl https://demo/health`" })).toEqual([]);
    expect(problems({ command: "`gh api repos/o/r/contents/adr/0067.md`" })).toEqual([]);
  });

  it("needs one observation for a manual task without criteria, and none for a routine run", () => {
    expect(check("Fix it", null).missing).toHaveLength(1);
    expect(check("Fix it", entry(1)).satisfied).toBe(true);
    expect(check("Fix it", null, "routine_execution")).toMatchObject({ required: false, satisfied: true });
    expect(check("Done when: it ran", null, "routine_execution").satisfied).toBe(false);
  });

  it("does not read headings inside pasted output as entries", () => {
    expect([...parseDoneEvidence(entry(1, { output: "## 2\nSHA: abcdef1" })).keys()]).toEqual([1]);
  });
});
