import { and, eq } from "drizzle-orm";
import { documents, issueDocuments, type Db } from "@paperclipai/db";
import { unprocessable } from "../errors.js";

/** The task document that holds the observed evidence. See doc/DONE-GATE.md. */
export const DONE_EVIDENCE_DOCUMENT_KEY = "evidence";
export const DONE_GATE_ERROR_CODE = "acceptance_evidence_required";
export const CRITERIA_LOCKED_ERROR_CODE = "acceptance_criteria_locked";
/** Marks a task that a person closed without evidence. The `paperclip.` prefix is reserved, so label writes cannot set or clear it. */
export const VERIFICATION_LABEL = "paperclip.verification";
export const NOT_VERIFIED = "ej-verifierad";

const CLOCK_SKEW_MS = 5 * 60_000;

export function doneGateEnabled() {
  return process.env.PAPERCLIP_DONE_GATE_ENABLED === "true";
}

const SECTION_NAME =
  "(?:done[- ]when|acceptance(?:[- ](?:criteria|criterion|checks?))?|acceptans(?:kriteri(?:er|um))?|definition of done|dod|klart n[äa]r)";
const SECTION_HEADING = new RegExp(`^\\s{0,3}#{1,6}\\s+(?:\\d+[.)]\\s*)?\\**${SECTION_NAME}(?![\\p{L}\\d])`, "iu");
/** `**Acceptance:** text`, `Done when: text`, `- DoD: text` */
const SECTION_LEAD_IN = new RegExp(`^\\s*(?:[-*]\\s+)?\\**${SECTION_NAME}(?:\\s*\\([^)]*\\))?\\s*(?:\\**\\s*[:.]|[:.]?\\*\\*)\\**\\s*(.*)$`, "iu");
/** `Done when the job exits cleanly.` needs no colon. */
const SECTION_SENTENCE = /^\s*(?:[-*]\s+)?((?:done[- ]when|klart n[äa]r)\s+.*)$/iu;
/** The same markers later on a line, after the end of a sentence. */
const MID_LINE_MARKER = new RegExp(`([.!?)\`*])\\s+(?=\\**(?:done[- ]when\\s|klart n[äa]r\\s|${SECTION_NAME}\\**\\s*:))`, "giu");
const HEADING = /^\s{0,3}#{1,6}\s+/;
const BOLD_HEADING = /^\s{0,3}\*\*[^*]+\*\*:?\s*$/;
const LIST_ITEM = /^(\s*)(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s*)?(.*)$/;
const FENCE = /^\s*(```+|~~~+)/;

/** Marks each line that is inside, or delimits, a fenced code block. */
function fencedLines(lines: string[]): boolean[] {
  let open: string | null = null;
  return lines.map((line) => {
    const fence = FENCE.exec(line)?.[1];
    if (open === null) {
      if (fence) open = fence;
      return Boolean(fence);
    }
    if (fence && fence[0] === open[0] && fence.length >= open.length && line.trim() === fence) open = null;
    return true;
  });
}

function criteriaFromSection(lines: string[]): string[] {
  const fenced = fencedLines(lines);
  const items: Array<{ indent: number; text: string }> = [];
  lines.forEach((line, index) => {
    const item = fenced[index] ? null : LIST_ITEM.exec(line);
    if (item) items.push({ indent: item[1]!.replace(/\t/g, "    ").length, text: item[2]!.trim() });
    else if (items.length > 0 && line.trim() && !fenced[index] && /^\s/.test(line)) items[items.length - 1]!.text += ` ${line.trim()}`;
  });
  if (items.length > 0) {
    // Nested items explain their parent; they are not separate criteria.
    const top = Math.min(...items.map((item) => item.indent));
    return items.filter((item) => item.indent <= top + 1 && item.text).map((item) => item.text);
  }
  const prose = lines.filter((_, index) => !fenced[index]).join(" ").replace(/\s+/g, " ").trim();
  return prose ? [prose] : [];
}

/**
 * All text of a section in blocks: what precedes the list, then each top-level
 * item with everything below it (nested items, code, continuation lines).
 */
function blocksFromSection(lines: string[]): { intro: string; items: string[] } {
  const fenced = fencedLines(lines);
  const items = lines.map((line, index) => (fenced[index] ? null : LIST_ITEM.exec(line)));
  const indentOf = (item: RegExpExecArray) => item[1]!.replace(/\t/g, "    ").length;
  const top = Math.min(...items.flatMap((item) => (item ? [indentOf(item)] : [])));
  const blocks = [""];
  lines.forEach((line, index) => {
    const item = items[index];
    if (item && indentOf(item) <= top + 1) blocks.push("");
    // Without the checkbox and the list marker, so both can change.
    blocks[blocks.length - 1] += ` ${item ? `- ${item[2]}` : line}`;
  });
  const [intro, ...rest] = blocks.map(normalizeText);
  return { intro: intro!, items: rest };
}

const normalizeText = (text: string) => text.replace(/\s+/g, " ").trim();

const leadInOf = (line: string) => SECTION_LEAD_IN.exec(line) ?? SECTION_SENTENCE.exec(line);

interface StatedCriteria {
  criteria: string[];
  /** Everything the criteria sections say, in order, with the number of the criterion each block belongs to. */
  blocks: Array<{ criterion: number; text: string }>;
}

function readStatedCriteria(description: string | null | undefined): StatedCriteria {
  const source = (description ?? "").split(/\r?\n/);
  const sourceFenced = fencedLines(source);
  const lines = source.flatMap((line, index) => (sourceFenced[index] ? [line] : line.replace(MID_LINE_MARKER, "$1\n").split("\n")));
  const fenced = fencedLines(lines);
  const criteria: string[] = [];
  const blocks: StatedCriteria["blocks"] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (fenced[i]) continue;
    const heading = SECTION_HEADING.test(lines[i]!);
    const leadIn = heading ? null : leadInOf(lines[i]!);
    if (!heading && !leadIn) continue;
    let end = i + 1;
    let sawText = Boolean(leadIn?.[1]?.trim());
    for (; end < lines.length; end += 1) {
      const line = lines[end]!;
      if (fenced[end]) continue;
      if (HEADING.test(line) || BOLD_HEADING.test(line) || leadInOf(line)) break;
      // A lead-in has no closing heading, so a paragraph after a blank line ends it.
      if (leadIn && sawText && line.trim() && !LIST_ITEM.test(line) && !/^\s/.test(line) && !lines[end - 1]!.trim()) break;
      if (line.trim()) sawText = true;
    }
    const inline = leadIn?.[1]?.trim();
    const section = lines.slice(i + 1, end);
    const listed = criteriaFromSection(section);
    const hasList = section.some((line) => LIST_ITEM.test(line));
    const before = criteria.length;
    if (inline && !(hasList && /:$/.test(inline))) {
      if (hasList) criteria.push(inline, ...listed);
      else criteria.push([inline, ...listed].join(" "));
    } else criteria.push(...listed);
    const { intro, items } = blocksFromSection(section);
    const introText = normalizeText(`${inline ?? ""} ${intro}`);
    if (introText) blocks.push({ criterion: before + 1, text: introText });
    const firstItem = Math.max(before + 1, criteria.length - items.length + 1);
    items.forEach((text, index) => blocks.push({ criterion: firstItem + index, text }));
    i = end - 1;
  }
  return { criteria, blocks };
}

/** Reads the acceptance criteria a task states. An empty result means it states none. */
export function parseAcceptanceCriteria(description: string | null | undefined): string[] {
  return readStatedCriteria(description).criteria;
}

export interface DoneEvidenceEntry {
  criterion: number;
  command: string;
  environment: string;
  sha: string;
  observedAt: string;
  output: string;
}

const ENTRY_HEADING = /^\s{0,3}#{1,6}\s+(?:(?:criterion|kriterium|acceptanskriterium)\s+)?(\d+)(?=$|[\s.:)–—-])/i;
const FIELD = /^\s*(?:[-*]\s+)?\**([\p{L} ]+?)\**\s*:\**\s*(.*)$/u;
const FIELD_NAMES: Record<string, keyof Omit<DoneEvidenceEntry, "criterion">> = {
  command: "command", call: "command", kommando: "command", anrop: "command",
  environment: "environment", "miljö": "environment",
  sha: "sha", "build sha": "sha",
  "observed at": "observedAt", time: "observedAt", tidpunkt: "observedAt",
  output: "output", utdata: "output",
};

/** Reads `## <criterion number>` entries from the evidence document. A later entry for the same criterion wins. */
export function parseDoneEvidence(body: string | null | undefined): Map<number, DoneEvidenceEntry> {
  const lines = (body ?? "").split(/\r?\n/);
  const fenced = fencedLines(lines);
  const entries = new Map<number, DoneEvidenceEntry>();
  let entry: DoneEvidenceEntry | null = null;
  let field: keyof Omit<DoneEvidenceEntry, "criterion"> | null = null;
  lines.forEach((line, index) => {
    if (fenced[index]) {
      const delimiter = FENCE.test(line) && (!fenced[index - 1] || !fenced[index + 1] || /^\s*(```+|~~~+)\s*$/.test(line));
      if (entry && (field === "output" || field === "command") && !delimiter) entry[field] += `${entry[field] ? "\n" : ""}${line}`;
      return;
    }
    if (HEADING.test(line)) {
      const heading = ENTRY_HEADING.exec(line);
      field = null;
      entry = heading
        ? { criterion: Number(heading[1]), command: "", environment: "", sha: "", observedAt: "", output: "" }
        : null;
      if (entry) entries.set(entry.criterion, entry);
      return;
    }
    if (!entry) return;
    const match = FIELD.exec(line);
    const name = match ? FIELD_NAMES[match[1]!.trim().toLowerCase()] : undefined;
    if (name) {
      field = name;
      entry[name] = match![2]!.trim().replace(/^`+|`+$/g, "").trim();
    }
  });
  return entries;
}

/**
 * Commands that only show merge or CI state. They prove the code exists, not
 * that it works, so an entry made of nothing else is not an observation.
 */
const DELIVERY_STATE_COMMAND =
  /^(?:git\s+(?:-C\s+\S+\s+)?(?:merge-base|branch|log|fetch|rev-parse|rev-list|merge|status)\b|gh\s+(?:pr|run|workflow)\b|gh\s+api\b.*\/(?:pulls|check-runs|check-suites|actions|commits|status|compare)\b|merge-pr\.py\b|(?:cd|echo|true)\b)/i;
const DELIVERY_STATE_ENVIRONMENT = /^(?:ci|github(?:[ -]actions)?|(?:origin\/)?main|(?:origin\/)?master)$/i;

function onlyShowsDeliveryState(command: string) {
  const steps = command.split(/&&|\|\||;|\n/).map((step) => step.trim().replace(/^\$\s*/, "")).filter(Boolean);
  return steps.length > 0 && steps.every((step) => DELIVERY_STATE_COMMAND.test(step));
}

function entryProblems(entry: DoneEvidenceEntry | undefined, issueCreatedAt: Date | null, now: Date): string[] {
  if (!entry) return ["missing"];
  const problems: string[] = [];
  if (!entry.command) problems.push("command");
  else if (onlyShowsDeliveryState(entry.command)) problems.push("merge_or_ci_only");
  if (!entry.output.trim()) problems.push("output");
  if (!entry.environment) problems.push("environment");
  else if (DELIVERY_STATE_ENVIRONMENT.test(entry.environment)) problems.push("merge_or_ci_only");
  if (!/^[0-9a-f]{7,64}$/i.test(entry.sha) || /^0+$/.test(entry.sha)) problems.push("sha");
  const observedAt = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?\s?(?:Z|[+-]\d{2}:?\d{2})$/.test(entry.observedAt)
    ? Date.parse(entry.observedAt) : Number.NaN;
  if (!Number.isFinite(observedAt) || observedAt > now.getTime() + CLOCK_SKEW_MS
    || (issueCreatedAt && observedAt < issueCreatedAt.getTime() - CLOCK_SKEW_MS)) problems.push("observed_at");
  return [...new Set(problems)];
}

export interface DoneGateState {
  required: boolean;
  satisfied: boolean;
  missing: Array<{ criterion: number; text: string; problems: string[] }>;
}

export interface DoneGateIssue {
  id: string;
  companyId: string;
  description?: string | null;
  originKind?: string | null;
  createdAt?: Date | null;
}

export const WHOLE_TASK_CRITERION = "The task states no acceptance criteria. Show the task's result once.";

export function evaluateDoneEvidence(
  issue: Pick<DoneGateIssue, "description" | "originKind" | "createdAt">,
  evidenceBody: string | null | undefined,
  now = new Date(),
): DoneGateState {
  const stated = parseAcceptanceCriteria(issue.description);
  // Routine runs and other system tasks without criteria have nothing to verify against.
  if (stated.length === 0 && (issue.originKind ?? "manual") !== "manual") return { required: false, satisfied: true, missing: [] };
  const criteria = stated.length > 0 ? stated : [WHOLE_TASK_CRITERION];
  const entries = parseDoneEvidence(evidenceBody);
  const missing = criteria.flatMap((text, index) => {
    const problems = entryProblems(entries.get(index + 1), issue.createdAt ?? null, now);
    return problems.length > 0 ? [{ criterion: index + 1, text: text.slice(0, 300), problems }] : [];
  });
  return { required: true, satisfied: missing.length === 0, missing };
}

export async function readDoneGate(db: Db, issue: DoneGateIssue): Promise<DoneGateState> {
  if (!doneGateEnabled()) return { required: false, satisfied: true, missing: [] };
  const [row] = await db
    .select({ body: documents.latestBody })
    .from(issueDocuments)
    .innerJoin(documents, and(eq(documents.id, issueDocuments.documentId), eq(documents.companyId, issue.companyId)))
    .where(and(
      eq(issueDocuments.companyId, issue.companyId),
      eq(issueDocuments.issueId, issue.id),
      eq(issueDocuments.key, DONE_EVIDENCE_DOCUMENT_KEY),
    ))
    .limit(1);
  return evaluateDoneEvidence(issue, row?.body);
}

export function doneGateMessage(state: DoneGateState) {
  const gaps = state.missing.map((gap) => `${gap.criterion} (${gap.problems.join(", ")})`).join("; ");
  return `This task cannot be done yet: observed evidence is missing for acceptance criterion ${gaps}. ` +
    `Write it in the task document "${DONE_EVIDENCE_DOCUMENT_KEY}": one "## <number>" section per criterion with Command, Environment, SHA, Observed at (ISO time with zone) and Output. ` +
    "A merge or green CI does not count. If it cannot be observed, leave the task open; only a signed-in person can close it as not verified.";
}

/** Runs before the status write, so a refusal changes nothing and posts nothing. */
export async function assertDoneGateSatisfied(db: Db, issue: DoneGateIssue) {
  const state = await readDoneGate(db, issue);
  if (!state.satisfied) throw unprocessable(doneGateMessage(state), { code: DONE_GATE_ERROR_CODE, missing: state.missing });
}

/**
 * Refuses an update that lowers what the gate asks for. Without this, a closer
 * could rewrite the criteria first and then prove less. The text below a
 * criterion is part of it, so a reader never sees a weaker requirement than the
 * one that was stated. Criteria can be added after the stated ones, so the
 * evidence numbers stay valid.
 */
export function assertAcceptanceCriteriaKept(
  issue: Pick<DoneGateIssue, "description" | "originKind">,
  next: Pick<Partial<DoneGateIssue>, "description" | "originKind">,
  signedInPerson: boolean,
) {
  if (!doneGateEnabled() || signedInPerson) return;
  if (next.description !== undefined && next.description !== issue.description) {
    const stated = readStatedCriteria(issue.description);
    const kept = readStatedCriteria(next.description);
    const index = stated.criteria.findIndex((text, i) => normalizeText(text) !== normalizeText(kept.criteria[i] ?? ""));
    const changed = index >= 0
      ? { criterion: index + 1, text: stated.criteria[index]! }
      : stated.blocks.find((block, i) => block.text !== kept.blocks[i]?.text);
    if (changed) {
      throw unprocessable(
        `Only a signed-in person can change or remove a stated acceptance criterion. Criterion ${changed.criterion} would change: "${changed.text.slice(0, 300)}". ` +
          "Keep the stated criteria, the text and code below them, and their order. You can add new criteria after them, and other text under a new heading.",
        { code: CRITERIA_LOCKED_ERROR_CODE, criterion: changed.criterion },
      );
    }
  }
  // A manual task needs evidence even without stated criteria; other origins do not.
  if (next.originKind !== undefined && (issue.originKind ?? "manual") === "manual" && (next.originKind ?? "manual") !== "manual") {
    throw unprocessable("The origin of a manual task cannot change while the done gate is on", { code: CRITERIA_LOCKED_ERROR_CODE });
  }
}

/** The labels to store. Only the close itself sets the marker, and any other status change removes it. */
export function withVerificationMarker(
  labels: Record<string, string>,
  stored: Record<string, string> | null | undefined,
  change: { statusChanges: boolean; closeAsNotVerified: boolean },
): Record<string, string> {
  const { [VERIFICATION_LABEL]: _supplied, ...rest } = labels;
  const marker = change.closeAsNotVerified ? NOT_VERIFIED : change.statusChanges ? undefined : stored?.[VERIFICATION_LABEL];
  return marker === undefined ? rest : { ...rest, [VERIFICATION_LABEL]: marker };
}
