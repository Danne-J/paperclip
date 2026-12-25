import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog, applyPendingMigrations, authUsers, companies, companyMemberships, createDb,
  goals, issueThreadInteractions, issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
} from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { reconcileOrphanAskAddressees } from "../../../scripts/reconcile-orphan-ask-addressees.js";

const externalUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_INTERACTIONS_TEST_DATABASE_URL");
const support = externalUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;

describeDb("reconcileOrphanAskAddressees", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    if (externalUrl) await applyPendingMigrations(externalUrl);
    else tempDb = await startEmbeddedPostgresTestDatabase("paperclip-reconcile-orphan-asks-");
    db = createDb(externalUrl ?? tempDb!.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  async function seed(status: string, assigneeUserId: string | null, withOwner = true, assigneeStatus: "active" | "suspended" | null = null, assigneeRole = "member") {
    const companyId = randomUUID();
    const goalId = randomUUID();
    const issueId = randomUUID();
    const owner = `paperclip-id:owner-${companyId}`;
    await db.insert(companies).values({
      id: companyId, name: "Reconcile", issuePrefix: `R${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    if (withOwner) {
      await db.insert(authUsers).values({ id: owner, name: "Owner", email: `${randomUUID()}@example.test`, createdAt: new Date(), updatedAt: new Date() });
      await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: owner, membershipRole: "owner", status: "active" });
    }
    if (assigneeUserId && assigneeStatus) {
      await db.insert(authUsers).values({ id: assigneeUserId, name: "Assignee", email: `${randomUUID()}@example.test`, createdAt: new Date(), updatedAt: new Date() });
      await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: assigneeUserId, membershipRole: assigneeRole, status: assigneeStatus });
    }
    await db.insert(goals).values({ id: goalId, companyId, title: "g", level: "task", status: "active" });
    await db.insert(issues).values({ id: issueId, companyId, goalId, title: "card", status, priority: "medium", assigneeUserId });
    const [row] = await db.insert(issueThreadInteractions).values({
      companyId, issueId, kind: "ask_user_questions", status: "pending", continuationPolicy: "wake_assignee",
      requestedResolverPolicy: "human_only", effectiveResolverPolicy: "human_only",
      payload: { version: 1, questions: [] },
    } as typeof issueThreadInteractions.$inferInsert).returning();
    return { companyId, issueId, owner, assignee: assigneeUserId, interactionId: row!.id };
  }

  it("never assigns to a viewer and never touches other interaction kinds", async () => {
    const viewer = await seed("in_review", `paperclip-id:viewer-${randomUUID()}`, true, "active", "viewer");
    const closed = await seed("done", null);
    const others = [];
    for (const card of [viewer, closed]) {
      for (const kind of ["request_confirmation", "suggest_tasks", "request_checkbox_confirmation"]) {
        const [row] = await db.insert(issueThreadInteractions).values({
          companyId: card.companyId, issueId: card.issueId, kind, status: "pending", continuationPolicy: "wake_assignee",
          requestedResolverPolicy: "anyone", effectiveResolverPolicy: "anyone", payload: { version: 1 },
        } as typeof issueThreadInteractions.$inferInsert).returning();
        others.push(row!);
      }
    }

    for (const card of [viewer, closed]) {
      const result = await reconcileOrphanAskAddressees(db, { dryRun: false, companyId: card.companyId });
      expect(result).toMatchObject({ scanned: 1, remainingOrphans: 0 });
    }

    const get = async (id: string) => (await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, id)))[0]!;
    expect((await get(viewer.interactionId)).addresseeUserId).toBe(viewer.owner);
    for (const other of others) expect(await get(other.id)).toEqual(other);
  });

  it("assigns open cards, dismisses closed ones, is idempotent, and supports dry-run", async () => {
    const open = await seed("in_review", null);
    const assigned = await seed("blocked", `paperclip-id:assignee-${randomUUID()}`, true, "active");
    const inactive = await seed("blocked", `paperclip-id:gone-${randomUUID()}`, true, "suspended");
    const closed = await seed("done", null);
    const noHuman = await seed("in_progress", null, false);
    const scope = { dryRun: true, companyId: null as string | null };

    const dry = await reconcileOrphanAskAddressees(db, scope);
    expect(dry).toMatchObject({ scanned: 5, assigned: 3, dismissed: 1, unresolved: 1 });
    const [untouched] = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, open.interactionId));
    expect(untouched?.addresseeUserId).toBeNull();

    await reconcileOrphanAskAddressees(db, { dryRun: false });
    const get = async (id: string) => (await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, id)))[0]!;
    expect((await get(open.interactionId)).addresseeUserId).toBe(open.owner);
    expect((await get(assigned.interactionId)).addresseeUserId).toBe(assigned.assignee);
    // An inactive assignee is not a valid resolution: the owner is used instead.
    expect((await get(inactive.interactionId)).addresseeUserId).toBe(inactive.owner);
    const done = await get(closed.interactionId);
    expect(done).toMatchObject({ status: "pending", addresseeUserId: null, dismissedByUserId: closed.owner });
    expect(done.dismissedAt).toBeInstanceOf(Date);
    expect((await get(open.interactionId)).dismissedAt).toBeNull();
    expect((await get(noHuman.interactionId)).addresseeUserId).toBeNull();
    expect(await db.select().from(activityLog).where(eq(activityLog.entityId, closed.issueId))).toHaveLength(1);

    const again = await reconcileOrphanAskAddressees(db, { dryRun: false });
    expect(again).toMatchObject({ scanned: 1, assigned: 0, dismissed: 0, unresolved: 1 });
  });
});
