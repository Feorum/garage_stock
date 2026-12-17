import { runSqlFixtures } from './garage-sql-fixtures.mjs';

await runSqlFixtures('ALFORT', ['alfort-mirror-cutover.sql']);
