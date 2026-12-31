import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ApiError } from "@/api/api-error";
import { issuesApi, type IssueUpdateResponse } from "@/api/issues";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { bindAccount } from "@/lib/account-scope";
import { ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";
import { cn } from "@/lib/utils";

const MIN_REASON_LENGTH = 10;

export interface MissingEvidence {
  criterion: number;
  text: string;
}

/** The criteria that lack evidence when the server refused `done`, or null for any other error. */
export function missingEvidenceFromError(error: unknown): MissingEvidence[] | null {
  if (!(error instanceof ApiError) || error.status !== 422) return null;
  const details = (error.body as { details?: { code?: unknown; missing?: unknown } } | null)?.details;
  if (details?.code !== "acceptance_evidence_required" || !Array.isArray(details.missing)) return null;
  return details.missing as MissingEvidence[];
}

/** Resolves to the reason, or null when the person keeps the task open. */
type AskUnverifiedClose = (missing: MissingEvidence[]) => Promise<string | null>;
const UnverifiedCloseContext = createContext<AskUnverifiedClose | null>(null);

export function UnverifiedCloseProvider({ children }: { children: ReactNode }) {
  const client = useQueryClient();
  const [missing, setMissing] = useState<MissingEvidence[] | null>(null);
  const [reason, setReason] = useState("");
  const resolveRef = useRef<((reason: string | null) => void) | null>(null);
  const accountRef = useRef<ReturnType<typeof bindAccount> | null>(null);
  const finish = useCallback((value: string | null) => {
    const resolve = resolveRef.current;
    resolveRef.current = null;
    accountRef.current = null;
    setMissing(null);
    setReason("");
    resolve?.(value);
  }, []);
  const ask = useCallback<AskUnverifiedClose>((criteria) => {
    resolveRef.current?.(null);
    accountRef.current = bindAccount(client);
    setReason("");
    setMissing(criteria);
    return new Promise((resolve) => { resolveRef.current = resolve; });
  }, [client]);
  useEffect(() => {
    bindAccount(client);
    const unsubscribe = client.getQueryCache().subscribe(() => {
      if (accountRef.current && !accountRef.current.isCurrentScope()) finish(null);
    });
    return () => { unsubscribe(); resolveRef.current?.(null); };
  }, [client, finish]);
  const trimmed = reason.trim();

  return (
    <UnverifiedCloseContext.Provider value={ask}>
      {children}
      <Dialog open={missing !== null} onOpenChange={(open) => { if (!open) finish(null); }}>
        <DialogContent className="max-h-(--sz-calc-18) overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Close as not verified?</DialogTitle>
            <DialogDescription>These acceptance criteria have no observed evidence.</DialogDescription>
          </DialogHeader>
          <ul aria-label="Criteria without evidence" className="flex list-disc flex-col gap-2 pl-4 text-sm">
            {missing?.map((gap) => (
              <li key={gap.criterion} className={cn("break-words", ANALYTICS_WORK_CONTENT_CLASS)}>{gap.text}</li>
            ))}
          </ul>
          <div className="flex flex-col gap-2">
            <Label htmlFor="unverified-close-reason">Reason</Label>
            <Textarea
              id="unverified-close-reason"
              value={reason}
              maxLength={2000}
              onChange={(event) => setReason(event.target.value)}
            />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => finish(null)}>Keep open</Button>
            <Button disabled={trimmed.length < MIN_REASON_LENGTH} onClick={() => finish(trimmed)}>Close as not verified</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </UnverifiedCloseContext.Provider>
  );
}

/** Updates a task. If the server refuses `done` for lack of evidence, asks for a reason and resends with it. */
export function useUpdateTaskWithEvidenceCheck() {
  const ask = useContext(UnverifiedCloseContext);
  return useCallback(async (id: string, data: Record<string, unknown>): Promise<IssueUpdateResponse> => {
    try {
      return await issuesApi.update(id, data);
    } catch (error) {
      const missing = data.status === "done" ? missingEvidenceFromError(error) : null;
      const reason = missing && ask ? await ask(missing) : null;
      if (!reason) throw error;
      return issuesApi.update(id, { ...data, unverifiedCloseReason: reason });
    }
  }, [ask]);
}
