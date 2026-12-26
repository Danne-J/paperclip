import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import express from "express";
import request from "supertest";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { activityLog, agents, companies, createDb, findings, heartbeatRuns, issueFlow, issues, inspectMigrations, applyPendingMigrations } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { findingRoutes } from "../routes/findings.js";
import { headlessChannelsSchemasRoutes } from "../routes/headless-channels-schemas.js";
import { issueRoutes } from "../routes/issues.js";
import { uniqueIssuePrefix } from "./helpers/issue-prefix.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;

describeDb("board flow", () => {
  let db: ReturnType<typeof createDb>;
  let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let companyId: string;
  let app: express.Express;
  let agentId: string;
  let runId: string;
  let keyScope: Record<string, unknown> | undefined;

  beforeAll(async () => {
    temp = await startEmbeddedPostgresTestDatabase("paperclip-board-flow-");
    db = createDb(temp.connectionString);
  }, 180_000);
  afterAll(async () => {
    await temp?.cleanup();
  });

  beforeEach(async () => {
    process.env.PAPERCLIP_BOARD_FLOW_WRAPPER_ENABLED = "true";
    const [company] = await db.insert(companies).values({
      name: `Flow ${randomUUID().slice(0, 8)}`,
      issuePrefix: uniqueIssuePrefix("BF"),
      defaultResponsibleUserId: "board-user",
    }).returning();
    companyId = company!.id;
    const [agent] = await db.insert(agents).values({
      companyId, name: "Builder", role: "engineer", status: "idle", adapterType: "process", adapterConfig: {},
      permissions: {},
    }).returning();
    agentId = agent!.id;
    runId = randomUUID();
    keyScope = undefined;
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId: agent!.id, status: "running" });
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = keyScope
        ? { type: "agent", agentId, companyId, runId, source: "agent_key", keyId: randomUUID(), keyScope: keyScope as any }
        : { type: "agent", agentId, companyId, runId, source: "agent_jwt" };
      next();
    });
    app.use("/api", issueRoutes(db, {} as any));
    app.use("/api", findingRoutes(db));
    app.use("/api", headlessChannelsSchemasRoutes(db, { deploymentMode: "authenticated" } as any));
    app.use(errorHandler);
  });
  afterEach(() => {
    delete process.env.PAPERCLIP_BOARD_FLOW_WRAPPER_ENABLED;
  });

  const labels = (extra: Record<string, string> = {}) => ({ resource: "host-a", action: "install", reason: "acceptance", ...extra });
  const create = (body: Record<string, unknown>) =>
    request(app).post(`/api/companies/${companyId}/issues`).send({ title: `Card ${randomUUID()}`, ...body });

  it("creates a labelled card unchanged and records its flow row", async () => {
    const res = await create({ status: "todo", kvLabels: labels() });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.kvLabels).toEqual(labels());
    const [row] = await db.select().from(issueFlow).where(eq(issueFlow.issueId, res.body.id));
    expect(row).toMatchObject({ type: "change", resourceKey: "host-a", closedAt: null });
  });

  it("requires the three labels", async () => {
    const res = await create({ kvLabels: { resource: "host-a" } });
    expect(res.status).toBe(422);
    expect(res.body.details).toMatchObject({ code: "board_flow_labels_required", missing: ["action", "reason"] });
  });

  it("names the open card on a duplicate pair, including for child cards, and allows it after close", async () => {
    const first = await create({ kvLabels: labels() });
    const dup = await create({ kvLabels: labels({ resource: " Host-A " }) });
    expect(dup.status).toBe(422);
    expect(dup.body.error).toContain(first.body.identifier);
    expect(dup.body.details.existingIssue.id).toBe(first.body.id);
    const child = await request(app).post(`/api/issues/${first.body.id}/children`).send({ title: "Child", kvLabels: labels() });
    expect(child.status).toBe(422);
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, first.body.id));
    expect((await create({ kvLabels: labels() })).status).toBe(201);
  });

  it("lets only one of two concurrent creates through", async () => {
    const results = await Promise.all([create({ kvLabels: labels() }), create({ kvLabels: labels() })]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 422]);
  });

  it("replays an idempotent create instead of calling it a duplicate", async () => {
    const body = { title: "Same", kvLabels: labels(), idempotencyKey: "k1" };
    const first = await create(body);
    const second = await create(body);
    expect(second.status, JSON.stringify(second.body)).toBeLessThan(300);
    expect(second.body.id).toBe(first.body.id);
  });

  it("allows one open window per resource and frees it on close", async () => {
    const window = await create({ kvLabels: labels({ flow_type: "window" }) });
    const second = await create({ kvLabels: labels({ action: "restart", flow_type: "window" }) });
    expect(second.status).toBe(422);
    expect(second.body.details.existingIssue.id).toBe(window.body.id);
    await db.update(issues).set({ status: "cancelled" }).where(eq(issues.id, window.body.id));
    expect((await create({ kvLabels: labels({ action: "restart", flow_type: "window" }) })).status).toBe(201);
  });

  it("rejects blocked without a wait and accepts a resolvable one as a blocker edge", async () => {
    const none = await create({ status: "blocked", kvLabels: labels() });
    expect(none.status).toBe(422);
    expect(none.body.details.code).toBe("board_flow_wait_ref_required");

    const blocker = await create({ kvLabels: labels({ action: "merge" }) });
    const person = await create({ status: "blocked", kvLabels: labels({ wait_kind: "person", wait_ref: "board-user" }) });
    expect(person.body.details.code).toBe("board_flow_wait_not_blocking");
    const notWindow = await create({ status: "blocked", kvLabels: labels({ wait_kind: "window", wait_ref: blocker.body.identifier }) });
    expect(notWindow.status).toBe(422);
    expect(notWindow.body.details.conflictingIssue.identifier).toBe(blocker.body.identifier);

    const ok = await create({ status: "blocked", kvLabels: labels({ wait_kind: "artifact", wait_ref: blocker.body.identifier }) });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    const edges = await db.execute(sql`select issue_id from issue_relations where related_issue_id = ${ok.body.id} and type = 'blocks'`);
    expect(Array.from(edges as Iterable<{ issue_id: string }>).map((e) => e.issue_id)).toEqual([blocker.body.id]);

    const viaEdge = await create({ status: "blocked", blockedByIssueIds: [blocker.body.id], kvLabels: labels({ action: "deploy" }) });
    expect(viaEdge.status, JSON.stringify(viaEdge.body)).toBe(201);
  });

  it("applies to actionable channel posts and batch plans", async () => {
    const post = (body: Record<string, unknown>) =>
      request(app).post(`/api/companies/${companyId}/channels/posts`).send({ channel: "ops", ...body });
    const first = await post({ text: "Install", status: "todo", kvLabels: labels() });
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(await db.select().from(issueFlow).where(eq(issueFlow.issueId, first.body.id))).toHaveLength(1);
    const dup = await post({ text: "Install again", status: "todo", kvLabels: labels() });
    expect(dup.status).toBe(422);
    expect((await post({ text: "Just a note" })).status).toBe(201);

    const batch = (tasks: unknown[]) => request(app).post(`/api/companies/${companyId}/issues/batch`).send({ tasks });
    const twice = await batch([
      { key: "a", title: "A", labels: labels({ action: "merge" }) },
      { key: "b", title: "B", labels: labels({ action: "merge" }) },
    ]);
    expect(twice.status, JSON.stringify(twice.body)).toBe(422);
    expect(twice.body.details?.code).toBe("board_flow_duplicate");
    const ok = await batch([{ key: "a", title: "A", labels: labels({ action: "merge" }) }]);
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
  });

  it("leaves creation alone when the flag is off", async () => {
    delete process.env.PAPERCLIP_BOARD_FLOW_WRAPPER_ENABLED;
    expect((await create({})).status).toBe(201);
    expect(await db.select().from(issueFlow).where(eq(issueFlow.companyId, companyId))).toEqual([]);
  });

  const finding = {
    class: "style", repo: "example-repo", path: "src/a.ts", symbol: "parse",
    severity: "S3", owner: "reviewer", trigger: { kind: "release_gate", value: "production" }, reviewBy: "2027-01-15",
  };
  const write = (body: unknown) => request(app).post(`/api/companies/${companyId}/findings`).send(body as object);

  it.each(["owner", "trigger", "reviewBy"])("refuses a finding without %s", async (field) => {
    const res = await write({ ...finding, [field]: undefined });
    expect(res.status).toBe(422);
    expect(res.body.error).toContain(field);
  });

  it("merges a repeat finding, keeps the worst severity and reopens a fixed one", async () => {
    const first = await write(finding);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    await db.update(findings).set({ state: "fixed" }).where(eq(findings.id, first.body.id));
    const repeat = await write({ ...finding, severity: "S1" });
    expect(repeat.status).toBe(200);
    expect(repeat.body).toMatchObject({ id: first.body.id, severity: "S1", state: "open" });
    const list = await request(app).get(`/api/companies/${companyId}/findings`);
    expect(list.body).toHaveLength(1);
  });

  it("logs who created and who merged a finding", async () => {
    const first = await write(finding);
    await write({ ...finding, severity: "S1" });
    const rows = await db.select().from(activityLog).where(eq(activityLog.entityId, first.body.id));
    expect(rows.map((r) => r.action).sort()).toEqual(["finding.created", "finding.merged"]);
    expect(rows[0]).toMatchObject({ actorType: "agent", agentId, runId });
  });

  it.each([
    ["a low-trust agent", async () => {
      await db.update(agents).set({ permissions: { trustPreset: "low_trust_review" } }).where(eq(agents.id, agentId));
    }],
    ["a task_bridge key", async () => {
      keyScope = { kind: "task_bridge", parentIssueId: randomUUID() };
    }],
  ])("refuses %s on both findings routes", async (_name, restrict) => {
    const first = await write(finding);
    expect(first.status).toBe(201);
    await restrict();
    expect((await write({ ...finding, severity: "S1" })).status).toBe(403);
    expect((await request(app).get(`/api/companies/${companyId}/findings`)).status).toBe(403);
    const [row] = await db.select().from(findings).where(eq(findings.id, first.body.id));
    expect(row!.severity).toBe("S3");
  });

  it("migrates down and up again", async () => {
    const down = await readFile(new URL("../../../packages/db/src/rollback/0566_board_flow.down.sql", import.meta.url), "utf8");
    const connection = await db.$client.reserve();
    await connection.unsafe(down);
    connection.release();
    const state = await inspectMigrations(temp.connectionString);
    expect(state.status).toBe("needsMigrations");
    await applyPendingMigrations(temp.connectionString);
    expect((await create({ kvLabels: labels() })).status).toBe(201);
  });
});
