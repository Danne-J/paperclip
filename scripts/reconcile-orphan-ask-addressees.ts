/**
 * TRY-4270 one-off reconciliation: pending ask_user_questions interactions that
 * were created with no addressee (user or agent) and therefore reach nobody.
 *
 *   pnpm tsx scripts/reconcile-orphan-ask-addressees.ts --dry-run [--company <id>]
 *   pnpm tsx scripts/reconcile-orphan-ask-addressees.ts [--company <id>]
 *
 * Orphan = status 'pending', no addressee, dismissed_at IS NULL.
 * Per row, resolved human = the issue's assignee user if an active member of the
 * company, else the company's earliest-created active owner:
 *  - issue not terminal: set addressee_user_id to the resolved human.
 *  - issue done/cancelled: set dismissed_at + dismissed_by_user_id; status and
 *    addressee are untouched (the row stays in history, out of the queue).
 * Rows are never deleted or cancelled. One activity row (old/new/reason) is
 * written per change in the same transaction. After a real run the script
 * asserts no orphan is left and exits non-zero on mismatch. Idempotent.
 */
import { and, eq, isNull } from "../server/node_modules/drizzle-orm/index.js";
import { pathToFileURL } from "node:url";
import { activityLog, companyMemberships, createDb, issueThreadInteractions, issues } from "../packages/db/src/index.js";
import type { Db } from "../packages/db/src/index.js";
import { loadConfig } from "../server/src/config.js";

const TERMINAL = new Set(["done", "cancelled"]);

export interface ReconcileResult {
  scanned: number;
  ids: string[];
  remainingOrphans: number;
  assigned: number;
  dismissed: number;
  unresolved: number;
}

async function activeAssignee(db: Db, companyId: string, userId: string | null) {
  if (!userId) return null;
  const [row] = await db
    .select({ id: companyMemberships.id })
    .from(companyMemberships)
    .where(and(
      eq(companyMemberships.companyId, companyId),
      eq(companyMemberships.principalType, "user"),
      eq(companyMemberships.principalId, userId),
      eq(companyMemberships.status, "active"),
    ))
    .limit(1);
  return row ? userId : null;
}

async function companyOwner(db: Db, companyId: string, cache: Map<string, string | null>) {
  if (cache.has(companyId)) return cache.get(companyId)!;
  const [row] = await db
    .select({ principalId: companyMemberships.principalId })
    .from(companyMemberships)
    .where(and(
      eq(companyMemberships.companyId, companyId),
      eq(companyMemberships.principalType, "user"),
      eq(companyMemberships.membershipRole, "owner"),
      eq(companyMemberships.status, "active"),
    ))
    .orderBy(companyMemberships.createdAt)
    .limit(1);
  const owner = row?.principalId ?? null;
  cache.set(companyId, owner);
  return owner;
}

export async function reconcileOrphanAskAddressees(
  db: Db,
  options: { dryRun: boolean; companyId?: string | null; log?: (line: string) => void },
): Promise<ReconcileResult> {
  const log = options.log ?? (() => {});
  const result: ReconcileResult = { scanned: 0, ids: [], remainingOrphans: 0, assigned: 0, dismissed: 0, unresolved: 0 };
  const owners = new Map<string, string | null>();
  const conditions = [
    eq(issueThreadInteractions.status, "pending"),
    isNull(issueThreadInteractions.addresseeUserId),
    isNull(issueThreadInteractions.addresseeAgentId),
    isNull(issueThreadInteractions.dismissedAt),
  ];
  if (options.companyId) conditions.push(eq(issueThreadInteractions.companyId, options.companyId));
  const orphans = await db
    .select({
      id: issueThreadInteractions.id,
      companyId: issueThreadInteractions.companyId,
      issueId: issueThreadInteractions.issueId,
      issueStatus: issues.status,
      assigneeUserId: issues.assigneeUserId,
    })
    .from(issueThreadInteractions)
    .innerJoin(issues, eq(issues.id, issueThreadInteractions.issueId))
    .where(and(...conditions));
  result.scanned = orphans.length;

  for (const row of orphans) {
    const human = (await activeAssignee(db, row.companyId, row.assigneeUserId)) ?? (await companyOwner(db, row.companyId, owners));
    if (!human) {
      result.unresolved++;
      log(`SKIP ${row.id} (issue ${row.issueId}): no assignee user or company owner`);
      continue;
    }
    const terminal = TERMINAL.has(row.issueStatus);
    const reason = terminal
      ? "orphan ask on closed issue: dismissed, status untouched"
      : "orphan ask: addressee set to issue assignee user or company owner";
    if (terminal) result.dismissed++; else result.assigned++;
    result.ids.push(row.id);
    log(`${options.dryRun ? "WOULD " : ""}${terminal ? "DISMISS" : "ASSIGN"} ${row.id} (issue ${row.issueId}, ${row.issueStatus}) -> ${human}`);
    if (options.dryRun) continue;
    await db.transaction(async (tx) => {
      const patch = terminal
        ? { dismissedAt: new Date(), dismissedByUserId: human }
        : { addresseeUserId: human };
      const updated = await tx
        .update(issueThreadInteractions)
        .set(patch)
        .where(and(
          eq(issueThreadInteractions.id, row.id),
          eq(issueThreadInteractions.status, "pending"),
          isNull(issueThreadInteractions.addresseeUserId),
          isNull(issueThreadInteractions.addresseeAgentId),
          isNull(issueThreadInteractions.dismissedAt),
        ))
        .returning({ id: issueThreadInteractions.id });
      if (updated.length === 0) return;
      await tx.insert(activityLog).values({
        companyId: row.companyId,
        actorType: "system",
        actorId: "reconcile-orphan-ask-addressees",
        action: "issue.thread_interaction_addressee_reconciled",
        entityType: "issue",
        entityId: row.issueId,
        details: {
          interactionId: row.id,
          issueStatus: row.issueStatus,
          oldAddresseeUserId: null,
          newAddresseeUserId: terminal ? null : human,
          oldDismissedAt: null,
          newDismissedByUserId: terminal ? human : null,
          dismissed: terminal,
          reason,
          ticket: "TRY-4270",
        },
      });
    });
  }
  if (!options.dryRun) {
    const remaining = await db
      .select({ id: issueThreadInteractions.id })
      .from(issueThreadInteractions)
      .where(and(...conditions));
    result.remainingOrphans = remaining.length;
  }
  return result;
}

function parseFlag(name: string): string | null {
  const index = process.argv.indexOf(name);
  if (index < 0) return null;
  const value = process.argv[index + 1];
  return value && !value.startsWith("--") ? value : null;
}

async function main() {
  const config = loadConfig();
  const dbUrl =
    process.env.DATABASE_URL?.trim()
    || config.databaseUrl
    || `postgres://paperclip:paperclip@127.0.0.1:${config.embeddedPostgresPort}/paperclip`;
  const db = createDb(dbUrl);
  const dryRun = process.argv.includes("--dry-run");
  const result = await reconcileOrphanAskAddressees(db, {
    dryRun,
    companyId: parseFlag("--company"),
    log: (line) => console.log(line),
  });
  console.log(
    `${dryRun ? "[dry-run] would touch" : "touched"} ${result.assigned + result.dismissed} of ${result.scanned} orphan asks ` +
    `(assign=${result.assigned}, dismiss=${result.dismissed}, unresolved=${result.unresolved})`,
  );
  if (!dryRun) {
    const touched = result.assigned + result.dismissed;
    // Mismatch is a failed run, not a partial success.
    if (result.remainingOrphans !== 0 || touched !== result.scanned) {
      console.error(`ASSERTION FAILED: remaining orphans=${result.remainingOrphans}, touched=${touched}, snapshot=${result.scanned}`);
      process.exitCode = 3;
    }
  }
  if (dryRun) console.log(`ids: ${result.ids.join(",")}`);
  await db.$client.end({ timeout: 1 });
  if (result.unresolved > 0 && !process.exitCode) process.exitCode = 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
