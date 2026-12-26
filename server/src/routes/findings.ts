import { Router, type Request } from "express";
import type { Db } from "@paperclipai/db";
import { forbidden, unprocessable } from "../errors.js";
import { findingInputSchema, listFindings, writeFinding } from "../services/board-flow.js";
import { accessService, logActivity } from "../services/index.js";
import { assertCompanyAccess, getActorInfo } from "./authz.js";

export function findingRoutes(db: Db) {
  const router = Router();
  const access = accessService(db);

  // The ledger lists unfixed weaknesses, so scoped and low-trust credentials stay out.
  async function assertLedgerAccess(req: Request, companyId: string) {
    assertCompanyAccess(req, companyId);
    const decision = await access.decide({
      actor: req.actor,
      action: "company_scope:read",
      resource: { type: "company", companyId },
    });
    if (!decision.allowed) throw forbidden("Findings are outside this actor's authorization boundary");
  }

  router.post("/companies/:companyId/findings", async (req, res) => {
    const companyId = req.params.companyId as string;
    await assertLedgerAccess(req, companyId);
    const parsed = findingInputSchema.safeParse(req.body);
    if (!parsed.success) {
      const fields = parsed.error.issues.map((i) => i.path.join(".") || i.message);
      throw unprocessable(`Finding refused: check ${fields.join(", ")}`, {
        code: "board_flow_finding_invalid",
        issues: parsed.error.issues,
      });
    }
    const { finding, created } = await writeFinding(db, companyId, parsed.data);
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: created ? "finding.created" : "finding.merged",
      entityType: "finding",
      entityId: finding.id,
      details: { class: finding.class, severity: finding.severity, state: finding.state },
    });
    res.status(created ? 201 : 200).json(finding);
  });

  router.get("/companies/:companyId/findings", async (req, res) => {
    const companyId = req.params.companyId as string;
    await assertLedgerAccess(req, companyId);
    const { state, resourceKey } = req.query;
    res.json(await listFindings(db, companyId, {
      state: typeof state === "string" ? state : undefined,
      resourceKey: typeof resourceKey === "string" ? resourceKey : undefined,
    }));
  });

  return router;
}
