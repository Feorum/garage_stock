# Garage local checks

Use Node 24 and Python 3.12 or later. Run `npm ci` once. The commands below do not deploy, apply real migrations, or write to Sheets.

| Change | Command |
| --- | --- |
| Types, JavaScript regressions, integration contracts and build/release tooling | `npm run check:garage` |
| Browser flows with a disposable build using fake public settings | `npm run check:garage -- browser` |
| Private workbook import and isolated ledger SQL | `npm run check:garage -- ledger` |
| Fast finance SQL, all migrations and synthetic receipts without Docker | `npm run check:garage -- finance` |
| ALFORT and legacy reader tests, plus the ALFORT mirror and cutover SQL fixture without Docker | `npm run check:garage -- alfort` |
| Disposable PostgreSQL, access controls, receipts, payouts and Sheets writeback fixtures | `npm run check:garage -- db` |
| Same PostgreSQL suite plus owner and mechanic browser sessions against that database | `npm run check:garage -- db dist` |
| All local suites | `npm run check:garage -- all` |

- To choose a virtual environment, set `PYTHON` to its Python executable. Browser setup: install `playwright==1.65.2` and run `python -m playwright install chromium` from that environment. Set `CHROMIUM` explicitly only if you already have the appropriate binary.
- Run `npm ci --prefix tests/ledger-runtime --ignore-scripts` once for `finance`, `alfort` and `ledger`. Ledger imports also need `requirements-workbooks.txt`.
- `alfort` runs the Sheets Node tests and [alfort-mirror-cutover.sql](../tests/alfort-mirror-cutover.sql) in a fresh PGlite database. It covers distinct visits, sorting, partial reads and archive visibility. Run `db` as well for the full PostgreSQL workflow, concurrent sessions and direct writeback SQL. In `all`, the quick step already includes the Sheets Node tests.
- For `db`, run Docker with a local socket at `/var/run/docker.sock` and pull `postgres:17-bookworm@sha256:665dc7b37ac52a17e298511414c21d23ffa4e6a6ef6225b3e5d59c7afb35e994`. The test harness starts disposable, network-isolated containers. Do not point tests at Supabase or use production data.
- If the host has no Docker socket, run Docker and the test commands together in a disposable local Linux VM. We used [Lima plain mode](https://lima-vm.io/docs/config/plain/) without host filesystem mounts. A tracked snapshot of the tested commit works for `db`. The browser cache test in `all` also needs the Git revision named in [browser_cache.py](../tests/browser_cache.py).
- For `db dist`, provide a local build with synthetic public settings and set `CHROMIUM` to a sandbox-preserving Chromium launcher. The build directory enables the [cross-session checks](../tests/test-team-workflow.py#L565). Without it, `db` runs the SQL workflow, including races. In `all`, [check-garage.sh](../scripts/check-garage.sh) builds a temporary site for the simulated SDK tests and reuses it for the PostgreSQL-backed browser tests.
- GitHub Actions uses the same commands and supplies its tested build to the browser and database steps. A local `all` does not replace checking a deployed asset manifest or a real user's session.
- For a second browser engine, install WebKit with `python -m playwright install webkit`. With a synthetic build in `dist`, run `python tests/browser-workshop.py --webkit --directory dist`. This also checks that closing a direct Settings or Finance link clears the menu and leaves the page interactive.
- The browser suite includes [ledger editing and order prefill](../tests/browser-ledger.py) and [two-book reconciliation](../tests/browser-ledger-reconciliation.py). The `ledger` suite checks [manual settlement rows](../tests/settlement-ledger.sql) inside a transaction that rolls back after the assertions.

In a **new Codex chat opened in this checkout**, ask for `garage_reviewer` explicitly on a financial or access change. Its instructions request read-only review; it inherits Codex permissions, so use a sandbox for hard enforcement. Check that the actual agent was launched before treating the review as independent. The default Codex config and models outside this checkout are unchanged.
