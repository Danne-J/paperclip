-- One-off stop receipts for cancelled legacy runs that block pause (TRY-4896).
-- Dry run unless -v apply=1. Run on the server host:
--   psql "$DATABASE_URL" -v boot="$(uptime -s)" [-v apply=1] -f scripts/backfill-legacy-stop-proof.sql
-- A run qualifies if the host rebooted after it finished (no process survives), or it was
-- never handed off to an adapter and recorded no execution events.
\set ON_ERROR_STOP on
\if :{?apply}
\else
  \set apply 0
\endif
begin;

-- Selection only reads, so a dry run takes no row locks.
create temp table candidates on commit drop as
  select r.id, r.agent_id,
    case when r.finished_at < :'boot'::timestamptz then 'host_rebooted' else 'never_dispatched' end as kind
  from heartbeat_runs r
  where r.status = 'cancelled' and r.runtime_mode = 'legacy'
    and r.started_at is not null and r.finished_at is not null
    and r.process_pid is null and r.process_group_id is null
    and coalesce(r.result_json #>> '{executionCancellation,state}', '') <> 'acknowledged'
    and not coalesce(r.result_json ? 'legacyStopProof', false)
    and (r.controller_lease_expires_at is null or r.controller_lease_expires_at <= now())
    and (r.finished_at < :'boot'::timestamptz or (
      r.usage_json #>> '{budgetDispatch,handedOffAt}' is null
      and r.session_id_after is null and r.native_session_id is null
      and not exists (
        select 1 from heartbeat_run_events e
        where e.company_id = r.company_id and e.run_id = r.id
          and (e.source_event_id is not null or e.event_type in (
            'adapter.invoke', 'runner.process_start_requested', 'runner.process_identity', 'harness.ready',
            'session.started', 'session.resumed', 'session.updated', 'turn.started', 'provider.event',
            'provider.rpc_result', 'tool.execution.started')))));

select a.name, c.kind, count(*) from candidates c join agents a on a.id = c.agent_id group by 1, 2 order by 1, 2;

\if :apply
  update heartbeat_runs r set result_json = coalesce(r.result_json, '{}'::jsonb)
    || jsonb_build_object('legacyStopProof', jsonb_build_object(
      'kind', c.kind, 'recordedAt', now(), 'source', 'backfill-TRY-4896'))
  from candidates c where r.id = c.id and r.status = 'cancelled';
\endif

\if :apply
  commit;
\else
  rollback;
  \echo 'Dry run: nothing written. Re-run with -v apply=1.'
\endif
