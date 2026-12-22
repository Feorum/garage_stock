# Automatic website deployment

The live site is https://feorum.github.io/garage_stock/. Every push to `main`
runs `.github/workflows/deploy-pages.yml`. Successful checks build and publish
the website at the same address. A manual run from `main` is also available in
the repository's **Actions → Test and deploy Pages** page.

## Repository configuration

In **Settings → Secrets and variables → Actions → Variables**, configure:

| Repository variable | Value |
| --- | --- |
| `SUPABASE_URL` | Existing HTTPS project origin used by the live browser client |
| `SUPABASE_PUBLISHABLE_KEY` | Existing public `sb_publishable_...` browser key |

These values are public browser configuration. The builder rejects private
service-role and secret keys. No production database password, Google credential
or Supabase Management API token belongs in this workflow.

Set **Settings → Pages → Source** to **GitHub Actions**. The `github-pages`
environment must allow branch `main` to deploy. Keep HTTPS and the existing site
address. The historical `gh-pages` branch is retained as an earlier publication;
new releases use the tested Actions artifact.

## What runs

1. Check out the triggering commit with read-only repository access and no saved
   Git credentials. Official Actions are pinned to immutable commit SHAs.
2. Install the locked frontend packages with Node.js 24, run TypeScript in strict
   mode, and run the integration, database and release-format checks.
3. Build both HTML entry points with Vite for `/garage_stock/`. Package the public
   module graphs and fixed app icons from a fresh staging directory. Pull requests
   and manual runs on another branch use synthetic settings.
4. Run the Chromium workflows against the built artifact and the team workflow
   against an isolated PostgreSQL database. The cache test builds the historical
   release at `5b89aa5` from Git, keeps its app open across an upgrade, checks the
   new shell offline, then switches the site back and verifies rollback.
5. Record the SHA-256 of `release.json`, upload the tested `dist/`, and deploy it
   with the job's temporary Pages/OIDC token. Deployments are serialized.
6. Fetch the live manifest and verify its digest, commit and cache identity.
   Download each entry and verify its SHA-256, with bounded retries for CDN
   propagation. A failed verification is visible in the Actions run.

A failure before publication leaves the previous site running. A failure in the
final live check means publication was attempted and needs inspection in the
run log; check the release manifest before deciding to roll back.

Database migrations, Edge Functions and the private Google reader are released
separately. Coordinate compatible backend changes before a dependent frontend
release. Pushing SQL or Edge source through this workflow does not apply it to
production.

The mechanic account screen and name sign-in require migration
`20261126175607_profile_login_names.sql` and the `garage-accounts` Edge Function.
The function verifies passwords with Supabase Auth. Account administration
requires a verified current Owner session. The function holds its Auth Admin
credential only in the Edge runtime. The public bundle uses the publishable key.

Apply `20261126180356_wrapping_payroll_steps.sql` before publishing the wrapping
payout changes. This keeps preparation and heating on completed wrapping work
and preserves the calculation scope captured in older closed orders.

For completion-feedback releases, apply migrations `20261116203155`,
`20261116203249` and `20261116203339` in order after preserving a verified
private snapshot. Deploy all `pull-manager-sheets` dependencies, including
`feedback.ts`, before the frontend. Existing read-only workers remain compatible.
Then update the private Google project's `Code.gs`, `Feedback.gs` and manifest,
and run `install()` with the Owner's one-time Google edit authorization.
Verify the next two reads: first writes matched I/J output, second confirms it
without a new request, task, completion or source-progress conflict. Never
place the reader's source key or private backup in the published artifact.

Migration `20261116210237` shortens only the displayed completion text. It keeps
the completion timestamps in the database and retains earlier issued blocks so
the next sync safely replaces the old display. The current writer expands only
rows whose completion Notes changed; unrelated row heights remain untouched.

Apply `20261206072500_grouped_act_prices.sql` before publishing the grouped
completion-act release. New acts show work-group subtotals from the customer
price snapshot, including negotiated allocations and explicit zero amounts.
If the work is unpriced, fix the prices in the Owner workspace before issuing.
Previously issued act numbers retain their original format. This migration
does not edit existing documents or consume an act number.

## Owner finance and the private workbook

For the unified Owner journal use the [four migration steps and rollback procedure](owner-reports.md#порядок-обновления).
The journal release follows the mechanic week preferences migration `20261222034541`. Deploy the site only after
the four database changes are in place and the schema cache exposes the new functions. The existing private
workbook and the ALFORT reader need no release for this change.

The four finance migrations from `20261207153000` through `20261207161835` precede the matching web release. The first captures provable prices from issued documents. Compare the original document, allocation and payroll records before and after the upgrade. Issuance alone leaves payment status unmarked.

Migration `20261207172642` and the `garage-workbook-export` Edge Function support one private December 2026 workbook. The Mac worker uses a dedicated machine credential for this export. The function verifies the credential against a private registration bound to the project, installation, month and active owner. The database projection can be called only by the server. Keep the token, registration, agreed rates and workbook outside the repository and browser bundle.

Verify the published commit and the workbook independently. Compare source record IDs, amounts and dates on the protected monthly tab against the same snapshot. A repeated unchanged read must preserve the workbook checksum. To stop the data transfer, deactivate its private registration and stop the corresponding Mac job. The previous website can still use the additive schema. Retain the new accounting history if a frontend release is rolled back.

## Custom work pricing

Apply `20261217171432_custom_work_prices.sql` before publishing the updated
custom order editor. The migration adds an owner-only pricing mode and
preserves prior customer totals as manual. Verify the migration ledger and
the existing save RPC's owner checks. Run `npm run check:garage -- finance`
and the browser-backed PostgreSQL suite to check automatic totals, manual
zero, legacy edits and reloads. No reader or Edge Function update is needed.

If the frontend needs to roll back, keep this additive migration in place.
Old clients can update unrelated fields on priced orders. A conflicting
price or work-list change requires the price-aware editor.

## Owner settlement profiles

The settlement editor depends on `20261127100624_business_ledger_settlement.sql`.
Check both the Garage migration ledger and the installed procedure definitions
before applying it. This file predates other installed migrations. The hosted
Supabase history also contains grouped updates with different timestamps.
Never infer the pending set from the most recent timestamp alone.

Before rollout, verify a restorable database backup and reconcile outstanding
saves with the owner. Apply only the reviewed missing change during an
exclusive migration window. Check its journal entry, function privileges and
row policies before releasing Pages. Publishing the site does not import a book.

For a settlement sheet, `garage_ledger_save_row` accepts
`p_cells = { format: 'garage-settlement-v1', cells: ... }`. The server rejects
old clients with SQLSTATE `0A000` before an edit can mix a new amount with an
old expression. Other sheets retain their original payload. A Pages rollback
leaves the migrated database and audit history in place. Pause settlement
editing until a compatible editor is available. Preserve outstanding input
and check the latest saved revision before re-entering any unconfirmed change.

## Mechanic calendar and work cards

The weekly calendar needs `20261222034541_mechanic_week_preferences.sql` before
the new Pages bundle. The migration keeps the earlier two-week RPC available
to installed clients. The new reader returns a single week and the signed-in
mechanic's saved view. The order entry point rechecks access, including the
current ALFORT visit. New comments and photo uploads check current assignments.
There is no sheet writeback, financial recalculation or Edge Function release
in this update.

Check `tests/mechanic-week.sql` and `tests/order-comments.sql` in the isolated
database suite. The browser-backed run additionally exercises two devices
and a profile change on the same phone in `tests/mechanic_week_sessions.py`.
Keep saved views if a frontend rollback is needed.

## Cache and release identity

The builder's `--release` option takes a full 40-character commit SHA. The workflow
passes `GITHUB_SHA`. `GARAGE_RELEASE_SHA` is an optional local equivalent. The
resulting worker cache is `garage-log-sha-<commit>`. Same source, configuration and
release identity produce the same output. Local builds without a commit use a
content digest for their cache name.

`release.json` contains public commit/cache information and hashes for the public
assets. It is outside the worker's cache. Published account callbacks and private
application responses retain their cache exclusions. An already open app keeps
its current module graph until its old tabs close, then activates the new worker.

For a local release build, supply the existing public environment values and run:

```sh
npm ci
npm run build -- --output dist --release "$(git rev-parse HEAD)"
python3 scripts/verify-pages.py \
  --url https://feorum.github.io/garage_stock/ \
  --commit "$(git rev-parse HEAD)"
```

The verification command performs public, read-only HTTP requests. The build
does not deploy anything by itself.

## Rollback

Revert the faulty website commit on `main` and push the revert. The same checks
publish that corrected source with a new cache identity, preserving repository
and deployment history. Check the successful Actions run and live `release.json`.
Choose source compatible with the deployed database and Edge APIs.

For a failed build caused by a missing repository variable, fix the public setting
and rerun the failed workflow. Keep backend credentials in their existing secure
settings; no additional deployment credential is required here.

The workflow can be disabled in GitHub Actions during an incident. Existing
published files continue to serve while an approved correction is prepared.
