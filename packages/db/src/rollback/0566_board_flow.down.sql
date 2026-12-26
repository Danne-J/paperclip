-- Rollback for 0566_board_flow. Turn off PAPERCLIP_BOARD_FLOW_WRAPPER_ENABLED and deploy the
-- previous code first. Export findings before running this: the rows are dropped.
BEGIN;
DROP TRIGGER IF EXISTS "issue_flow_sync_closed" ON "issues";
DROP FUNCTION IF EXISTS "issue_flow_sync_closed"();
DROP TABLE IF EXISTS "issue_flow";
DROP TABLE IF EXISTS "findings";
DELETE FROM "drizzle"."__drizzle_migrations" WHERE hash = 'd5c207436e68292308b90a05b301b90708db5f19e54bd775825263bccb92a318';
COMMIT;
