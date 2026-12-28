import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { activityLog, agents, companies, companyMemberships, createDb, heartbeatRuns, issueComments, issues } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { uniqueIssuePrefix } from "./helpers/issue-prefix.js";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { documentService } from "../services/documents.js";
import { issueService } from "../services/issues.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;

describeDb("done gate", () => {
  let db: ReturnType<typeof createDb>;
  let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let companyId: string;
  let agentId: string;
  let actor: "agent" | "session" | "board_key";
  let app: express.Express;

  beforeAll(async () => {
    temp = await startEmbeddedPostgresTestDatabase("paperclip-done-gate-");
    db = createDb(temp.connectionString);
  }, 180_000);
  afterAll(async () => {
    await temp?.cleanup();
  });

  beforeEach(async () => {
    process.env.PAPERCLIP_DONE_GATE_ENABLED = "true";
    const [company] = await db.insert(companies).values({
      name: `Gate ${randomUUID().slice(0, 8)}`, issuePrefix: uniqueIssuePrefix("DG"), defaultResponsibleUserId: "board-user",
    }).returning();
    companyId = company!.id;
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "board-user", status: "active", membershipRole: "owner" });
    const [agent] = await db.insert(agents).values({
      companyId, name: "Closer", role: "engineer", status: "idle", adapterType: "process", adapterConfig: {}, permissions: {},
    }).returning();
    agentId = agent!.id;
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, status: "running" });
    actor = "agent";
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = actor === "agent"
        ? { type: "agent", agentId, companyId, runId, source: "agent_jwt" }
        : { type: "board", userId: "board-user", companyIds: [companyId], isInstanceAdmin: true, source: actor,
            memberships: [{ companyId, membershipRole: "owner", status: "active" }] };
      next();
    });
    app.use("/api", issueRoutes(db, {} as any));
    app.use(errorHandler);
  });
  afterEach(() => {
    delete process.env.PAPERCLIP_DONE_GATE_ENABLED;
  });

  const card = async (values: Partial<typeof issues.$inferInsert> = {}) => {
    const [row] = await db.insert(issues).values({
      companyId, title: "Card", description: "## Done when\n- an unknown key is refused", status: "in_progress",
      assigneeAgentId: agentId, ...values,
    }).returning();
    return row!.id;
  };
  const writeEvidence = (issueId: string, command = "curl -si https://demo/v1/me") => documentService(db).upsertIssueDocument({
    issueId, key: "evidence", title: "Evidence", format: "markdown", createdByAgentId: agentId,
    body: `## 1\n- Command: \`${command}\`\n- Environment: demo\n- SHA: 1d5bb538\n- Observed at: ${new Date().toISOString()}\n- Output: HTTP/2 401\n`,
  });
  const close = (id: string, body: Record<string, unknown> = {}) => request(app).patch(`/api/issues/${id}`).send({ status: "done", ...body });
  const read = (id: string) => db.select().from(issues).where(eq(issues.id, id)).then((rows) => rows[0]!);
  const comments = (id: string) => db.select().from(issueComments).where(eq(issueComments.issueId, id));

  it.each(["agent", "session", "board_key"] as const)("refuses a merge-only close by %s and leaves the card untouched", async (source) => {
    actor = source;
    const id = await card();
    await writeEvidence(id, "git merge-base --is-ancestor abc1234 main");
    const before = await read(id);
    const res = await close(id, { comment: "Closed on evidence. #1 merged, ancestor of main." });
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.details).toMatchObject({
      code: "acceptance_evidence_required",
      missing: [{ criterion: 1, text: "an unknown key is refused", problems: ["merge_or_ci_only"] }],
    });
    expect(await read(id)).toMatchObject({ status: "in_progress", statusVersion: before.statusVersion, completedAt: null });
    expect(await comments(id)).toEqual([]);
  });

  it("closes with observed evidence, and does not let the same request drop the criteria", async () => {
    const id = await card();
    expect((await close(id, { description: "No criteria" })).status).toBe(422);
    await writeEvidence(id);
    const res = await close(id, { comment: "Done" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((await read(id)).status).toBe("done");
  });

  it("covers server-side closers that do not use the route", async () => {
    const id = await card();
    await expect(issueService(db).update(id, { status: "done" })).rejects.toMatchObject({
      status: 422, details: { code: "acceptance_evidence_required" },
    });
  });

  it("does not check cancelling, or anything when the flag is off", async () => {
    expect((await request(app).patch(`/api/issues/${await card()}`).send({ status: "cancelled" })).status).toBe(200);
    delete process.env.PAPERCLIP_DONE_GATE_ENABLED;
    expect((await close(await card())).status).toBe(200);
  });

  it("lets only a signed-in person close as not verified, with a visible reason", async () => {
    const id = await card({ kvLabels: { area: "auth" } });
    const unverifiedCloseReason = "The demo host is retired";
    for (const source of ["agent", "board_key"] as const) {
      actor = source;
      expect((await close(id, { unverifiedCloseReason })).status).toBe(403);
    }
    actor = "session";
    expect((await close(id, { unverifiedCloseReason: "short" })).status).toBe(400);
    expect((await read(id)).status).toBe("in_progress");
    const res = await close(id, { unverifiedCloseReason });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await read(id)).toMatchObject({ status: "done", kvLabels: { area: "auth", verification: "ej-verifierad" } });
    expect((await comments(id)).map((row) => [row.authorUserId, row.body])).toEqual([
      ["board-user", `**Stängd som ej verifierad.** Skäl: ${unverifiedCloseReason}`],
    ]);
    const [log] = await db.select().from(activityLog).where(and(eq(activityLog.entityId, id), eq(activityLog.action, "issue.updated")));
    expect(log).toMatchObject({ actorId: "board-user", details: { unverifiedCloseReason } });

    await issueService(db).update(id, { status: "todo" });
    expect((await read(id)).kvLabels).toEqual({ area: "auth" });
  });
});
