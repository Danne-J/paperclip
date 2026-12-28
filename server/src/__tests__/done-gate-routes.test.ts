import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { activityLog, agents, companies, companyMemberships, createDb, heartbeatRuns, issueComments, issues } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { uniqueIssuePrefix } from "./helpers/issue-prefix.js";
import { errorHandler } from "../middleware/index.js";
import { headlessChannelsSchemasRoutes } from "../routes/headless-channels-schemas.js";
import { issueRoutes } from "../routes/issues.js";
import { documentService } from "../services/documents.js";
import { issueService } from "../services/issues.js";
import { buildHostServices } from "../services/plugin-host-services.js";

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
    // Same order as app.ts: the headless PATCH takes some requests before issueRoutes sees them.
    app.use("/api", headlessChannelsSchemasRoutes(db));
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
    expect(await read(id)).toMatchObject({ status: "done", kvLabels: { area: "auth", "paperclip.verification": "ej-verifierad" } });
    expect((await comments(id)).map((row) => [row.authorUserId, row.body])).toEqual([
      ["board-user", `**Stängd som ej verifierad.** Skäl: ${unverifiedCloseReason}`],
    ]);
    const [log] = await db.select().from(activityLog).where(and(eq(activityLog.entityId, id), eq(activityLog.action, "issue.updated")));
    expect(log).toMatchObject({ actorId: "board-user", details: { unverifiedCloseReason } });

    await issueService(db).update(id, { status: "todo" });
    expect((await read(id)).kvLabels).toEqual({ area: "auth" });
  });

  it.each(["in_progress", "in_review"] as const)("closes an %s card with a pending approval stage as not verified in one request", async (status) => {
    const [lander] = await db.insert(agents).values({
      companyId, name: "Lander", role: "devops", status: "idle", adapterType: "process", adapterConfig: {}, permissions: {},
    }).returning();
    const stageId = randomUUID();
    const executionPolicy = {
      mode: "normal", commentRequired: true,
      stages: [{ id: stageId, type: "approval", approvalsNeeded: 1, participants: [{ id: randomUUID(), type: "agent", agentId: lander!.id, userId: null }] }],
    };
    const id = await card({ executionPolicy });
    if (status === "in_review") {
      expect((await request(app).patch(`/api/issues/${id}`).send({ status: "in_review", comment: "Ready" })).status).toBe(200);
      expect((await read(id)).executionState).toMatchObject({ status: "pending", currentStageId: stageId });
    }
    actor = "session";
    const res = await close(id, { unverifiedCloseReason: "The demo host is retired" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await read(id)).toMatchObject({
      status: "done", executionState: null, kvLabels: { "paperclip.verification": "ej-verifierad" },
    });
  });

  describe("headless PATCH", () => {
    const headless = (id: string, body: Record<string, unknown>) =>
      request(app).patch(`/api/issues/${id}`).set("x-paperclip-actor-profile", "Closer").send(body);

    it("refuses an agent close that sends the profile header, and accepts it with evidence", async () => {
      const id = await card();
      const refused = await headless(id, { status: "done" });
      expect(refused.status, JSON.stringify(refused.body)).toBe(422);
      expect(refused.body.details).toMatchObject({ code: "acceptance_evidence_required" });
      expect(await read(id)).toMatchObject({ status: "in_progress", completedAt: null });
      await writeEvidence(id);
      const res = await headless(id, { status: "done" });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect((await read(id)).status).toBe("done");
    });

    it("refuses a board key close that sends labels", async () => {
      actor = "board_key";
      const id = await card();
      const res = await close(id, { labels: { verification: "verified" } });
      expect(res.status, JSON.stringify(res.body)).toBe(422);
      expect(res.body.details).toMatchObject({ code: "acceptance_evidence_required" });
      expect(await read(id)).toMatchObject({ status: "in_progress", kvLabels: {} });
    });

    it("does not let a caller write the not-verified marker, and removes it on reopen", async () => {
      actor = "board_key";
      const id = await card({ status: "done", kvLabels: { area: "auth", "paperclip.verification": "ej-verifierad" } });
      expect((await request(app).patch(`/api/issues/${id}`).send({ labels: { "paperclip.verification": "verified" } })).status).toBe(400);
      expect((await request(app).patch(`/api/issues/${id}`).send({ kvLabels: { "paperclip.verification": null } })).status).toBe(400);
      expect((await request(app).patch(`/api/issues/${id}`).send({ labels: { team: "core" } })).status).toBe(200);
      expect((await read(id)).kvLabels).toEqual({ area: "auth", team: "core", "paperclip.verification": "ej-verifierad" });
      expect((await request(app).patch(`/api/issues/${id}`).send({ status: "todo", labels: {} })).status).toBe(200);
      expect((await read(id)).kvLabels).toEqual({ area: "auth", team: "core" });
    });

    it("closes without evidence when the flag is off", async () => {
      delete process.env.PAPERCLIP_DONE_GATE_ENABLED;
      expect((await headless(await card(), { status: "done" })).status).toBe(200);
    });
  });

  it("does not let a plugin patch close as not verified, write the marker or change the origin", async () => {
    const bus = { forPlugin: () => ({ emit: async () => {}, subscribe: () => {} }) } as any;
    const plugin = buildHostServices(db, "plugin-record-id", "paperclip.missions", bus);
    const patch = (issueId: string, value: Record<string, unknown>) => plugin.issues.update({ issueId, companyId, patch: value as any });
    const id = await card();
    for (const extra of [{ closeAsNotVerified: true }, { signedInPerson: true }, { options: { closeAsNotVerified: true } }]) {
      await expect(patch(id, { status: "done", ...extra })).rejects.toMatchObject({ status: 422, details: { code: "acceptance_evidence_required" } });
    }
    await expect(patch(id, { description: "x", actorUserId: "board-user" })).rejects.toMatchObject({ details: { code: "acceptance_criteria_locked" } });
    await patch(id, { kvLabels: { area: "auth", "paperclip.verification": "ej-verifierad" } });
    expect(await read(id)).toMatchObject({ status: "in_progress", kvLabels: { area: "auth" } });
    expect((await read(id)).kvLabels).not.toHaveProperty("paperclip.verification");
    const manual = await card({ description: "No criteria" });
    await expect(patch(manual, { originKind: "plugin:paperclip.missions" })).rejects.toMatchObject({ details: { code: "acceptance_criteria_locked" } });
  });

  describe("stated criteria", () => {
    const description = "Intro\n\n## Done when\n- one\n- two\n- three";
    // An empty label patch is enough to send the request through the headless handler.
    const edit = (id: string, next: string | null, headless = false) =>
      request(app).patch(`/api/issues/${id}`).send({ description: next, ...(headless ? { labels: {} } : {}) });

    it.each([["agent", false], ["agent", true], ["board_key", false], ["board_key", true]] as const)(
      "keeps them when %s edits the description (headless: %s)", async (source, headless) => {
        actor = source;
        const id = await card({ description });
        for (const next of ["x", null, "## Done when\n- one\n- two", "## Done when\n- one\n- 2\n- three", "## Done when\n- new\n- one\n- two\n- three"]) {
          const res = await edit(id, next, headless);
          expect(res.status, JSON.stringify([next, res.body])).toBe(422);
          expect(res.body.details).toMatchObject({ code: "acceptance_criteria_locked" });
        }
        expect((await read(id)).description).toBe(description);
        const added = "New intro\n\n## Done when\n- [x] one\n- two\n- three\n- four";
        const res = await edit(id, added, headless);
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect((await read(id)).description).toBe(added);
      });

    describe("text below a criterion", () => {
      const detailed = [
        "## Acceptance", "All of these:", "- Refuses:", "  - board keys", "  - agent keys", "- Answers", "```", "expected 422", "```",
        "- Writes a row", "with the actor", "", "## Notes", "free text",
      ].join("\n");

      it.each([
        ["a nested item is removed", "  - board keys\n", "", 1],
        ["a nested item is added", "  - agent keys\n", "  - agent keys\n  - only on demo\n", 1],
        ["a code block changes", "expected 422", "expected 200", 2],
        ["a code block is removed", "```\nexpected 422\n```\n", "", 2],
        ["a continuation line is removed", "with the actor\n", "", 3],
        ["a continuation line changes", "with the actor", "if possible", 3],
        ["the text before the list changes", "All of these:", "One of these:", 1],
        ["a heading cuts the section short", "  - board keys", "## Notes\n  - board keys", 2],
      ])("refuses the edit when %s", async (_name, from, to, criterion) => {
        const next = detailed.replace(from, to);
        expect(next).not.toBe(detailed);
        const id = await card({ description: detailed });
        for (const source of ["agent", "board_key"] as const) {
          for (const headless of [false, true]) {
            actor = source;
            const res = await edit(id, next, headless);
            expect(res.status, JSON.stringify(res.body)).toBe(422);
            expect(res.body.details).toEqual({ code: "acceptance_criteria_locked", criterion });
          }
        }
        expect((await read(id)).description).toBe(detailed);
        actor = "session";
        expect((await edit(id, next)).status).toBe(200);
      });

      it("allows a tick, a new criterion last, and other text", async () => {
        actor = "agent";
        const id = await card({ description: detailed });
        const next = detailed.replace("- Refuses:", "* [x] Refuses:").replace("with the actor\n", "with the actor\n- Logs it\n").replace("free text", "edited");
        const res = await edit(id, next);
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect((await read(id)).description).toBe(next);
      });

      it.each([
        ["only a code block", "Acceptance:\n```\nexpected 422\n```"],
        ["prose and a code block", "Acceptance: it answers\n```\nexpected 422\n```"],
      ])("covers a section with %s", async (_name, description) => {
        actor = "agent";
        const id = await card({ description });
        const res = await edit(id, description.replace("422", "200"));
        expect(res.status, JSON.stringify(res.body)).toBe(422);
        expect(res.body.details).toEqual({ code: "acceptance_criteria_locked", criterion: 1 });
      });
    });

    it("lets a signed-in person change them, and anyone when the flag is off", async () => {
      actor = "session";
      const id = await card({ description });
      expect((await edit(id, "## Done when\n- one")).status).toBe(200);
      expect((await edit(id, "## Done when\n- 1", true)).status).toBe(200);
      actor = "agent";
      expect((await edit(id, "x")).status).toBe(422);
      delete process.env.PAPERCLIP_DONE_GATE_ENABLED;
      expect((await edit(id, "x")).status).toBe(200);
    });
  });
});
