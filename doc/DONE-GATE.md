# Done gate: observed evidence before `done`

## Turning it on

The gate is behind `PAPERCLIP_DONE_GATE_ENABLED=true` (default off). Before you turn it on, tell every agent and every script that closes tasks about the evidence document below. A close without it fails.

## Rule

A task can become `done` only when each acceptance criterion has observed behavior recorded on the task. A merge, an ancestor commit or green CI does not count.

- The criteria come from the stored task description: `Done when`, `Acceptance` (`criteria`), `Definition of done`, `DoD`, `Klart när` or `Acceptans(kriterier)`, as a heading or a lead-in such as `**Acceptance:**`. Each top-level list item is one criterion. Without a list, the whole text is one criterion.
- A manual task that states no criteria needs one entry, numbered 1, for the task's result.
- Tasks that Paperclip creates (routine runs, recovery and so on) are checked only if their description states criteria.

## Evidence document

Write the task document with the key `evidence` (`PUT /api/issues/{issueId}/documents/evidence`), then set the status. Use one section per criterion, numbered in the order the description states them:

~~~markdown
## 1. An unknown key is refused

- Command: `curl -si -H 'Authorization: Bearer bad' https://app.example.com/v1/me`
- Environment: demo
- SHA: 1d5bb538
- Observed at: 2026-12-28T09:14:00Z
- Output:

```
HTTP/2 401
```
~~~

Swedish names also work: `Kommando` or `Anrop`, `Miljö`, `Tidpunkt`, `Utdata`.

An entry is refused when:

- a field is empty;
- the SHA is not 7 to 64 hex characters, or is all zeros;
- the time is not ISO with a zone, is in the future, or is before the task was created;
- the command only reads merge or CI state (`git log`, `git merge-base`, `gh pr`, `gh run` and similar), or the environment is `CI`, `GitHub` or `main`.

## Refusal

HTTP 422 with `details.code` `acceptance_evidence_required` and `details.missing`: the criterion number, its text and the problems found. The check runs before the status write. The status does not change and no comment is posted.

A native run that reports `done` without evidence gets the same message and can correct it in the same run.

## Closing as not verified

Only a person signed in to the web app can do this. When the gate refuses their `done`, the app asks for a reason. The API field is `unverifiedCloseReason` (10 to 2000 characters) together with `status: "done"`. API keys get 403, including keys that belong to a person, because bots use them.

The task gets the label `verification=ej-verifierad`, a comment with the reason, and the reason in the activity log. The label is removed when the task is reopened.

## Limits

- The gate checks that evidence is present and has the right shape. It does not run the command or check that the output proves the criterion.
- An edit to the description before the close changes the criteria. The edit is in the activity log.
- Evidence from before a reopening still counts. Update the document when a task is reopened.
- A task created directly as `done` is not checked.

## Rollback

Remove the flag and restart. There is no schema change.
