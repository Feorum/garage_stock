import { runSqlFixtures } from './garage-sql-fixtures.mjs';

await runSqlFixtures('Finance', [
  'act-payments.sql', 'alfort-receipts.sql', 'order-results.sql',
  'personal-statement.sql', 'cash-movements.sql', 'workbook-export.sql',
]);
