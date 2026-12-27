# Garage Work Orders

A mobile PWA for the Owner and Mechanics, using Supabase and GitHub Pages.
Live app: https://feorum.github.io/garage_stock/.

**[Как устроен Garage_stock](docs/how-garage-works.md)** — с чего начать, где менять
подписи механика, как проверить округление и где ALFORT связывает строку с заказом.
[Карта сценариев и решений](docs/garage-project-review.md) · [Локальные проверки](docs/garage-checks.md)

## Current functionality

Mechanics see assigned and shared visits together in **Мои работы** and can review **История**. Each visit shows the scheduled date and a short service list. Expanding a vehicle leaves it available to other mechanics. The workshop uses Europe/Minsk for dates and reporting.

- Checking a service records the signed-in mechanic’s contribution. Multiple mechanics can check the same service and see each executor’s name and color. The vehicle and its other tasks remain usable while the check is being saved. Authorized private assignments continue to limit which Owner services a mechanic can see.
- On an open vehicle, tapping a checked service again removes that mechanic’s own checkmark. The job stays complete while another mechanic’s check remains. Removing the last check reopens the job. Handoff freezes the checklist until the Owner returns the vehicle.
- A contributor can send a vehicle to the Owner with completed or outstanding work. The Owner’s review tab lists each submitted vehicle with its jobs and agreed customer prices. The Owner can accept a completed vehicle or send it back with an optional note. A partial handoff shows which jobs are unfinished and can be returned directly to the mechanics.
- Owners can create, interpret, edit and close orders, or record omitted work with its contributors and actual completion time. Source identities and the approved 19-work, 17-group catalogue still govern intake. The tinted package requires an explicit 5% or 15% option.
- With no route specified, the Owner opens **Сегодня** (`#today`) to see cars in progress, work remaining, the day's plan, submitted vehicles and the week’s visits. **К закрытию** (`#shift`) lists all submitted vehicles, including partial handoffs. **Расписание** (`#home`) shows two weeks and an optional weekly summary. Dates use the planned date, the deadline when there is no scheduled date, or the custom order’s visit date. The price indicator uses frozen standard-order catalogue rates in BYN.
- **Отчёты** combines the [owner journal](docs/owner-reports.md), act payments, cash flow, accruals and work results. **Ещё** opens the activity report, the source history and the private ledger. **Настройки** groups the profile, sheet connections, mechanics and saved views. Close or Escape returns to the underlying workspace. See the [interface guide](DESIGN.md) for role-specific routes and interaction rules.
- **Заказы** combines standard and custom orders, including orders without a date. The Owner can filter and export the list. Each row opens a card with separate controls for pricing, mechanic pay, editing, photos and eligible documents. The overview contains a private order comment and the acceptance action when the order is ready to close.
- Reports count each completed service once and distinguish individual participation. Operational team status is visible on shared vehicles. Task notes, private intake text and financial fields have separate audiences.
- The Owner sees every job on one order screen, with its catalogue price, agreed customer price and mechanic pay side by side. A free job shows zero, and a missing rate is marked as unknown. Customer price adjustments and private notes can be edited within the order.
- On a completed job, the Owner enters a BYN amount for each mechanic. The total updates as they type. An equal split is available, including for totals with an odd kopek. Earlier allocations remain available in the payment history. The Owner manages allocations. In the **Мои выплаты** tab, each signed-in mechanic can read their own saved accruals on closed orders, dated payouts and pending-payment marks.
- In **Механики**, the Owner creates mechanic accounts and sets dated percentage rates. Users can sign in with their profile name or confirmed email plus a password. **Учётная запись** opens their own profile and account controls.
- On standard wrapping orders, preparation and heating have separate checklist entries. **Расчёт механиков** shows the server calculation, including each stage’s 3% share of eligible completed wrapping work.
- **Документы** on saved standard and custom orders offers [customer contracts, invoices and work orders](docs/customer-documents.md). The Owner can preview the result, edit rows, save per-visit drafts and revise the reusable contract wording. Customer profiles and workshop details are editable separately. Customer passport, ID and banking fields are used only for the current contract download.
- In a closed order, the Owner can download an editable Word act using the workshop’s private form. The act prints the brand before a catalogue model and groups completed customer work into ordinary services followed by window tinting. The first export saves the number, VIN and contract details. The number combines a cumulative order serial with the act’s two-digit month. The next order continues the count across months and years.

Use **Отчёты** for a monthly statement, or the financial shortcuts in **Поиск и действия**. If confirmation is lost, reopen the journal in the same owner session to retry the original request. Reloading the app or signing out clears that in-memory request. Check the journal and history before entering another operation.

- **Оплата актов** lists issued documents, known unpaid amounts and acts needing clarification. To reconcile a bank receipt from ALFORT, enter its date and BYN amount, choose the acts on the statement and confirm when the difference reaches zero. The history keeps the receipt and its original lines.
- **Результат по заказам** groups confirmed order calculations by work date. It shows revenue after consumables and the result after accrued labor, rent and other costs. For a manually assigned contractor tint, enter the other labor separately. The confirmed per-car rate is stored with the calculation.
- **Движение денег** uses the actual receipt or payment date. A bank receipt contributes one inflow, including when it covers several acts. The Owner records cash receipts on their orders without an act, dated disbursements to mechanics or contractors, and expenses. A pending mechanic payment is visible to that recipient and has no cash amount.

GPT ALFORT defaults to read-only access for the two-header Оклейка tab.
Managers work in Google Sheets. The Owner can inspect the original and latest
A:L observations, resolve uncertain work and search source history in Reports.
Mechanics see operational fields on the orders they can already access.
The Owner can preview a reversible switch to the sheet as the working list.
Checked source rows represent history and never authorize payment. Optional
I/L feedback requires a separate exclusive write window. See the
[profile, safety limits and local checks](docs/spreadsheet-contract.md#gpt-alfort).

The separate legacy A:J integration reads an approved complete copy of the existing
operational spreadsheet. It keeps its existing vehicle rows, work-list columns,
completed checkbox and notes; Managers do not need an app account or a replacement
Orders/Tasks template. The Owner's price workbook defines the complete work
catalogue. Recognized selections publish automatically, while other descriptions
remain visible Manager comments. Rows without a selected work or a valid vehicle
identity, and conflicting selections, remain in Owner review. Completed history
is excluded. Copy-only development never connects or edits the original.

Original Manager entries and subsequent source observations remain private to
the Owner. After the Owner interprets or edits a linked order, spreadsheet
polling retains provenance but cannot replace those operational changes or
publish a second order for its reserved source identity. Removed or replaced
pending tasks are cancelled with history retained; started and completed tasks
remain unchanged. Owner work selections stay in the application. The legacy
private sync writes operational completion results to the working copy's I/J:
the completed checkbox and a task-by-task mechanic summary. Existing Notes text
is retained; new Manager comments belong in G and refresh independently of work.

Private copies stay private. The legacy standalone Google script needs
spreadsheet editing authorization for completion feedback; code restricts it
to the configured copy. Existing read-only workers continue importing until
upgraded and reauthorized. The application
keeps durable delivery state in its private database. Connecting a workbook
alone does not install a Google trigger. Use **Sheet connections** for private
reader setup, pause and review. Never put its credential in the shared workbook.
See [the roadmap](docs/implementation-roadmap.md) and
[spreadsheet contract](docs/spreadsheet-contract.md).

## Run locally

Use Node.js 24 and Python 3.12 or newer. Install the locked packages and start
the Vite development server with the public settings for your development project.

```sh
npm ci
export SUPABASE_URL='https://YOUR-PROJECT.supabase.co'
export SUPABASE_PUBLISHABLE_KEY='sb_publishable_YOUR_PUBLIC_KEY'
npm run dev
```

Open <http://localhost:5173/garage_stock/>. The account callback has its own entry
at `/garage_stock/account.html`. For a local preview with the production service
worker, run `npm run typecheck`, `npm run build`, and `npm run preview`, then open
<http://localhost:4173/garage_stock/>. The public settings also accept the legacy
`SUPABASE_ANON_KEY` with an anon role. Vite embeds the two validated settings in
the SDK bundle. The release builder packages the application entry, the account
entry, their dependencies, the manifest and the app icons.

Use provisioned accounts and apply the project migrations in the development
database before testing authenticated workflows. Keep private spreadsheets,
reports and rate imports outside the public application source and build output.

## Database release

The initial `schema.sql` and its sample catalogue are historical. **Do not rerun
them against the existing database.** The next version is an additive migration
at `supabase/migrations/202611120001_orders.sql` with its own migration ledger.
It preserves legacy identities and job rows, adds the approved catalogue and
order tables, and closes legacy direct job writes so older clients cannot bypass
ordered tasks.

Apply the migration once after testing and saving a restorable application-data
snapshot. Load the approved price matrix privately into the Owner-only price
tables; actual rates are deliberately absent from source and migration seeds.
Notify PostgREST to reload its schema after an API-based migration. See
[the database API](docs/database-api.md) for the contract and release sequence.

Existing deployments apply the additive
`20261115015355_owner_manager_order_editing.sql` and
`20261115022416_owner_intake_identity_guards.sql` migrations before updating the
reader and static app. They introduce private Manager intake and Owner editing,
retaining prior corrected identities. They do not rerun the historical schema or
replace stored orders or rates.

The team-workflow release adds migrations `20261118000001_team_workflow.sql`, `20261118000002_owner_team_orders.sql` and `20261118174234_pay_worklist.sql` after all earlier migrations. Apply them in filename order to the existing installation, before publishing its dependent frontend. Backfill preserves the recorded single worker on existing tasks. The pay queue starts with newly recorded completions, including a backdated service recorded after cutover.

The vehicle handoff and Owner calculation release adds migrations `20261118185004`,
`20261118185053` and `20261118185548`. Apply them in order and configure the
workbook promotion privately in `garage_pay.gift_offer`. The Owner chooses
whether to include the gift in the order editor. The customer charge becomes
zero and the mechanic pay suggestion still uses the original listed rate.

For the inline workshop boards, apply `20261118223856_inline_work_checks.sql`,
`20261119000002_owner_review_catalogue.sql` and `20261120155421_owner_review_agreed_prices.sql`
in order before publishing the app. These migrations add shared mechanic check-offs,
targeted board updates and per-job prices for Owner review.
Apply `20261120155825_reversible_mechanic_checks.sql` and
`20261120155922_preserve_pay_history_on_recheck.sql` together for reversible checkmarks.
Apply `20261120162315_exact_mechanic_pay_amounts.sql` before deploying the order detail editor for per-mechanic BYN amounts.
For the owner’s [document directory](docs/database-api.md#owner-document-directory), include migrations `20261226190000_owner_document_profiles.sql` and `20261227001000_owner_document_editor.sql` in order before the frontend release. The private workshop JSON stays outside the build.
For Word act exports, apply `20261120172343_owner_completion_acts.sql` and install the private master as described under [Owner completion acts](docs/database-api.md#owner-completion-acts).

For the standard and custom order release, apply the five migrations from
`20261126145852_order_photos.sql` through `20261126150806_order_film.sql`
in filename order. Update `pull-manager-sheets` and the bound Apps Script
before the Manager uses the new model picker. See the
[sheet integration instructions](integrations/existing-google-sheet/README.md).
The Owner sets effective mechanic rates in **Распределение оплаты → Ставки механиков**.
There is also a private setup script for a workshop with approved initial rates.
Keep the rates and setup script outside the public bundle and version control.
See [order finance and photos](docs/database-api.md#order-finance-and-photos)
for photo access and the private film history file.

## Validate

Start with `npm run check:garage`. See [Garage local checks](docs/garage-checks.md)
for the browser, finance, ALFORT, ledger and database suites. The individual commands
below are useful when diagnosing a particular check.

```sh
python3 scripts/build-pages.py
python3 tests/browser-smoke.py
python3 tests/browser-orders.py
python3 tests/browser-sheets.py
python3 tests/browser-ledger.py
python3 tests/browser-pay.py
python3 tests/test-team-workflow.py --directory dist
python3 tests/browser-owner-editing.py
bash tests/run-database-tests.sh
bash tests/run-manager-tests.sh
bash tests/run-existing-sheet-tests.sh
bash tests/run-owner-edit-tests.sh
node --test tests/manager-edge.test.mjs tests/google-worker.test.mjs
node --test tests/existing-sheet-*.test.mjs
python3 tests/test-workbook-preview.py
python3 tests/test-build-pages.py
python3 tests/test-verify-pages.py
```

Browser checks require Python Playwright and Chromium, use a mocked SDK and make
no live database requests. Their local server uses the production `/garage_stock/`
path. Database checks use an isolated PostgreSQL 17 Docker container and include
simultaneous joins and confirmations, role isolation, immutable snapshots and request retries.
Workbook tests use synthetic fixtures and the optional dependency in
`requirements-workbooks.txt`.

## Files

| File | Responsibility |
| --- | --- |
| `index.html`, `styles.css` | Responsive shell and operational screens |
| `src/app.tsx`, `src/auth.js`, `src/account.tsx` | Sign-in, verified profile, role routing and account callbacks |
| `src/navigation.js`, `src/owner-workspace.tsx`, `src/owner-data.tsx` | Role routes, Owner boards, order dialog and shared reads |
| `src/mechanic-board.tsx`, `src/mechanic-vehicle.tsx` | Mechanic queue, history, work rows and handoff form |
| `src/mechanic-board-model.ts`, `src/mechanic-board-data.ts` | Pending checks and handoff comparison, then server reads and writes |
| `src/owner-orders.tsx`, `src/owner-editor.tsx`, `src/owner-order-draft.ts` | Order intake, editing, conflict resolution, private quotes and save requests |
| `src/owner-custom-orders.tsx`, `src/custom-order-model.ts` | Custom work, named payments, expenses and closing checks |
| `src/owner-review-model.ts`, `src/owner-act-model.ts` | Owner verification before closing and frozen act previews |
| `src/reports.tsx`, `src/work-report.ts`, `src/pay.tsx` | Workshop activity, participant counts and task allocations |
| `src/order-payroll.tsx`, `src/order-payroll-model.ts` | Standard-order accrual editor, bonus fund preview and limit warnings |
| `src/owner-cash-flow.tsx`, `src/my-earnings.tsx` | Dated movements and the recipient’s own statement. Each has a sibling `-model.ts` for its calculations. |
| `src/finance-submission.ts` | Owner-session confirmation and explicit retries for cash movements and ALFORT receipts |
| `src/alfort-receipt-model.ts`, `src/owner-order-results-model.ts` | Registering bank receipts against issued acts and reporting saved results by work date |
| `src/ledger-view.tsx`, `src/ledger-row-draft.ts` | Private business ledger, source formulas and manual edits |
| `src/sheets-view.tsx`, `src/sheet-review.ts` | Spreadsheet connections and visit-based review links |
| `src/catalogue.js` | Approved operational catalogue and availability |
| `supabase/migrations/` | Server-authorized workflow, RLS and data structures |
| `supabase/functions/manager-orders/` | Source-authenticated import/status endpoint |
| `supabase/functions/pull-manager-sheets/` | Existing-layout parser, private source reader and durable delivery |
| `supabase/functions/alfort-direct/` | Optional exclusive ALFORT status and report writer |
| `integrations/existing-google-sheet/` | Standalone sync worker for the approved operational copy |
| `integrations/google-sheets/` | Historical optional separate-template integration |
| `scripts/preview-workbooks.py` | Private source preview without database writes |
| `scripts/build-pages.py`, `sw.js` | Public build and release-specific static cache |
| `.github/workflows/deploy-pages.yml`, `scripts/verify-pages.py` | Tested deployment from main and live asset verification |

## Caching and deployment

Pushes to `main` run the type checker, integration tests and Chromium workflows.
GitHub Pages publishes the tested `dist/` artifact. Pull requests use synthetic
public settings. The workflow compares the deployed release manifest to the exact
manifest produced by CI, then fetches and verifies every public asset by SHA-256.
See the [deployment and rollback guide](docs/deployment.md).

The service worker caches the complete public application entry graph under
`garage-log-sha-<commit>`. Older app tabs finish with their own cached assets.
Close and reopen those tabs to activate the next release. The account callback,
its dedicated JavaScript, authorization requests, service responses and
`release.json` stay outside the app-shell cache. Work actions require a confirmed
online response.

Preserve the deployed account callback URL in the Supabase redirect allowlist.
Database migrations, Edge Functions, SMTP and Google reader configuration use
their separate release process. The previous daily-log implementation remains
in Git at `240fd91`.
