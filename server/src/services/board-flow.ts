import { createHash } from "node:crypto";
import { and, desc, eq, getTableColumns, inArray, isNull, notInArray, sql } from "drizzle-orm";
import { companies, findings, issueFlow, issues, type Db } from "@paperclipai/db";
import { z } from "zod";
import { unprocessable } from "../errors.js";

type DbTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];

const REASONS = ["acceptance", "operator", "incident", "epic"];
const FLOW_TYPES = ["change", "window", "decision", "incident"];
const CLOSED = ["done", "cancelled"];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function boardFlowEnabled() {
  return process.env.PAPERCLIP_BOARD_FLOW_WRAPPER_ENABLED === "true";
}

const label = (value: unknown) => (typeof value === "string" ? value.trim() : "");

const cardColumns = {
  id: issues.id,
  identifier: issues.identifier,
  title: issues.title,
  visibility: issues.visibility,
  status: issues.status,
};
type Card = { id: string; identifier: string | null; title: string; visibility: string; status: string };

// The caller may not be allowed to read a private card, so its title stays out of the error.
function cardRef(card: Card) {
  return {
    id: card.id,
    identifier: card.identifier,
    status: card.status,
    title: card.visibility === "private" ? null : card.title,
  };
}

function refuse(code: string, message: string, details: Record<string, unknown> = {}): never {
  throw unprocessable(message, { code, ...details });
}

export interface BoardFlowCardInput {
  companyId: string;
  status?: string | null;
  kvLabels?: Record<string, unknown> | null;
  blockedByIssueIds?: string[] | null;
}

export interface BoardFlowAdmission {
  flow: Omit<typeof issueFlow.$inferInsert, "issueId">;
  blockedByIssueIds: string[] | undefined;
}

/**
 * Checks an agent-created card before insert. Must run in the insert transaction:
 * the company row lock is what makes the duplicate check race-free.
 */
export async function admitBoardFlowCard(tx: DbTransaction, input: BoardFlowCardInput): Promise<BoardFlowAdmission> {
  const { companyId } = input;
  const labels = input.kvLabels ?? {};
  const resource = label(labels.resource);
  const action = label(labels.action);
  const reason = label(labels.reason);
  const missing = Object.entries({ resource, action, reason }).filter(([, v]) => !v).map(([k]) => k);
  if (missing.length > 0) {
    refuse("board_flow_labels_required", `A new card needs kvLabels ${missing.join(", ")}`, { missing });
  }
  if (!REASONS.includes(reason)) {
    refuse("board_flow_invalid_label", `kvLabels.reason must be one of ${REASONS.join(", ")}`);
  }
  const type = label(labels.flow_type) || (reason === "incident" ? "incident" : "change");
  if (!FLOW_TYPES.includes(type)) {
    refuse("board_flow_invalid_label", `kvLabels.flow_type must be one of ${FLOW_TYPES.join(", ")}`);
  }

  await tx.select({ id: companies.id }).from(companies).where(eq(companies.id, companyId)).for("no key update");

  const [duplicate] = await tx
    .select(cardColumns)
    .from(issues)
    .where(and(
      eq(issues.companyId, companyId),
      notInArray(issues.status, CLOSED),
      isNull(issues.hiddenAt),
      sql`lower(btrim(${issues.kvLabels} ->> 'resource')) = ${resource.toLowerCase()}`,
      sql`lower(btrim(${issues.kvLabels} ->> 'action')) = ${action.toLowerCase()}`,
    ))
    .orderBy(issues.createdAt)
    .limit(1);
  if (duplicate) {
    refuse(
      "board_flow_duplicate",
      `Open card ${duplicate.identifier} already covers resource "${resource}" action "${action}". Add a checklist line there.`,
      { existingIssue: cardRef(duplicate) },
    );
  }

  const resourceKey = resource.toLowerCase();
  if (type === "window") {
    const [window] = await tx
      .select(cardColumns)
      .from(issueFlow)
      .innerJoin(issues, eq(issues.id, issueFlow.issueId))
      .where(and(
        eq(issueFlow.companyId, companyId),
        eq(issueFlow.resourceKey, resourceKey),
        eq(issueFlow.type, "window"),
        isNull(issueFlow.closedAt),
      ));
    if (window) {
      refuse("board_flow_window_exists", `Window card ${window.identifier} is already open for "${resource}"`, {
        existingIssue: cardRef(window),
      });
    }
  }

  let waitKind = label(labels.wait_kind) || null;
  let waitRef = label(labels.wait_ref) || null;
  if (waitKind && !["artifact", "person", "window"].includes(waitKind)) {
    refuse("board_flow_invalid_label", "kvLabels.wait_kind must be one of artifact, person, window");
  }

  let blockedByIssueIds = input.blockedByIssueIds ?? undefined;
  if (input.status === "blocked") {
    const resolved = await resolveBlockedWait(tx, companyId, { waitKind, waitRef, blockedByIssueIds });
    waitKind = resolved.waitKind;
    waitRef = resolved.waitRef;
    blockedByIssueIds = resolved.blockedByIssueIds;
  }

  return {
    flow: { companyId, type, resourceKey, waitKind, waitRef, headSha: label(labels.head_sha) || null },
    blockedByIssueIds,
  };
}

async function resolveBlockedWait(
  tx: DbTransaction,
  companyId: string,
  input: { waitKind: string | null; waitRef: string | null; blockedByIssueIds: string[] | undefined },
) {
  const { waitKind, waitRef } = input;
  const blockedByIssueIds = input.blockedByIssueIds ?? [];
  const openCards = (match: ReturnType<typeof eq>) =>
    tx
      .select({ ...cardColumns, flowType: issueFlow.type })
      .from(issues)
      .leftJoin(issueFlow, eq(issueFlow.issueId, issues.id))
      .where(and(eq(issues.companyId, companyId), match));

  if (!waitRef) {
    const blockers = blockedByIssueIds.length
      ? await openCards(inArray(issues.id, blockedByIssueIds))
      : [];
    const open = blockers.find((card) => !CLOSED.includes(card.status));
    if (!open) {
      refuse(
        "board_flow_wait_ref_required",
        blockers[0]
          ? `A blocked card needs an open blocker. ${blockers[0].identifier} is ${blockers[0].status}.`
          : "A blocked card needs kvLabels wait_kind and wait_ref, or blockedByIssueIds with an open card",
        { conflictingIssue: blockers[0] ? cardRef(blockers[0]) : null },
      );
    }
    return {
      waitKind: open.flowType === "window" ? "window" : "artifact",
      waitRef: open.identifier ?? open.id,
      blockedByIssueIds,
    };
  }

  if (waitKind !== "artifact" && waitKind !== "window") {
    refuse(
      "board_flow_wait_not_blocking",
      "A blocked card waits on an open card (wait_kind artifact or window). A wait for a person is in_review.",
    );
  }
  const [card] = await openCards(
    UUID_RE.test(waitRef) ? eq(issues.id, waitRef) : eq(issues.identifier, waitRef.toUpperCase()),
  );
  if (!card || CLOSED.includes(card.status) || (waitKind === "window" && card.flowType !== "window")) {
    refuse(
      "board_flow_wait_ref_unresolved",
      card
        ? `wait_ref ${card.identifier} is not an open ${waitKind === "window" ? "window card" : "card"} (status ${card.status})`
        : `wait_ref "${waitRef}" does not match a card`,
      { conflictingIssue: card ? cardRef(card) : null },
    );
  }
  return { waitKind, waitRef, blockedByIssueIds: [...new Set([...blockedByIssueIds, card.id])] };
}

export async function recordIssueFlow(tx: DbTransaction, issueId: string, admission: BoardFlowAdmission) {
  await tx.insert(issueFlow).values({ issueId, ...admission.flow });
}

const text = z.string().trim().min(1).max(500);

export const findingInputSchema = z
  .object({
    class: text,
    repo: text.optional(),
    host: text.optional(),
    path: text,
    symbol: z.string().trim().max(500).default(""),
    resourceKey: text.optional(),
    severity: z.enum(["S1", "S2", "S3", "S4"]),
    owner: text,
    trigger: z.object({ kind: z.enum(["path_touched", "release_gate", "date", "recurrence"]), value: text }).strict(),
    reviewBy: z.iso.date(),
  })
  .strict()
  .refine((v) => Boolean(v.repo) !== Boolean(v.host), { message: "Set exactly one of repo or host", path: ["repo"] });

export type FindingInput = z.infer<typeof findingInputSchema>;

export function findingFingerprint(input: Pick<FindingInput, "class" | "repo" | "host" | "path" | "symbol">) {
  const location = input.repo ? ["repo", input.repo] : ["host", input.host!];
  const parts = [input.class.toLowerCase(), location[0], location[1]!.toLowerCase(), input.path, input.symbol];
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

/** A repeat of a known finding is merged into its row, never refused. */
export async function writeFinding(db: Db, companyId: string, input: FindingInput) {
  const [row] = await db
    .insert(findings)
    .values({
      companyId,
      fingerprint: findingFingerprint(input),
      class: input.class,
      resourceKey: (input.resourceKey ?? input.repo ?? input.host)!.toLowerCase(),
      path: input.path,
      symbol: input.symbol,
      severity: input.severity,
      owner: input.owner,
      triggerKind: input.trigger.kind,
      triggerValue: input.trigger.value,
      reviewBy: input.reviewBy,
    })
    .onConflictDoUpdate({
      target: [findings.companyId, findings.fingerprint],
      set: {
        // S1 sorts first, so least() keeps the more severe rating.
        severity: sql`least(${findings.severity}, excluded.severity)`,
        state: sql`case when ${findings.state} = 'fixed' then 'open' else ${findings.state} end`,
        updatedAt: sql`now()`,
      },
    })
    .returning({ ...getTableColumns(findings), created: sql<boolean>`(xmax = 0)` });
  const { created, ...finding } = row!;
  return { finding, created };
}

export async function listFindings(db: Db, companyId: string, filter: { state?: string; resourceKey?: string }) {
  return db
    .select()
    .from(findings)
    .where(and(
      eq(findings.companyId, companyId),
      filter.state ? eq(findings.state, filter.state) : undefined,
      filter.resourceKey ? eq(findings.resourceKey, filter.resourceKey.toLowerCase()) : undefined,
    ))
    .orderBy(desc(findings.createdAt));
}
