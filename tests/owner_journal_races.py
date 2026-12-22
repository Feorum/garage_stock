"""Owner journal concurrency through independent authenticated PostgreSQL sessions."""

from concurrent.futures import ThreadPoolExecutor
import json
import re
from subprocess import CalledProcessError
from uuid import uuid4


PREVIEW = "select public.garage_journal_preview(:'action', :'draft'::jsonb);"
APPLY = """select public.garage_journal_apply(
    :'action', :'draft'::jsonb, :'token', :'reason', :'request_id'::uuid);"""
LEGACY_MARK = """select public.garage_save_act_payment(
    :'order_id'::uuid, 0, 'cash', 'unpaid');"""
AUTHENTICATED = r"""
set local role authenticated;
select set_config('request.jwt.claim.sub', :'actor', true) as subject \gset
"""

# The first transaction commits only after it has seen the second backend
# wait on the common advisory lock. The second waits for the first mutation
# before attempting its own. The bounded waits only detect a broken invariant.
HOLD = """
reset role;
do $race_hold$
declare deadline timestamptz:=clock_timestamp()+interval '10 seconds';
begin
  loop
    perform pg_stat_clear_snapshot();
    exit when exists (select from pg_stat_activity
      where application_name=current_setting('garage_test.peer')
        and wait_event_type='Lock' and wait_event='advisory');
    if clock_timestamp()>deadline then
      raise exception 'Journal race peer did not wait for the journal lock.';
    end if;
    perform pg_sleep(0.01);
  end loop;
end
$race_hold$;
"""
WAIT = """
do $race_wait$
declare deadline timestamptz:=clock_timestamp()+interval '10 seconds';
begin
  loop
    perform pg_stat_clear_snapshot();
    exit when exists (select from pg_stat_activity
      where application_name=current_setting('garage_test.peer') and state='active'
        and query like 'do $race_hold$%');
    if clock_timestamp()>deadline then
      raise exception 'Journal race peer did not finish its uncommitted mutation.';
    end if;
    perform pg_sleep(0.01);
  end loop;
end
$race_wait$;
"""
TAG = r"""
select set_config('application_name', :'session_name', true) as self,
  set_config('garage_test.peer', :'peer_name', true) as peer \gset
"""


def _query(database, actor, query, variables):
    access = AUTHENTICATED if actor else 'set local role anon;'
    return json.loads(database.sql(
        f'begin;\n{access}\n{query}\ncommit;', {**variables, 'actor': actor or ''}))


def _outcome(call):
    try:
        return call(), None, None
    except CalledProcessError as error:
        match = re.search(r'ERROR:\s+([0-9A-Z]{5}):', error.stderr)
        if not match:
            raise
        return None, match.group(1), error.stderr


def _race(database, owner, first, second):
    session_names = [f'journal-race-{uuid4().hex}' for _ in range(2)]

    def send(index, operation):
        statement, parameters = operation
        precheck = WAIT if index == 1 else ''
        postcheck = HOLD if index == 0 else ''
        query = ('begin;\nset local statement_timeout=\'12s\';\n' + TAG + precheck
                 + AUTHENTICATED + statement + '\n' + postcheck + '\ncommit;')
        return _outcome(lambda: json.loads(database.sql(query, {
            **parameters, 'actor': owner,
            'session_name': session_names[index], 'peer_name': session_names[1-index],
        })))

    with ThreadPoolExecutor(max_workers=2) as sessions:
        a = sessions.submit(send, 0, first)
        b = sessions.submit(send, 1, second)
        return a.result(timeout=30), b.result(timeout=30)


def _apply_parameters(database, owner, action, draft, request_id, reason='Сверка тестовой записи'):
    parameters = {'action': action, 'draft': json.dumps(draft), 'request_id': request_id, 'reason': reason}
    preview = _query(database, owner, PREVIEW, parameters)
    return {**parameters, 'token': preview['token']}


def exercise_journal_races(database, owner, a, b):
    """Run after migrations. The reserved test records are removed after the checks."""
    visits = [str(uuid4()) for _ in range(4)]
    serial_base = 10**14 + uuid4().int % (10**12)
    acts = [{'id': visit, 'number': f'{serial_base+index}/12', 'amount': amount}
            for index, (visit, amount) in enumerate(zip(visits, (120000, 80000, 50000, 40000)))]
    requests = [str(uuid4()) for _ in range(6)]
    receipt_id, replacement_id, bank_void_id, winner_id, loser_id, legacy_racer_id = requests
    fixtures = {'owner': owner, 'acts': json.dumps(acts), 'requests': json.dumps(requests)}
    database.sql("""
        begin;
        alter table public.garage_orders disable trigger garage_board_order_change;
        insert into public.garage_orders(id,vehicle,vehicle_group_code,vin,source,status,closed_at,created_by)
          select id,'Financial concurrency fixture','VG02','TEST-VIN','manager','closed',
            '2025-12-29T10:00Z',:'owner'::uuid
          from jsonb_to_recordset(:'acts'::jsonb) a(id uuid);
        alter table public.garage_orders enable trigger garage_board_order_change;
        insert into garage_act.reserved_numbers(number)
          select number from jsonb_to_recordset(:'acts'::jsonb) a(number text);
        insert into garage_act.documents(order_id,number,contract_number,contract_date,act_date,vin,pricing_snapshot)
          select id,number,'FIXTURE','2025-12-01','2025-12-29','TEST-VIN',
            jsonb_build_object('agreed_total_kopeks',amount)
          from jsonb_to_recordset(:'acts'::jsonb) a(id uuid,number text,amount bigint);
        commit;
    """, fixtures)
    try:
        _query(database, owner, """select public.garage_save_act_payment(
            :'order_id'::uuid, 0, 'bank_byn', 'unpaid');""", {'order_id': visits[1]})
        batch = {'received_on': '2026-01-02', 'amount_kopeks': 200000, 'confirm_alfort': True,
                 'lines': [{'order_id': visit, 'expected_version': version, 'amount_kopeks': amount}
                           for visit, version, amount in zip(visits, (0, 1), (120000, 80000))]}
        addition = _apply_parameters(database, owner, 'bank_add', batch, receipt_id)
        for actor in (a, b, None):
            for procedure in (PREVIEW, APPLY):
                _, code, details = _outcome(lambda: _query(database, actor, procedure, addition))
                assert code == '42501', (actor, code, details)

        posted, replayed = _race(database, owner, (APPLY, addition), (APPLY, addition))
        assert not posted[1] and replayed == posted and posted[0]['id'] == receipt_id, (posted, replayed)
        assert _query(database, owner, """
            select count(*) from jsonb_array_elements(public.garage_alfort_receipts()) r
            where r->>'id'=:'id' and not (r->>'cancelled')::boolean;
        """, {'id': receipt_id}) == 1

        # A cent error is caught by the protected writer after the command has
        # tried to cancel the original. The whole transaction must roll back.
        revised = {**batch, 'id': receipt_id, 'received_on': '2026-01-03',
                   'lines': [{**line, 'expected_version': line['expected_version']+1} for line in batch['lines']]}
        replacement = _apply_parameters(database, owner, 'bank_replace', revised, replacement_id)
        assert _outcome(lambda: _query(database, owner, APPLY, {
            **replacement, 'draft': json.dumps({**revised, 'amount_kopeks': 199999}),
        }))[1] == '22023'
        still_active = _query(database, owner, """
            select jsonb_agg(r) from jsonb_array_elements(public.garage_alfort_receipts()) r
            where r->>'id' in (:'original',:'replacement');
        """, {'original': receipt_id, 'replacement': replacement_id})
        assert len(still_active) == 1 and not still_active[0]['cancelled']
        assert database.sql("""
            select string_agg(version::text,',' order by n)
            from (
              select max(r.version) version,a.n
              from jsonb_array_elements(:'acts'::jsonb) with ordinality a(item,n)
              join garage_act.payment_revisions r on r.order_id=(a.item->>'id')::uuid
              where a.n in (1,2) group by a.n
            ) marks;
        """, fixtures) == '1,2'
        assert _query(database, owner, APPLY, replacement)['id'] == replacement_id
        cancel = _apply_parameters(database, owner, 'bank_void', {'id': replacement_id}, bank_void_id)
        _query(database, owner, APPLY, cancel)
        marks = _query(database, owner, """
            select jsonb_agg(item->>'status' order by a.n)
            from jsonb_array_elements(public.garage_act_payments()) item
            join jsonb_array_elements(:'acts'::jsonb) with ordinality a(act,n)
              on item->>'order_id'=a.act->>'id' where a.n in (1,2);
        """, fixtures)
        assert marks == ['unknown', 'unpaid'], marks

        mark = {'order_id': visits[2], 'expected_version': 0, 'channel': 'bank_byn', 'status': 'paid'}
        first = _apply_parameters(database, owner, 'act_mark', mark, winner_id)
        second = _apply_parameters(database, owner, 'act_mark', {**mark, 'status': 'unpaid'}, loser_id)
        saved, stale = _race(database, owner, (APPLY, first), (APPLY, second))
        assert saved[0]['version'] == 1 and stale[1] == '40001', (saved, stale)
        assert '"version": 1' in stale[2] and '"draft"' in stale[2], stale

        current = _apply_parameters(database, owner, 'act_mark', {**mark, 'order_id': visits[3]}, legacy_racer_id)
        legacy, stale = _race(database, owner, (LEGACY_MARK, {'order_id': visits[3]}), (APPLY, current))
        assert legacy[0] == {'channel': 'cash', 'status': 'unpaid', 'version': 1} and stale[1] == '40001', (legacy, stale)
        assert '"current"' in stale[2] and '"cash"' in stale[2], stale

        assert database.sql("""
            select count(*) from garage_journal.commands
            where request_id in (select jsonb_array_elements_text(:'requests'::jsonb)::uuid);
        """, fixtures) == '4'
    finally:
        database.sql("""
            begin;
            delete from garage_journal.audit where
              request_id in (select jsonb_array_elements_text(:'requests'::jsonb)::uuid)
              or source_id in (select id from jsonb_to_recordset(:'acts'::jsonb) a(id uuid));
            delete from garage_journal.commands
              where request_id in (select jsonb_array_elements_text(:'requests'::jsonb)::uuid);
            delete from garage_act.alfort_receipt_cancellations
              where receipt_id in (select jsonb_array_elements_text(:'requests'::jsonb)::uuid);
            delete from garage_act.alfort_receipt_lines
              where receipt_id in (select jsonb_array_elements_text(:'requests'::jsonb)::uuid);
            delete from garage_act.alfort_receipts
              where id in (select jsonb_array_elements_text(:'requests'::jsonb)::uuid);
            delete from garage_act.documents where order_id in (select id from jsonb_to_recordset(:'acts'::jsonb) a(id uuid));
            delete from garage_act.reserved_numbers where number in (select number from jsonb_to_recordset(:'acts'::jsonb) a(number text));
            delete from garage_pay.commercial_terms
              where order_id in (select id from jsonb_to_recordset(:'acts'::jsonb) a(id uuid));
            delete from public.garage_orders where id in (select id from jsonb_to_recordset(:'acts'::jsonb) a(id uuid));
            commit;
        """, fixtures)
    print('Passed journal races, atomic replacement, stale legacy updates and access restrictions.')
