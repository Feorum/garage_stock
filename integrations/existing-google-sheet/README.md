# Read an existing private Manager workbook

The private reader has two spreadsheet profiles. The integration ID and secret
bind each reader to the Owner's configured workbook and tab. Both profiles
leave Managers in Google Sheets.

## GPT ALFORT

The ALFORT profile reads the configured **Оклейка** tab with gid
`1349432906`. Row 1 contains `Столбец 1` through `Столбец 12`, row 2
contains the operational labels, and data starts at row 3. The profile
accepts A:L and rejects a different header or any populated cell beyond L.

| Column | Source value |
| --- | --- |
| A | Planned date |
| B | Source weekday, including a blank or displayed error |
| C | Manager label |
| D | Vehicle |
| E | VIN |
| F | Colour |
| G | Wrapping selections or free text |
| H | Tint selections or free text |
| I | Source readiness checkbox |
| J | Location, Альфорт or Виталик when selected |
| K | Handover date or displayed text |
| L | Source note |

Use `Code.gs` in a private standalone project with `appsscript.alfort.json`
as its `appsscript.json` manifest. The ALFORT
manifest authorizes spreadsheet reads and enables the Sheets API service for a
default Apps Script Cloud project. If you use a standard Cloud project, enable
the Google Sheets API there too. Complete the settings shown in the Owner app
for this tab before running `install()` in the authorized project.

The reader normally requests `alfort_complete_v1` and requires an
`ALFORT_READ_ONLY` acknowledgement. It reads the whole supported grid, preserves
G/H cell notes and sends the observed and allocated row counts. If A is a
native whole-day Sheets date, the reader uses its serial and DATE format for
the visit date and also preserves the displayed A value. Text dates without a
year require Owner review. An error in A or E prevents certification of a
complete snapshot. B can contain an error.

The `alfort_v1` protocol still accepts compatible A:L readers. An older
`feedback_v1` reader with a valid A:L layout receives `feedback: []` with no
vehicle commands. Older or uncertified uploads never establish a missing VIN
and do not receive ALFORT writes. Deploy the migrations and Edge Function
before replacing the existing private reader script.

The Owner can reconcile unrecognized work and historical rows. Automatic
publication requires a unique source visit and exact, compatible catalogue
selections. Source checkmarks are recorded separately from execution. Rows
observed as historical cannot create new work. Edits to weekday, location,
handover and note values refresh the recorded source independently of work.

## Optional ALFORT completion feedback

### Direct delivery from Supabase

The test connection can send work changes to Google Sheets as soon as the
database transaction commits. The worker combines changes that arrive during
an active send. The minute trigger imports manager changes and retries pending
delivery. For the direct connection its Apps Script cell-write mode is disabled.

The Edge Function uses a Google service account with file-level editor access.
The identity has no project roles. Upload the public X.509 certificate in the
service account's **Keys** tab. Supabase Vault holds the corresponding private
key. Rotate it before the certificate expires.

On the link-editable test workbook, Google reserves protection changes for the
workbook owner. The owner's standalone project can deploy `AlfortGuard.gs` as a
web app that executes as the owner. Its only operations are adding and removing
the exact temporary protection requested by the direct worker. Requests are
authenticated with a domain-specific HMAC. The deployment uses the existing
owner authorization and importer binding. Record its exact deployment URL in
`garage_board.alfort_direct_config.owner_guard_url` while the worker is idle
and its protection journal is empty. The service account keeps reading and
writing cells through the Sheets API.

Use the direct status in **Таблицы** to check delivery. If a Google write
cannot be confirmed, the worker preserves the temporary sheet protection and
its pending record until it observes the exact expected values. Check that
record before clearing protection or switching writers.

Direct reports in L appear as a single comma-separated line. Garage stores
a hash of the exact last confirmed cell value in Supabase to identify the
report. A later manual change to a cell containing a plain report is sent for
review. Text already present when Garage first appends a report is retained.

### Report and checkbox rules

Only the existing, uniquely matched visit can receive feedback. In progress
mode each poll updates L from confirmed participants on completed tasks.
Changes between polls may be combined. Withdrawing a confirmation recalculates
shares and removes work no longer confirmed. When the last confirmation is
withdrawn, only the previously issued block is removed. Manager text stays as
entered. I is written only as native `true` after the Owner accepts and closes
the full order. Finishing a task, handing the vehicle over for review, and
undoing work never clear or set I. A checked imported row cannot start a report. Commands are withheld for formula or non-plain L values, invalid
checkbox validation, ambiguous visit identity, unfamiliar work attribution,
and modified or duplicate report markers. Feedback review appears in the
Owner's sheet connection. The next complete observation confirms the exact
saved block and checkbox. No amounts, tint percentages, task instructions,
private notes, cell notes or incomplete work enter the block.

Sheets has no conditional update against cell contents. The opt-in write modes
use a strict, owner-only protection on the entire tab. Verify that the private
standalone project can act as the sole writer under the Google owner's identity.
The workbook owner can bypass protection. End other owner sessions and suspend
other automations or credentials acting as that account before opting in.

### Incremental reports

Apply migration `20261206110007` and update the Edge handler before upgrading
the existing private script. Start with no unresolved write or protection.
Use the automatic window settings below with `ALFORT_WRITE_MODE=PROGRESS_WINDOW_V1`.
No new OAuth scope is needed when upgrading the automatic window. Change the
mode under the same script lock used by the single installed trigger.

The first `alfort_progress_v1` exchange reserves this source for the progress
protocol. Older readers can keep importing but cannot issue completion
commands for it. A separate authenticated request immediately before each
batch verifies the generation and current evidence in the database. An
unchanged cell is omitted. When a Google write is ambiguous, the script keeps
the temporary protection until it can verify the exact expected result.
A timeout or an unchanged old cell cannot prove that the write was cancelled.
Check failed executions promptly. Do not remove a protection or reset the
journal while an ambiguous request may still complete.

To suspend progress delivery, first reconcile pending requests, then clear the
write-mode property and leave the read-only trigger running. Do not reactivate
an older writer against outstanding progress. Test a last-task undo, changes
of participants, an owner close with an unchanged L, and retries across each
transition.

### Automatic temporary window

1. Test in isolation on a synthetic copy with a different spreadsheet ID from
   GPT ALFORT, tab `Оклейка` with gid `1349432906`, and the two-row A:L
   layout with native checkboxes. A manager account should be able to edit
   and sort the copy before and after the window, and unable to do so while
   the protection is active. The workbook must be in My Drive with the same
   owner as the private standalone project. The script uses the effective
   Google identity and the owner returned by `Spreadsheet.getOwner()`.
2. Use `appsscript.alfort-window.json` as `appsscript.json`. Enable the Google
   Sheets API if using a standard Google Cloud project. The manifest authorizes
   Sheets, the effective user's email, external HTTP requests and installable
   triggers. Use the progress mode above for incremental updates. The previous
   completion-only mode is `I_AND_L_WINDOW_V1`. Set `ALFORT_WINDOW_BOOK_ID`
   to the exact configured `SPREADSHEET_ID`, and `ALFORT_OWNER_EMAIL` to the
   dedicated workbook owner's email. Run `install()` as that owner, authorize
   the new scopes, and verify one `syncManagerOrders` minute trigger under
   the owner account.
3. Polls start with the sheet open to managers. An eligible pending update
   creates a temporary whole-tab protection with a random ID and a unique
   description. The script checks two protected observations against the
   original rows and full date/VIN positions before sending the atomic I/L
   batch. Formula-driven dates or VINs can prevent the script from establishing
   a stable observation. When there is no eligible update, managers keep
   access throughout the poll. Keep the tab free of a manually managed
   whole-tab protection in this mode.
4. Check copy behavior with one, two and three confirmed participants, a
   manager's text already in L, a checked historical row, a formula in L,
   competing edits, duplicate visits, a moved row and a repeated poll. Confirm
   G/H notes and other columns retain their original content.
5. The script records temporary protection ownership and compact pending-write
   hashes in `ALFORT_WINDOW_JOURNAL_V1`. The following timeout procedure
   applies only to the legacy completion-only mode. After an uncertain Google response,
   the trigger rereads the sheet. It keeps an ambiguous write protected through
   the Sheets request-timeout interval and only repeats an exact pending
   command against its original observed checkbox and note. If cleanup keeps
   failing, check Apps Script executions and the script property's `active`
   entry. If manual cleanup is necessary, stop the trigger, wait for the Sheets
   request-timeout interval and verify the owner, workbook, tab, ID and nonce
   before removing the matching protection. Leave other protections in place.
   For routine shutdown, allow cleanup to finish before clearing
   `ALFORT_WRITE_MODE`. Restore `appsscript.alfort.json` and reinstall for a
   permanent return to read-only Google authorization.

### Manually managed window

In `I_AND_L_V1`, the owner opens and closes the protection window from Google
Sheets. Managers can view the tab during the window and resume editing after
its protection is removed.

1. Test in an isolated app environment with a synthetic copy. Duplicate a test
   workbook or use a workbook with only synthetic data. Verify its spreadsheet
   ID differs from `1TKdMetvVN6fmoey8cmWzEx7XNursvsUtU6lTW1tNB0U`, its tab
   is `Оклейка` with gid `1349432906`, and the A:L layout and the native
   checkboxes survived. Bind that copy to its own app source and credential.
2. In Google Drive verify that a dedicated Google account is the sole owner of
   the file in My Drive and controls the private Apps Script project. Close all
   other owner sessions, remove overlapping automations and suspend other
   credentials acting as the owner. The new script checks the effective Google
   identity and Drive ownership. Access to the owner identity outside the
   project would bypass spreadsheet protection.
3. In the copy add a strict sheet-level protection on the entire `Оклейка`
   tab. Use **Restrict who can edit this range** and choose only the owner.
   There must be no excluded ranges, groups, or domain editors. Keep this
   protection active across the entire execution, including the final batch.
4. Copy `Code.gs` and `Feedback.gs` into the existing authorized reader project.
   Use `appsscript.alfort-write.json` as `appsscript.json`. If using a standard
   Google Cloud project, enable the Google Sheets and Drive APIs there. Set
   script properties `ALFORT_WRITE_MODE=I_AND_L_V1` and `ALFORT_OWNER_EMAIL`
   to the dedicated Google owner's email. Run `install()` as that owner and
   grant the new Sheets editing, Drive metadata and email scopes. This replaces
   the existing `syncManagerOrders` minute trigger for that account. Check
   **Triggers** for one entry and check **Executions** for confirmation.
5. Close a synthetic app order for an unchecked row, verify I and L on the copy
   and verify all other cells and G/H notes. Repeat with 1, 2 and 3 confirmed
   participants, an existing Manager comment, a checked historical row, a
   formula in L, duplicate visits, a moved row and a repeated poll after write.
6. End the exclusive window only after all script executions have finished.
   Clear `ALFORT_WRITE_MODE` to switch immediately to read-only behavior, then
   remove the temporary protection so managers can edit. Later write windows
   require the same protection and ownership before opting in again. For a
   permanent return to read-only, restore `appsscript.alfort.json` and reinstall
   the reader using the read-only Google authorization.

Only after the synthetic test and owner's authorization should the same setup
be considered for GPT ALFORT. The existing read-only trigger continues with
its existing OAuth scope until the owner updates and authorizes it. Database
migration, Edge deployment and a script file update alone do not enable writes.

See the Google documentation for [spreadsheet ownership](https://developers.google.com/apps-script/reference/spreadsheet/spreadsheet#getOwner()),
[atomic Sheets batches](https://developers.google.com/workspace/sheets/api/reference/rest/v4/spreadsheets/batchUpdate),
[protected ranges](https://developers.google.com/workspace/sheets/api/reference/rest/v4/spreadsheets/other#ProtectedRange),
[installable triggers](https://developers.google.com/apps-script/guides/triggers/installable) and
[authorization scopes](https://developers.google.com/apps-script/concepts/scopes).

## Legacy A:J profile

Use the complete approved copy of the existing Manager workbook. Never edit or
connect the original when the Owner has requested copy-only development. No
new Orders/Tasks template or Manager application account is required.

The standalone Google Apps Script reads the configured copy, installs the
vehicle model dropdown in D, and writes verified execution results to I/J. It protects J as application output; put new
Manager comments in G. Existing J text is retained before the automatic block.
The original workbook, Manager input values, sharing and financial data stay
unchanged. Durable identity and issued output history stay in the private database.

1. In the Owner app's **Sheet connections**, connect the approved copy's URL,
   including its tab `gid`, and choose **Set up private reader**.
2. Create a private standalone Apps Script project, copy `Code.gs`, `Feedback.gs` and the
   manifest above, then paste the setup function provided by the app.
3. Run that setup function once and authorize Google. Delete the temporary
   setup function afterward. Keep the project private to the Owner.
4. The minute trigger syncs the copy; actual successful reads appear in the
   app. Connecting a workbook alone does not authorize Google or start reading.

The script uses the Sheets REST API with the manifest's explicit spreadsheet
edit scope. Google does not offer an I/J-only OAuth scope: the script itself
restricts the workbook and output columns. Updating an existing read-only script
requires the Owner to authorize this new scope once. Its Sheets v4 dependency enables the
Sheets API for the default Google Cloud project created by Apps Script. If you
associate a standard Cloud project instead, enable the Google Sheets API in
that project as well. See Google's [advanced services setup](https://developers.google.com/apps-script/guides/services/advanced)
and [read API authorization scopes](https://developers.google.com/workspace/sheets/api/reference/rest/v4/spreadsheets/get).

The configured tab's entire allocated grid must fit within 5000 rows and 26
columns. A larger grid is rejected even when the extra rows or columns are
empty; trim unused allocation manually before installing. The reader checks
the whole supported grid, retains displayed text and native checkbox booleans,
and omits trailing cells that have only formatting. It never truncates a larger
tab into a partial import.

The Google connector cannot install or authorize Apps Script triggers. The
Owner must complete this one-time step in their Google account. Do not make a
private operational copy public as a shortcut.

## Existing columns

The existing A:J layout is retained: A date, B derived weekday (ignored), C
Manager, D vehicle group/model, E VIN, F colour, G selected wrapping works,
H rear-hemisphere tint choice, I completed checkbox, J additional instructions.
Managers select the make and exact model together in D. Select the year for
OKAVANGO. Its choices follow year ranges in the catalogue. Both MONJARO finishes
use the same price group. The worker updates the validation rule when the model
list changes and preserves existing cell values. To enable it on an existing
reader, update the private project's Code.gs and deploy the matching reader Edge Function.
Approved catalogue work names/codes and recognized service abbreviations create
tasks. Multiple G selections may be separated by commas, semicolons or newlines.
H must explicitly select rear-hemisphere 5% or 15% to create a tint task; there is
no inferred default. Other G/H descriptions remain visible Manager comments and
do not block independently valid selections. A row with no selected catalogue
work remains in review.

In G, keep selected catalogue names/codes separated by commas, semicolons or
newlines. Add a separate `Comment:` line for arbitrary details, including
references to particular selected works. This line never selects extra tasks.
Legacy `[W01] instruction` lines in J remain understood, but J is now protected
execution output. Dimensions such as 40 cm
stay visible as details without creating or replacing an approved full, 25 cm or
45 cm work. Explicit contradictions of selected packages need clarification.
Prices and financial notes are never sent to Mechanics.

Checked historical rows are not reopened. Missing source rows never cancel
application work. A changed visit identity, an explicit completion conflict or
contradictory selected packages remain in Owner review. Preparation notes alone
do not record completion or prevent valid work from importing. Valid inputs must remain
unchanged over two reads at least one minute apart so edits can settle before
automatic publication. Started application work is never overwritten by a
spreadsheet amendment.

## Completion feedback

The new worker sends `protocol: "feedback_v1"`. The server returns only linked
operational work/mechanic results, never prices. A checked result requires at
least one completion and no remaining pending, active or blocked task; cancelled
tasks are identified separately and cancellation alone cannot mean completed.
Partial completions update J while leaving I unchecked.
The displayed summary uses work names, readable statuses and mechanic names;
exact timestamps remain in the app. Changed rows expand to fit the result.

Only exact previously issued, source-bound output blocks are removed before
parsing. This prevents a generated completion summary from becoming another
Manager request. A copied or invented marker is ordinary untrusted input.
The writer rechecks current row contents, binds a row through Google developer
metadata and writes I/J through that binding. Changed or ambiguous rows wait
for another read; row numbers alone never direct writes. Formula outputs stay
for Owner review. Each execution writes at most 20 rows. The following read
confirms saved output; Sheet connections shows confirmed and waiting feedback
counts. A cell-content sort safely rebinds only the app's own anchor after a
fresh unique observation; conflicting or ambiguous identities require Owner review.
