import { sql } from "drizzle-orm";
import { check, date, index, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { issues } from "./issues.js";

export const findings = pgTable(
  "findings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    fingerprint: text("fingerprint").notNull(),
    class: text("class").notNull(),
    resourceKey: text("resource_key").notNull(),
    path: text("path").notNull(),
    symbol: text("symbol").notNull().default(""),
    severity: text("severity").notNull(),
    owner: text("owner").notNull(),
    triggerKind: text("trigger_kind").notNull(),
    triggerValue: text("trigger_value").notNull(),
    reviewBy: date("review_by").notNull(),
    state: text("state").notNull().default("open"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    fingerprintUq: uniqueIndex("findings_company_fingerprint_uq").on(table.companyId, table.fingerprint),
    reviewByIdx: index("findings_company_state_review_by_idx").on(table.companyId, table.state, table.reviewBy),
    severityCheck: check("findings_severity_check", sql`${table.severity} in ('S1', 'S2', 'S3', 'S4')`),
    triggerKindCheck: check(
      "findings_trigger_kind_check",
      sql`${table.triggerKind} in ('path_touched', 'release_gate', 'date', 'recurrence')`,
    ),
    requiredTextCheck: check(
      "findings_required_text_check",
      sql`btrim(${table.owner}) <> '' and btrim(${table.triggerValue}) <> ''`,
    ),
    stateCheck: check("findings_state_check", sql`${table.state} in ('open', 'promoted', 'accepted', 'fixed', 'rejected')`),
  }),
);

export const issueFlow = pgTable(
  "issue_flow",
  {
    issueId: uuid("issue_id").primaryKey().references(() => issues.id, { onDelete: "cascade" }),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    type: text("type").notNull(),
    resourceKey: text("resource_key").notNull(),
    waitKind: text("wait_kind"),
    waitRef: text("wait_ref"),
    headSha: text("head_sha"),
    closedAt: timestamp("closed_at", { withTimezone: true }),
  },
  (table) => ({
    openWindowUq: uniqueIndex("issue_flow_open_window_uq")
      .on(table.companyId, table.resourceKey)
      .where(sql`${table.type} = 'window' and ${table.closedAt} is null`),
    typeCheck: check("issue_flow_type_check", sql`${table.type} in ('change', 'window', 'decision', 'incident')`),
    waitKindCheck: check("issue_flow_wait_kind_check", sql`${table.waitKind} in ('artifact', 'person', 'window')`),
  }),
);
