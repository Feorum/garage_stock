# Garage_stock

- Garage is a PWA for the owner and mechanics. Managers work in Google Sheets; do not add a manager app. Keep the manager-facing ALFORT sheet separate from the owner's finance workbook.
- Use a separate branch or worktree from current `origin/main` when the main checkout has unrelated changes. Do not stash, overwrite or revert someone else's work. Do not push to `main`, deploy, apply real migrations, issue real acts, mark real payments, or write to a live sheet unless the user specifically asks for that action.
- Match ALFORT visits by verified VIN and visit identity, not row number. Preserve manager notes and historical records. A sheet completion checkbox is not evidence of payment.
- An issued act keeps its frozen amount. Keep customer receipts, mechanic/contractor accruals and actual payouts separate. Use integer kopeks and Europe/Minsk business dates. Unknown amounts and unrecorded statuses are not zero or unpaid. Mechanics may see only their own authorized payouts, never another person's amounts or owner totals.
- Use synthetic fixtures for tests. Keep real VINs, workbooks, credentials and payments out of source, tests and logs.

## Checks

- Every change: `npm run check:garage`.
- UI or service worker: `npm run check:garage -- browser`. For affected workflows, use the actual owner/mechanic entry point, not just component output.
- SQL, permissions, pay, acts or Sheets sync: `npm run check:garage -- db`. For finance use the fast SQL check `npm run check:garage -- finance` first, then the full suite before merge. For workbook import add `npm run check:garage -- ledger`. Run the affected browser checks as well when the UI changes. See [check setup](docs/garage-checks.md).
- For routine work use one implementing agent. For finance, data ownership or exclusive Sheets writeback, request an independent `garage_reviewer` review before merging. Give it the affected diff and acceptance criteria; treat its findings as input, not as proof. The primary agent runs final checks and resolves findings.
- Report what ran and passed, what was skipped and why, and distinguish isolated checks, a verified deployment and real-account acceptance. Do not present one as proof of the others.

## Agent skills

### Issue tracker

Track issues and specs in GitHub Issues for `Feorum/garage_stock`. See [issue tracker conventions](docs/agents/issue-tracker.md).

### Triage labels

Use the [default triage labels](docs/agents/triage-labels.md).

### Domain docs

Use the root glossary and decision records as a single domain context. See [domain documentation](docs/agents/domain.md).
