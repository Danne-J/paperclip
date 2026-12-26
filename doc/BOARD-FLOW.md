# Board flow v1: creation wrapper and findings ledger

## Turning it on

The card rules are behind `PAPERCLIP_BOARD_FLOW_WRAPPER_ENABLED=true` (default off). The findings API does not depend on the flag.
Before you turn it on, tell every agent about the labels below. A create without them fails.

## Card rules

They apply to cards that an agent creates through `POST /companies/{companyId}/issues`, `POST /issues/{id}/children`, the `create_task` tool, `POST /companies/{companyId}/channels/posts` (actionable posts) and `POST /companies/{companyId}/issues/batch`. The batch endpoint names the field `labels`; the others name it `kvLabels`.

| Label | Required | Value |
|---|---|---|
| `resource` | yes | What the card changes |
| `action` | yes | What it does to the resource |
| `reason` | yes | `acceptance`, `operator`, `incident` or `epic` |
| `flow_type` | no | `change` (default), `window`, `decision`, `incident` (default for reason `incident`) |
| `wait_kind`, `wait_ref` | for `blocked` | `artifact` or `window`, and the ID or identifier of an open card |
| `head_sha` | no | Commit under work |

All refusals are HTTP 422 with `details.code`:

- `board_flow_duplicate`: an open card has the same `resource` and `action` (case and outer spaces are ignored). `details.existingIssue` names it.
- `board_flow_window_exists`: the resource has an open window card.
- `board_flow_wait_ref_required`, `board_flow_wait_ref_unresolved`, `board_flow_wait_not_blocking`: a `blocked` card must wait on an open card. `blockedByIssueIds` with an open card also satisfies this. A `wait_ref` is added as a blocker.
- `board_flow_labels_required`, `board_flow_invalid_label`.

Each accepted card gets an `issue_flow` row. A database trigger sets `closed_at` when the card becomes `done` or `cancelled`.

## Not enforced

- Updates: a change to `blocked`, or to the `resource` or `action` labels, is not checked and does not update `issue_flow`.
- Scheduled channel posts.
- Tasks from an accepted `suggest_tasks` card, native status-decision delegation, and external-agent (Muse, Dot) task creation. These requests carry no labels.
- Tasks created by a `create_issue` decision effect.
- Cards that a plugin creates, including ones that name an agent as the actor.
- System-generated cards (routines, recovery, watchdogs, reviews, status and summary cards) and cards that people create.

## Findings

`POST /companies/{companyId}/findings`

```json
{"class":"style","repo":"example-repo","path":"src/a.ts","symbol":"parse","severity":"S3",
 "owner":"reviewer","trigger":{"kind":"date","value":"2027-01-15"},"reviewBy":"2027-01-15"}
```

- Send exactly one of `repo` or `host`. `resourceKey` defaults to that value. `symbol` is optional.
- `severity` is `S1` to `S4`. `trigger.kind` is `path_touched`, `release_gate`, `date` or `recurrence`.
- The fingerprint is a hash of class, repo or host, path and symbol. A repeat returns the same row with status 200. It keeps the more severe rating and reopens a `fixed` row. There is no cap.
- `GET /companies/{companyId}/findings?state=&resourceKey=` lists rows.
- Both routes need company-wide read access. Low-trust agents and `task_bridge` keys get 403.
- Each write is in the activity log as `finding.created` or `finding.merged`.
- There is no API to change the state or delete a finding.

## Rollback

1. Remove the flag and restart. This alone stops all card refusals.
2. To remove the schema, deploy the previous code, export the findings, then run `packages/db/src/rollback/0566_board_flow.down.sql` with `psql`.
