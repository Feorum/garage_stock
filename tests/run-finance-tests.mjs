import { runSqlFixtures } from './garage-sql-fixtures.mjs';

await runSqlFixtures('Finance', [
  'custom-work-accruals.sql', 'act-payments.sql', 'alfort-receipts.sql', 'order-results.sql',
  'personal-statement.sql', 'cash-movements.sql', 'workbook-export.sql',
  'mechanic-read-views.sql', 'order-comments.sql', 'wrapping-marks.sql', 'mechanic-week.sql',
  'owner-journal-writes.sql', 'owner-reporting.sql', 'document-profiles.sql', 'document-editor.sql', 'owner-order-creation.sql',
]);
