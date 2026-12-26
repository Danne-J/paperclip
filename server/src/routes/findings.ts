import { Router } from "express";
import type { Db } from "@paperclipai/db";
import { unprocessable } from "../errors.js";
import { findingInputSchema, listFindings, writeFinding } from "../services/board-flow.js";
import { assertCompanyAccess } from "./authz.js";

export function findingRoutes(db: Db) {
  const router = Router();

  router.post("/companies/:companyId/findings", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const parsed = findingInputSchema.safeParse(req.body);
    if (!parsed.success) {
      const fields = parsed.error.issues.map((i) => i.path.join(".") || i.message);
      throw unprocessable(`Finding refused: check ${fields.join(", ")}`, {
        code: "board_flow_finding_invalid",
        issues: parsed.error.issues,
      });
    }
    const { finding, created } = await writeFinding(db, companyId, parsed.data);
    res.status(created ? 201 : 200).json(finding);
  });

  router.get("/companies/:companyId/findings", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const { state, resourceKey } = req.query;
    res.json(await listFindings(db, companyId, {
      state: typeof state === "string" ? state : undefined,
      resourceKey: typeof resourceKey === "string" ? resourceKey : undefined,
    }));
  });

  return router;
}
