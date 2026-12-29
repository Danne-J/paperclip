import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, companyMemberships, createDb, heartbeatRuns, issueComments, issueThreadInteractions, issues } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { heartbeatService } from "../services/heartbeat.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";
import { issueThreadInteractionService } from "../services/issue-thread-interactions.js";
import { uniqueIssuePrefix } from "./helpers/issue-prefix.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;
const STAGE_ID = "1a4d0000-4716-4000-8000-000000000001";

describeDb("done while an approval stage is open", () => {
  let db: ReturnType<typeof createDb>;
  let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;

  beforeAll(async () => {
    temp = await startEmbeddedPostgresTestDatabase("paperclip-done-approval-");
    db = createDb(temp.connectionString);
  }, 180_000);
  afterAll(async () => {
    await drainHeartbeatRunsToQuiescence(db, heartbeatService(db));
    await temp?.cleanup();
  });

  async function seed() {
    const [company] = await db.insert(companies).values({
      name: `Approval ${randomUUID().slice(0, 8)}`,
      issuePrefix: uniqueIssuePrefix("AP"),
      defaultResponsibleUserId: "board-user",
    }).returning();
    const companyId = company!.id;
    await db.insert(companyMemberships).values({
      companyId, principalType: "user", principalId: "board-user", status: "active", membershipRole: "owner",
    });
    const [builder, lander] = await db.insert(agents).values(["Builder", "Lander"].map((name) => ({
      companyId, name, role: "engineer", status: "idle", adapterType: "process", adapterConfig: {}, permissions: {},
    }))).returning();
    const [issue] = await db.insert(issues).values({
      companyId,
      title: "Card",
      status: "todo",
      priority: "medium",
      assigneeAgentId: builder!.id,
      responsibleUserId: "board-user",
      executionPolicy: {
        mode: "normal",
        commentRequired: true,
        stages: [{
          id: STAGE_ID,
          type: "approval",
          approvalsNeeded: 1,
          participants: [{ id: randomUUID(), type: "agent", agentId: lander!.id, userId: null }],
        }],
      },
    }).returning();
    const patchAs = async (agentId: string, body: Record<string, unknown>) => {
      const [run] = await db.insert(heartbeatRuns).values({
        companyId, agentId, status: "running", contextSnapshot: { issueId: issue!.id },
      }).returning();
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => {
        req.actor = { type: "agent", agentId, companyId, source: "agent_key", runId: run!.id };
        next();
      });
      app.use("/api", issueRoutes(db, {} as any));
      app.use(errorHandler);
      return request(app).patch(`/api/issues/${issue!.id}`).send(body);
    };
    const reread = async () => (await db.select().from(issues).where(eq(issues.id, issue!.id)))[0]!;
    const comments = () => db.select().from(issueComments).where(eq(issueComments.issueId, issue!.id));
    return { builderId: builder!.id, landerId: lander!.id, patchAs, reread, comments };
  }

  it("answers 409 naming the stage and leaves the row unchanged", async () => {
    const card = await seed();
    const res = await card.patchAs(card.builderId, { status: "done", comment: "Finished." });
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.details).toMatchObject({ code: "approval_stage_open", stageId: STAGE_ID, parked: false });
    expect(await card.reread()).toMatchObject({ status: "todo", assigneeAgentId: card.builderId });
    expect(await card.comments()).toHaveLength(0);
  });

  it("blocks the card for a person on the second refusal", async () => {
    const card = await seed();
    await card.patchAs(card.builderId, { status: "done" });
    const res = await card.patchAs(card.builderId, { status: "done" });
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.details).toMatchObject({ parked: true });
    expect(await card.reread()).toMatchObject({
      status: "blocked", assigneeAgentId: null, assigneeUserId: "board-user",
    });
    expect(await card.comments()).toHaveLength(1);
  });

  it("still lets the executor submit and the approver complete", async () => {
    const card = await seed();
    const submit = await card.patchAs(card.builderId, { status: "in_review", comment: "Ready." });
    expect(submit.status, JSON.stringify(submit.body)).toBe(200);
    expect(await card.reread()).toMatchObject({ status: "in_review", assigneeAgentId: card.landerId });
    const approve = await card.patchAs(card.landerId, { status: "done", comment: "Approved." });
    expect(approve.status, JSON.stringify(approve.body)).toBe(200);
    expect(await card.reread()).toMatchObject({ status: "done" });
  });

  it.each(["blocked", "done"])("does not change the status of a %s card when its pending ask is answered", async (status) => {
    const card = await seed();
    const issue = await card.reread();
    const [ask] = await db.insert(issueThreadInteractions).values({
      companyId: issue.companyId,
      issueId: issue.id,
      kind: "ask_user_questions",
      status: "pending",
      continuationPolicy: "wake_assignee",
      createdByAgentId: card.builderId,
      createdAt: new Date(Date.now() - 60_000),
      payload: {
        version: 1,
        questions: [{ id: "q", prompt: "Waive?", selectionMode: "single", options: [{ id: "yes", label: "Yes" }] }],
      },
    }).returning();
    // A later human comment is what keeps the ask answerable once the card is done.
    await db.insert(issueComments).values({
      companyId: issue.companyId, issueId: issue.id, authorType: "user", authorUserId: "board-user", body: "Noted.",
    });
    await db.update(issues).set({ status }).where(eq(issues.id, issue.id));
    const answered = await issueThreadInteractionService(db).answerQuestions(
      await card.reread(), ask!.id, { answers: [{ questionId: "q", optionIds: ["yes"] }] }, { userId: "board-user" },
    );
    expect(answered.status).toBe("answered");
    expect(await card.reread()).toMatchObject({ status });
  });
});
