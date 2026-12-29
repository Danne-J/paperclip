import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, issues } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { uniqueIssuePrefix } from "./helpers/issue-prefix.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;

describeDb("cards that already carry two assignees", () => {
  let db: ReturnType<typeof createDb>;
  let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;

  beforeAll(async () => {
    temp = await startEmbeddedPostgresTestDatabase("paperclip-double-assignee-");
    db = createDb(temp.connectionString);
  }, 180_000);
  afterAll(async () => {
    await temp?.cleanup();
  });

  async function seed(assignees: { agent: boolean; user: boolean }) {
    const [company] = await db.insert(companies).values({
      name: `Assignees ${randomUUID().slice(0, 8)}`,
      issuePrefix: uniqueIssuePrefix("DA"),
      defaultResponsibleUserId: "board-user",
    }).returning();
    const companyId = company!.id;
    const [agent] = await db.insert(agents).values({
      companyId, name: "Builder", role: "engineer", status: "idle", adapterType: "process", adapterConfig: {},
      permissions: {},
    }).returning();
    const [issue] = await db.insert(issues).values({
      companyId,
      title: "Card",
      status: "todo",
      priority: "medium",
      assigneeAgentId: assignees.agent ? agent!.id : null,
      assigneeUserId: assignees.user ? "board-user" : null,
    }).returning();
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = { type: "board", userId: "board-user", source: "local_implicit" };
      next();
    });
    app.use("/api", issueRoutes(db, {} as any));
    app.use(errorHandler);
    const patch = (body: Record<string, unknown>) => request(app).patch(`/api/issues/${issue!.id}`).send(body);
    const reread = async () => (await db.select().from(issues).where(eq(issues.id, issue!.id)))[0]!;
    return { agentId: agent!.id, patch, reread };
  }

  it("lands a status change that does not touch assignment", async () => {
    const card = await seed({ agent: true, user: true });
    const res = await card.patch({ status: "done" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await card.reread()).toMatchObject({
      status: "done", assigneeAgentId: card.agentId, assigneeUserId: "board-user",
    });
  });

  it("lets one assignee be cleared", async () => {
    const card = await seed({ agent: true, user: true });
    const res = await card.patch({ assigneeAgentId: null });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await card.reread()).toMatchObject({ assigneeAgentId: null, assigneeUserId: "board-user" });
  });

  it("still refuses a write that adds a second assignee, leaving the row unchanged", async () => {
    const card = await seed({ agent: false, user: true });
    const res = await card.patch({ status: "done", assigneeAgentId: card.agentId });
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.error).toBe("Issue can only have one assignee");
    expect(await card.reread()).toMatchObject({ status: "todo", assigneeAgentId: null });
  });
});
