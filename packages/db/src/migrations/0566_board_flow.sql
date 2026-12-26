-- paperclip:migration-compat online_compatible: new tables only; the trigger on issues touches issue_flow rows that the previous release never writes, and CREATE TRIGGER holds its lock only briefly.
--> statement-breakpoint
CREATE TABLE "findings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"fingerprint" text NOT NULL,
	"class" text NOT NULL,
	"resource_key" text NOT NULL,
	"path" text NOT NULL,
	"symbol" text DEFAULT '' NOT NULL,
	"severity" text NOT NULL,
	"owner" text NOT NULL,
	"trigger_kind" text NOT NULL,
	"trigger_value" text NOT NULL,
	"review_by" date NOT NULL,
	"state" text DEFAULT 'open' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "findings_severity_check" CHECK ("findings"."severity" in ('S1', 'S2', 'S3', 'S4')),
	CONSTRAINT "findings_trigger_kind_check" CHECK ("findings"."trigger_kind" in ('path_touched', 'release_gate', 'date', 'recurrence')),
	CONSTRAINT "findings_required_text_check" CHECK (btrim("findings"."owner") <> '' and btrim("findings"."trigger_value") <> ''),
	CONSTRAINT "findings_state_check" CHECK ("findings"."state" in ('open', 'promoted', 'accepted', 'fixed', 'rejected'))
);
--> statement-breakpoint
CREATE TABLE "issue_flow" (
	"issue_id" uuid PRIMARY KEY NOT NULL,
	"company_id" uuid NOT NULL,
	"type" text NOT NULL,
	"resource_key" text NOT NULL,
	"wait_kind" text,
	"wait_ref" text,
	"head_sha" text,
	"closed_at" timestamp with time zone,
	CONSTRAINT "issue_flow_type_check" CHECK ("issue_flow"."type" in ('change', 'window', 'decision', 'incident')),
	CONSTRAINT "issue_flow_wait_kind_check" CHECK ("issue_flow"."wait_kind" in ('artifact', 'person', 'window'))
);
--> statement-breakpoint
ALTER TABLE "findings" ADD CONSTRAINT "findings_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_flow" ADD CONSTRAINT "issue_flow_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_flow" ADD CONSTRAINT "issue_flow_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "findings_company_fingerprint_uq" ON "findings" USING btree ("company_id","fingerprint");--> statement-breakpoint
CREATE INDEX "findings_company_state_review_by_idx" ON "findings" USING btree ("company_id","state","review_by");--> statement-breakpoint
CREATE UNIQUE INDEX "issue_flow_open_window_uq" ON "issue_flow" USING btree ("company_id","resource_key") WHERE "issue_flow"."type" = 'window' and "issue_flow"."closed_at" is null;--> statement-breakpoint
CREATE FUNCTION "issue_flow_sync_closed"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	IF NEW.status IN ('done', 'cancelled') THEN
		UPDATE "issue_flow" SET "closed_at" = now() WHERE "issue_id" = NEW.id AND "closed_at" IS NULL;
	ELSE
		-- A reopened window stays closed if a newer window took the resource.
		UPDATE "issue_flow" f SET "closed_at" = NULL WHERE f."issue_id" = NEW.id AND f."closed_at" IS NOT NULL
			AND NOT (f."type" = 'window' AND EXISTS (
				SELECT 1 FROM "issue_flow" o WHERE o."company_id" = f."company_id" AND o."resource_key" = f."resource_key"
					AND o."type" = 'window' AND o."closed_at" IS NULL));
	END IF;
	RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "issue_flow_sync_closed" AFTER UPDATE OF "status" ON "issues"
	FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status)
	EXECUTE FUNCTION "issue_flow_sync_closed"();
