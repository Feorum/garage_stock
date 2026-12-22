"""Cross-session browser checks; SQL assertions use the same disposable database as the browsers."""
import asyncio
import json
import re
from threading import Barrier
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
from uuid import uuid4

from playwright.sync_api import expect, sync_playwright
from order_browser_helpers import open_visit


def import_sheet_order(db, owner, label):
    source, lease = str(uuid4()), str(uuid4())
    spreadsheet = 'synthetic-role-handoff-sheet'
    planned, vin = '2026-12-01', 'TEST0000000000225'
    payload = {
        'schema_version': 1, 'spreadsheet_id': spreadsheet, 'submission_id': str(uuid4()),
        'external_order_id': str(uuid4()), 'revision': 1, 'expected_order_version': None, 'action': 'submit',
        'order': {'vehicle': label, 'vehicle_group_code': 'VG02', 'planned_date': planned, 'vin': vin},
        'tasks': [{'external_task_id': str(uuid4()), 'work_code': code, 'options': {}} for code in ('W01', 'W09')],
    }
    db.sql(r"""
        begin;
        set local role authenticated;
        select set_config('request.jwt.claim.sub', :'owner', true) as subject \gset
        select garage_register_sheet('Synthetic handoff source', :'spreadsheet', :'source', repeat('g',40)) as registered \gset
        commit;
        insert into garage_sheet_pull_feeds(source_id,sheet_gid,credential_secret_id,lease_token,lease_expires_at)
          values (:'source','123456789',gen_random_uuid(),:'lease',now()+interval '30 minutes');
    """, {'owner': owner, 'spreadsheet': spreadsheet, 'source': source, 'lease': lease})
    params = {'source': source, 'payload': json.dumps(payload)}
    ingest = """
        begin;
        set local role service_role;
        select garage_ingest_sheet(:'source',repeat('g',40),:'payload'::jsonb);
        commit;
    """
    receipt = json.loads(db.sql(ingest, params))
    assert receipt['status'] == 'accepted', receipt
    assert json.loads(db.sql(ingest, params)) == receipt
    order_id = db.sql("select order_id from garage_sheet_orders where source_id=:'source';", {'source': source})
    record = next(row for row in db.rpc(owner, 'garage_list_orders') if row['id'] == order_id)

    def feedback(complete):
        result = json.loads(db.sql("""
            begin;
            set local role service_role;
            select garage_sheet_feedback(:'source',:'lease',1);
            commit;
        """, {'source': source, 'lease': lease}))
        row, = result['rows']
        assert row['order_id'] == order_id and row['source_keys'] == [f'{planned}|{vin}'], row
        assert row['complete'] is complete, row
        assert not re.search(r'kopeks|gross_amount|Условия владельца|Закончить вторую услугу', json.dumps(row, ensure_ascii=False))
        return row['block']

    return record, feedback


def exercise_browser(db, directory, chromium, owner, mechanic_a, mechanic_b, colleague):
    spec = spec_from_file_location('garage_team_smoke', Path(__file__).with_name('browser-smoke.py'))
    smoke = module_from_spec(spec)
    spec.loader.exec_module(smoke)
    for mechanic, rate in [(mechanic_a, 2500), (mechanic_b, 1500)]:
        db.rpc(owner, 'garage_save_mechanic_rate', p_mechanic_id=mechanic, p_effective_date='2000-01-01',
               p_rate_bp=rate, p_expected_rate_bp=None, p_request_id=str(uuid4()))
    label = 'Совместная работа на автомобиле'
    record, feedback = import_sheet_order(db, owner, label)
    task_id = next(t['id'] for t in record['tasks'] if t['work_code'] == 'W01')
    extra_task = next(t for t in record['tasks'] if t['work_code'] == 'W09')
    db.rpc(owner, 'garage_save_task_pricing', p_task_id=task_id, p_expected_version=0,
           p_override_kopeks=1550, p_private_comment='', p_request_id=str(uuid4()))
    db.rpc(owner, 'garage_save_task_pricing', p_task_id=extra_task['id'], p_expected_version=0,
           p_override_kopeks=0, p_private_comment='', p_request_id=str(uuid4()))
    server, base = smoke.serve(directory.resolve())
    sessions = []
    competing = Barrier(2)
    first_checks = set()

    revisions = {}

    def board_revision(recipient):
        # RLS applies to the synthetic Realtime transport just as it does to a subscriber.
        value = db.sql(r"""begin; set local role authenticated;
            select set_config('request.jwt.claim.sub', :'actor', true) as subject \gset
            select revision from garage_board_updates where recipient_id=:'actor'; commit;""", {'actor': recipient})
        return int(value or 0)

    def new_page(browser, subject, name, role, route, width):
        revisions[subject] = board_revision(subject)
        context, page, errors, live = smoke.new_page(
            browser, {'userId': subject, 'profile': {'id': subject, 'name': name, 'role': role, 'active': True},
                      'appMetadata': {'mechanic_color': {mechanic_a:'red', mechanic_b:'blue'}.get(subject)},
                      'initialBoardRevision': revisions[subject]},
            {'width': width, 'height': 844},
        )
        sessions.append((context, errors, live))
        async def transport(method, params):
            if method == 'garage_check_work' and params['p_task_id'] == task_id and subject not in first_checks:
                first_checks.add(subject)
                await asyncio.to_thread(competing.wait, 12)
            result = await asyncio.to_thread(db.transport, subject, method, params)
            if method in ('garage_check_work', 'garage_uncheck_work', 'garage_submit_work',
                          'garage_vehicle_action', 'garage_close_review') and not result['error']:
                recipients = list(revisions)
                current_rows = await asyncio.gather(*(asyncio.to_thread(board_revision, recipient) for recipient in recipients))
                for recipient, revision in zip(recipients, current_rows):
                    revisions[recipient] = max(revisions[recipient], revision)
            return result
        page.expose_function('__garageReadFixtureRevision', lambda: revisions[subject])
        page.expose_function('__garageRpcFixture', transport)
        page.goto(f'{base}/index.html#{route}')
        return page

    def work(page, key=task_id):
        return page.locator(f'[data-vehicle-id="{record["id"]}"] [data-task-id="{key}"]')

    def current():
        return next(row for row in db.rpc(owner, 'garage_list_orders') if row['id'] == record['id'])

    def handoff(page, note, *, complete=False):
        label = 'Передать владельцу' if complete else 'Передать с остатком'
        submitted = page.evaluate("__garageCalls.filter(call => call.name === 'garage_submit_work').length")
        page.get_by_role('button', name=label, exact=True).click()
        assert page.evaluate("__garageCalls.filter(call => call.name === 'garage_submit_work').length") == submitted
        form = page.locator('form.vehicle-handoff')
        expect(form.get_by_role('heading', name='Передача владельцу', exact=True)).to_be_focused()
        for task in record['tasks']:
            item = form.get_by_text(task['work_name'], exact=True)
            expect(item).to_be_visible()
            if not complete and task['id'] == task_id:
                expect(form.locator('details').get_by_text(task['work_name'], exact=True)).to_be_visible()
        comment = form.get_by_label('Комментарий владельцу')
        comment.fill(note)
        confirm_handoff = form.get_by_role('button', name=re.compile(r'^Передать (владельцу|с остатком)$'))
        confirm_handoff.click()
        notice = page.get_by_role('status').filter(has_text='Автомобиль передан владельцу.')
        review = form.get_by_role('button', name='Я проверил изменения', exact=True)
        expect(notice.or_(review)).to_be_visible()
        if review.is_visible():
            expect(comment).to_have_value(note)
            review.click()
            confirm_handoff.click()
        expect(notice).to_be_visible()
        expect(form).to_be_hidden()

    try:
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(executable_path=chromium, headless=True, args=['--no-sandbox'])
            try:
                a = new_page(browser, mechanic_a, 'Андрей', 'mechanic', '', 320)
                b = new_page(browser, mechanic_b, 'Миша', 'mechanic', f'manager-orders/{record["id"]}', 390)
                other = new_page(browser, colleague, 'Механик В', 'mechanic', 'shift', 390)
                for page in (a, b, other):
                    nav = page.get_by_role('navigation', name='Кабинет механика')
                    expect(nav.get_by_role('link')).to_have_text(['Мои работы', 'Календарь', 'История', 'Мои выплаты'])
                    expect(nav.get_by_role('link', name='Мои работы', exact=True)).to_have_attribute('aria-current', 'page')
                    open_visit(page, record['id'])
                    expect(work(page).get_by_role('checkbox')).to_be_enabled()
                    expect(work(page, extra_task['id']).get_by_role('checkbox')).to_be_enabled()
                assert 'Pending' in feedback(False)
                # Both real RPC requests reach PostgreSQL together from the two independent accounts.
                work(a).get_by_role('checkbox').click()
                work(b).get_by_role('checkbox').click()
                expect(work(a).locator(f'[data-mechanic-id="{mechanic_a}"]')).to_be_visible()
                expect(work(b).locator(f'[data-mechanic-id="{mechanic_b}"]')).to_be_visible()
                for page, recipient in ((a, mechanic_a), (b, mechanic_b), (other, colleague)):
                    for person, name, color in ((mechanic_a,'Андрей','rgb(255, 147, 157)'), (mechanic_b,'Миша','rgb(138, 196, 255)')):
                        marker = work(page).locator(f'[data-mechanic-id="{person}"]')
                        expect(marker).to_be_visible(timeout=2000)
                        expect(marker).to_have_text('Вы' if recipient == person else name)
                        expect(work(page).locator('.mb-participation.is-ready')).to_contain_text('Готово')
                        if recipient == person:
                            identity = page.locator(f'header [data-mechanic-id="{person}"]')
                            expect(identity).to_have_text(name)
                            assert identity.evaluate("el => getComputedStyle(el, '::before').backgroundColor") == color
                    assert not page.evaluate("""__garageCalls.some(c => ['garage_team_action', 'garage_vehicle_action',
                        'garage_manager_intakes', 'garage_pay_worklist', 'garage_order_financials', 'garage_owner_review_prices',
                        'garage_order_payroll', 'garage_mechanic_rates', 'garage_review_snapshot', 'garage_close_review'].includes(c.name))""")
                    assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
                assert db.sql("select count(*) from garage_task_completions where task_id=:'id';", {'id':task_id}) == '1'
                assert len([row for row in db.rpc(owner,'garage_pay_worklist') if row['task_id'] == task_id]) == 1
                assert {p['mechanic_id'] for p in next(t for t in current()['tasks'] if t['id'] == task_id)['participants']} == {mechanic_a,mechanic_b}
                self_check = work(a).get_by_role('checkbox')
                expect(self_check).to_be_checked()
                expect(work(b).get_by_role('checkbox')).to_be_checked()
                expect(work(other).get_by_role('checkbox')).not_to_be_checked()
                self_check.click()
                for page in (a, b, other):
                    expect(work(page).locator(f'[data-mechanic-id="{mechanic_a}"]')).to_have_count(0)
                    expect(work(page).locator(f'[data-mechanic-id="{mechanic_b}"]')).to_be_visible()
                expect(work(b).get_by_role('checkbox')).to_be_checked()
                assert next(t for t in current()['tasks'] if t['id'] == task_id)['status'] == 'completed'
                self_check.click()
                for page in (a, b):
                    expect(work(page).locator(f'[data-mechanic-id="{mechanic_a}"]')).to_be_visible()
                handoff(a, 'Проверить вторую услугу до выдачи')
                pay = new_page(browser, owner, 'Test Owner', 'admin', '', 390)
                nav = pay.get_by_role('navigation', name='Кабинет владельца')
                expect(nav.get_by_role('link').first).to_have_accessible_name('Сегодня')
                expect(nav.get_by_role('link').first).to_have_attribute('aria-current', 'page')
                pay.get_by_role('link', name='Все передачи').click()
                review = pay.locator(f'article[data-order-id="{record["id"]}"]')
                expect(pay.get_by_role('region', name='Требуют доработки').locator(f'article[data-order-id="{record["id"]}"]')).to_be_visible()
                first_task = next(task for task in record['tasks'] if task['id'] == task_id)
                completed = review.get_by_role('listitem').filter(has_text=first_task['work_name'])
                expect(completed).to_contain_text(re.compile(r'15,50\s*BYN'))
                expect(completed.locator('.executor-marker')).to_have_count(2)
                expect(review.get_by_role('listitem').filter(has_text=extra_task['work_name'])).to_have_count(0)
                expect(review.get_by_text('Проверить вторую услугу до выдачи', exact=True)).to_be_visible()
                expect(review.get_by_role('button', name='Закрыть заказ', exact=True)).to_have_count(0)
                workflow = current()['vehicle_workflow']
                assert workflow['state'] == 'review' and workflow['unfinished_count'] == 1
                assert not workflow['can_close']
                partial_block = feedback(False)
                assert 'Pending' in partial_block and any(
                    'Completed' in line and 'Андрей' in line and 'Миша' in line for line in partial_block.splitlines()
                ), partial_block
                review.locator('.owner-review-title').click()
                drawer = pay.get_by_role('dialog', name='Карточка заказа')
                scope = drawer.get_by_role('region', name='Состав заказа')
                expect(scope.get_by_text(extra_task['work_name'], exact=True)).to_be_visible()
                expect(drawer.get_by_role('button', name='Закрыть заказ', exact=True)).to_have_count(0)
                pay.keyboard.press('Escape')
                expect(drawer).to_have_count(0)
                review.get_by_role('button', name='Вернуть', exact=True).click()
                review.get_by_label('Комментарий механику (необязательно)', exact=True).fill('Закончить вторую услугу')
                review.get_by_role('button', name='Вернуть в работу', exact=True).click()
                expect(review).to_have_count(0)
                assert 'Pending' in feedback(False)
                returned = open_visit(a, record['id'])
                note = returned.get_by_role('region', name='Комментарий владельца', exact=True)
                expect(note.get_by_text('Закончить вторую услугу', exact=True)).to_be_visible()
                expect(returned.get_by_text('Закончить вторую услугу', exact=True)).to_have_count(1)
                for mechanic in (b, other):
                    peer_card = open_visit(mechanic, record['id'])
                    expect(peer_card.get_by_text('Закончить вторую услугу', exact=True)).to_have_count(0)
                expect(self_check).to_be_enabled()
                work(a, extra_task['id']).get_by_role('checkbox').click()
                expect(work(a,extra_task['id']).locator(f'[data-mechanic-id="{mechanic_a}"]')).to_be_visible()
                handoff(a, 'Все услуги проверены', complete=True)
                expect(pay.get_by_role('region', name='Все работы выполнены').locator(f'article[data-order-id="{record["id"]}"]')).to_be_visible()
                expect(review.get_by_role('listitem').filter(has_text=extra_task['work_name'])).to_contain_text(re.compile(r'0,00\s*BYN'))
                expect(review.get_by_text('Все услуги проверены', exact=True)).to_be_visible()
                assert 'Pending' not in feedback(True)
                link = review.get_by_role('link', name='Сверить', exact=True)
                expect(link).to_have_attribute('href', f'#orders/{record["id"]}')
                link.click()
                drawer.get_by_role('button', name='Сверить и закрыть', exact=True).click()
                close = drawer.get_by_role('button', name='Закрыть заказ', exact=True)
                expect(close).to_be_enabled()
                old_snapshot = db.rpc(owner, 'garage_review_snapshot', p_order_id=record['id'])
                assert not old_snapshot['requires_acknowledgement'], old_snapshot
                assert pay.evaluate('document.documentElement.scrollWidth <= innerWidth')

                # Another owner session changes a price without changing the order version.
                private_comment = 'Условия владельца'
                db.rpc(owner, 'garage_save_task_pricing', p_task_id=task_id, p_expected_version=1,
                       p_override_kopeks=1600, p_private_comment=private_comment, p_request_id=str(uuid4()))
                updated = db.rpc(owner, 'garage_review_snapshot', p_order_id=record['id'])
                assert updated['order_version'] == old_snapshot['order_version']
                assert updated['token'] != old_snapshot['token']
                close.click()
                refresh = drawer.get_by_role('button', name='Обновить сверку', exact=True)
                expect(refresh).to_be_visible()
                assert current()['status'] == 'published'
                refresh.click()
                expect(close).to_be_enabled()
                owner_note = 'Внутреннее решение по выдаче'
                drawer.get_by_text('Комментарий к закрытию', exact=True).click()
                drawer.get_by_role('textbox', name='Комментарий к закрытию', exact=True).fill('Сумма 290 BYN')
                close.click()
                expect(drawer.get_by_text('Укажите в комментарии только сведения о работе.')).to_be_visible()
                expect(close).to_be_enabled()
                assert current()['status'] == 'published'
                drawer.get_by_role('textbox', name='Комментарий к закрытию', exact=True).fill(owner_note)
                close.click()
                expect(review).to_have_count(0)
                assert current()['status'] == 'closed'
                assert 'Pending' not in feedback(True)
                assert db.rpc(owner, 'garage_pay_history', p_task_id=task_id) == []
                timeline = db.rpc(owner, 'garage_order_timeline', p_order_id=record['id'])
                assert timeline['status'] == 'closed' and timeline['closed_at']
                assert [event['action'] for event in timeline['events']] == ['handoff', 'return', 'handoff', 'close']
                assert db.transport(colleague, 'garage_order_timeline', {'p_order_id': record['id']})['error']['code'] == '42501'
                for actor in (mechanic_a, mechanic_b):
                    scope = db.rpc(actor, 'garage_order_timeline', p_order_id=record['id'])
                    assert scope == timeline
                    assert set(scope) == {'order_id', 'status', 'closed_at', 'events'}
                    assert all(set(event) == {'action', 'created_at'} for event in scope['events'])
                    for method in ('garage_review_snapshot', 'garage_order_financials', 'garage_order_payroll'):
                        denial = db.transport(actor, method, {'p_order_id': record['id']})
                        assert denial['error']['code'] == '42501' and denial['data'] is None, denial
                    denial = db.transport(actor, 'garage_close_review', {
                        'p_order_id': record['id'], 'p_expected_version': updated['order_version'],
                        'p_expected_token': updated['token'], 'p_acknowledge_missing': True,
                        'p_request_id': str(uuid4()), 'p_note': '',
                    })
                    assert denial['error']['code'] == '42501' and denial['data'] is None, denial
                a.get_by_role('link', name='История', exact=True).click()
                history = open_visit(a, record['id'])
                history.get_by_text('События заказа', exact=True).click()
                history_panel = history.locator('.order-timeline')
                expect(history_panel.get_by_text('Закрыт', exact=True)).to_be_visible()
                expect(history_panel.get_by_text('Возвращён в работу', exact=True)).to_be_visible()
                expect(history_panel.get_by_role('listitem').filter(has_text='Закрыт').locator('time')).to_have_attribute('datetime', timeline['closed_at'])
                assert not re.search(r'BYN|НДС|16,00|Условия владельца', history.inner_text())
                expect(history).not_to_contain_text(owner_note)
                if drawer.is_visible():
                    pay.keyboard.press('Escape')
                pay.get_by_role('link', name='Заказы', exact=True).click()
                pay.locator('.owner-archive > summary').click()
                pay.locator(f'main a[href="#orders/{record["id"]}"]').click()
                drawer.get_by_text('История заказа', exact=True).click()
                expect(drawer.locator('.order-timeline > ol > li time').last).to_have_attribute('datetime', timeline['closed_at'])
                expect(pay.get_by_role('button', name='Распределить', exact=True)).to_have_count(0)
                pay.get_by_role('button', name='Изменить заказ', exact=True).click()
                expect(pay.get_by_text('Данные и состав работ', exact=True)).to_have_count(0)
                card = pay.locator(f'tbody[data-task-id="{task_id}"]')
                card.get_by_role('link', name='К расчёту заказа').click()
                expect(pay).to_have_url(f'{base}/index.html#orders/{record["id"]}/payroll')
                payroll = pay.locator('.order-payroll')
                initial = db.rpc(owner, 'garage_order_payroll', p_order_id=record['id'])
                assert initial['closed'] and initial['applicable'] and not initial['missing_rates']
                assert len(initial['lines']) == 2 and 0 < initial['total_kopeks'] <= initial['cap_kopeks']
                for name, value in [('Андрей', '10,01'), ('Миша', '10,00')]:
                    payroll.get_by_role('button', name='Изменить сумму · ' + name, exact=True).click()
                    payroll.get_by_label(name + ', BYN', exact=True).fill(value)
                    payroll.get_by_role('button', name='Сохранить расчёт').click()
                    expect(payroll.get_by_role('button', name='Изменить сумму · ' + name, exact=True)).to_contain_text(value)
                saved = db.rpc(owner, 'garage_order_payroll', p_order_id=record['id'])
                assert saved['total_kopeks'] == 2001 and saved['excess_kopeks'] == 2001 - saved['cap_kopeks']
                assert {p['mechanic_id']:p['kopeks'] for p in saved['people']} == {mechanic_a:1001, mechanic_b:1000}
                assert [row['operation'] for row in saved['history']] == ['save', 'save', 'close']
                assert db.rpc(owner, 'garage_pay_history', p_task_id=task_id) == []
            finally:
                browser.close()
    finally:
        server.shutdown()
        server.server_close()
    for _, errors, requests in sessions:
        assert not errors and not requests, (errors, requests)
    print('Passed synthetic sheet import and I/J feedback, four browser sessions at 320/390 px, partial/full handoff, scoped return and history, stale review rejection, closure and Owner-only accruals.')
