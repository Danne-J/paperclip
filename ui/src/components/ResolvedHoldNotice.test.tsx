// @vitest-environment jsdom
import type { ExecutionBlocker } from "@paperclipai/shared";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ResolvedHoldNotice } from "./ExecutionBlockerNotice";

const blocker: ExecutionBlocker = {
  recoveryActionId: "action-1", runId: "run-1", agentId: null, cause: "legacy_execution_requires_reconciliation",
  nextAction: 'A board user can release it: actionId "action-1", outcome "restored".', requiresBoardReconciliation: true,
} as ExecutionBlocker;

describe("ResolvedHoldNotice", () => {
  it("shows the resolved hold and its release on the task", () => {
    const html = renderToStaticMarkup(<ResolvedHoldNotice blocker={blocker} />);
    expect(html).toContain("This task is still on hold.");
    expect(html).toContain("actionId &quot;action-1&quot;");
  });

  it.each([null, { ...blocker, requiresBoardReconciliation: undefined }])("stays hidden without a resolved hold", (value) => {
    expect(renderToStaticMarkup(<ResolvedHoldNotice blocker={value} />)).toBe("");
  });
});
