import { readFile, readdir } from 'node:fs/promises';
import { PGlite } from './ledger-runtime/node_modules/@electric-sql/pglite/dist/index.js';

const root = new URL('../', import.meta.url);
const read = file => readFile(new URL(file, root), 'utf8');

// Both suites start with an empty in-memory database and apply the actual migrations in order.
export async function runSqlFixtures(suite, fixtures) {
  const db = new PGlite();
  let phase = 'test database bootstrap';
  try {
    for (const file of ['tests/team-bootstrap.sql', 'schema.sql', 'tests/team-grants.sql']) {
      await db.exec(await read(file));
    }
    await db.exec(`
      insert into auth.users(id,email,raw_user_meta_data)
        select ('00000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,
          'fixture'||n||'@example.invalid',jsonb_build_object('name','Test '||n)
        from generate_series(1,4) n;
      update profiles set role='admin' where id='00000000-0000-4000-8000-000000000001';`);
    for (const file of (await readdir(new URL('supabase/migrations/', root))).filter(name => name.endsWith('.sql')).sort()) {
      phase = file;
      await db.exec(await read('supabase/migrations/' + file));
    }
    await db.exec('set plpgsql.check_asserts = on');
    for (const file of fixtures) {
      phase = file;
      await db.exec(await read('tests/' + file));
      console.log('Passed: ' + file);
    }
  } catch (error) {
    console.error(`${suite} check failed in ${phase}: ${error.message}`);
    process.exitCode = 1;
  } finally {
    await db.close();
  }
}
