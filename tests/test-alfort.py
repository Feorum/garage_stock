"""Synthetic reader and webhook requests, real PostgreSQL roles, built mobile app."""
import argparse
import csv
from datetime import datetime, timezone
import importlib.util
import io
import json
from pathlib import Path
import re
import subprocess
from uuid import uuid4


def local_module(name):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(name + '.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


team = local_module('test-team-workflow')
OWNER, WORKER = team.OWNER, team.A
SHEET, GID = 'SyntheticAlfortWorkbook', '1349432906'
HEADERS = [
    [f'Столбец {n}' for n in range(1, 13)],
    ['Столбец 1', 'День ', 'Менеджер', 'Автомобиль', 'VIN', 'Цвет', 'Оклейка',
     'Тонировка', 'Готовность', 'Место', 'Дата выдачи авто', 'Примечание'],
]


def edge(db, source, body, minute=0, webhook=False):
    """Forward only the handler's named RPC calls as service_role. No HTTP listener."""
    proc = subprocess.Popen(['node', str(Path(__file__).with_name('alfort-edge.mjs'))],
                            stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
    def send(value):
        proc.stdin.write(json.dumps(value) + '\n')
        proc.stdin.flush()
    try:
        send(dict(source=source, body=body, minute=minute, webhook=webhook))
        for line in proc.stdout:
            message = json.loads(line)
            if 'rpc' not in message:
                assert proc.wait(timeout=10) == 0
                return message
            method = message['rpc']
            assert re.fullmatch('garage_[a-z_]+', method)
            args, variables = [], {}
            for name, value in message['args'].items():
                assert re.fullmatch('p_[a-z_]+', name)
                if value is None:
                    args.append(f'{name} => null')
                else:
                    variables[name] = value if isinstance(value, str) else json.dumps(value)
                    args.append(f"{name} => :'{name}'")
            try:
                data = db.sql(f"begin; set local role service_role; select to_jsonb(public.{method}({', '.join(args)})); commit;", variables)
                send(dict(status=200, data=json.loads(data or 'null')))
            except subprocess.CalledProcessError as error:
                if not webhook:
                    raise
                code = re.search(r'ERROR:\s+([0-9A-Z]{5}):', error.stderr).group(1)
                send(dict(status=400, data=dict(code=code)))
        raise AssertionError('Edge fixture stopped before returning a response')
    finally:
        if proc.poll() is None:
            proc.kill()
        proc.wait()
        proc.stdin.close()
        proc.stdout.close()


def exercise(db, directory=None, chromium=None):
    source = str(uuid4())
    db.sql(r"""
        begin;
        set local role authenticated;
        select set_config('request.jwt.claim.sub', :'owner', true) as subject \gset
        select garage_register_sheet('Synthetic ALFORT', :'sheet', :'source', repeat('g',40)) as registered \gset
        commit;
        insert into garage_sheet_pull_feeds(source_id,sheet_gid,credential_secret_id,reader_only)
          values (:'source',:'gid',gen_random_uuid(),true);
    """, dict(owner=OWNER, sheet=SHEET, source=source, gid=GID))
    try:
        db.sql("begin; " + team.ROLE + "\nselect garage_register_sheet('Duplicate', :'sheet', gen_random_uuid(), repeat('x',40)); commit;",
               dict(subject=OWNER, sheet=SHEET))
    except subprocess.CalledProcessError as error:
        assert '23505' in error.stderr
    else:
        raise AssertionError('The same workbook was registered twice')

    def row(n, scope='W01', checked='FALSE'):
        return ['13.11.2026', '#REF!', 'Тест', 'S50', f'TEST{n:013d}', '', scope, '',
                checked, 'Альфорт', 'Ожидаем приезда', 'Проверить кромку']
    active, old = row(901), row(902, checked='TRUE')
    ambiguous = row(903, 'Уточнить объём')
    duplicate = row(904)
    old[11] = 'Архивная проверка'
    rows = [active, old, ambiguous, duplicate, duplicate[:9] + ['Виталик', '', 'Другой пост']]
    rows.extend(row(n, checked='TRUE') for n in range(920, 931))
    def read(minute):
        stream = io.StringIO()
        csv.writer(stream).writerows(HEADERS + rows)
        note = 'До сверки с каталогом · 01.01.2026\nЗона маникюра в подарок'
        tint_note = ('Тонировка 15%' if minute >= 4 else 'Тонировка 5%') + '; выплата 81 BYN'
        notes = [[rows.index(active) + 3, note, tint_note]]
        read_at = datetime.now(timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')
        result = edge(db, source, dict(spreadsheet_id=SHEET, sheet_gid=GID, protocol='alfort_v1',
                                      csv=stream.getvalue(), cell_notes=notes, notes_read_at=read_at), minute)
        assert result['status'] == 200 and result['result']['failed'] == 0, result
        assert not result['result'].get('feedback') and 'ALFORT_READ_ONLY' in str(result)
    def orders(actor):
        return [o for o in db.rpc(actor, 'garage_list_orders') if o.get('alfort_source')]
    def order(actor):
        items = orders(actor)
        assert len(items) == 1, len(items)
        return items[0]
    def intakes():
        return {i['latest']['vin']: i for i in db.rpc(OWNER, 'garage_manager_intakes') if i['source_id'] == source}
    read(0)
    assert not orders(OWNER)
    rows.reverse()
    read(2)
    record = order(WORKER)
    oid = record['id']
    assert {t['work_code'] for t in record['tasks']} == {'OPS_PREP','OPS_HEAT','W01'}
    tid = next(t['id'] for t in record['tasks'] if t['work_code']=='W01')
    intake = intakes()
    assert len(intake) == 15 and intake[old[4]]['status'] == 'history'
    assert intake[ambiguous[4]]['status'] == 'pending' and not intake[ambiguous[4]]['order_id']
    assert len(intake[duplicate[4]]['observations']) == 2 and not intake[duplicate[4]]['order_id']
    assert db.transport(WORKER, 'garage_manager_intakes', {})['error']
    assert db.transport(WORKER, 'garage_order_financials', {'p_order_id': oid})['error']
    assert db.transport(WORKER, 'garage_pay_history', {'p_task_id': tid})['error']
    assert record['alfort_source']['day'] == '#REF!'
    assert record['alfort_source']['notes'] == active[11]
    assert 'в подарок' in record['alfort_source']['wrapping_note']
    assert '81 BYN' not in str(record)
    if directory:
        browser(db, directory, chromium, oid, intake, old[4], duplicate[4])
    db.rpc(OWNER, 'garage_save_task_pricing', p_task_id=tid, p_expected_version=0,
           p_override_kopeks=12345, p_private_comment='private-fixture', p_request_id=str(uuid4()))
    db.rpc(WORKER, 'garage_check_work', p_task_id=tid, p_request_id=str(uuid4()))
    for t in record['tasks']:
        if t['id'] != tid:
            db.rpc(WORKER, 'garage_check_work', p_task_id=t['id'], p_request_id=str(uuid4()))
    before = order(OWNER)
    price = db.rpc(OWNER, 'garage_order_financials', p_order_id=oid)
    rows.append(active[:9] + ['Виталик', '', 'Спорная строка'])
    read(3)
    assert order(WORKER)['alfort_source_ambiguous']
    assert order(WORKER)['alfort_source']['notes'] == 'Проверить кромку'
    assert len(intakes()[active[4]]['observations']) == 2
    rows.pop()
    active[8:] = ['TRUE', 'Виталик', '15.11.2026', 'Оплата 98123 BYN']
    old[8] = 'FALSE'
    read(4)
    read(6)
    after = order(OWNER)
    assert after['id'] == oid and after['tasks'] == before['tasks']
    assert after['status'] == before['status'] and after['version'] == before['version']
    assert db.rpc(OWNER, 'garage_order_financials', p_order_id=oid) == price
    assert db.rpc(OWNER, 'garage_pay_history', p_task_id=tid) == []
    assert after['alfort_source']['notes'] == active[11]
    worker = order(WORKER)
    assert worker['alfort_source']['location'] == active[9]
    assert worker['alfort_source']['handover'] == active[10]
    assert '98123' not in str(worker) and 'private-fixture' not in str(worker)
    assert intakes()[old[4]]['status'] == 'history'
    forged = dict(schema_version=1, spreadsheet_id=SHEET, submission_id=str(uuid4()),
                  external_order_id=str(uuid4()), revision=1, expected_order_version=None, action='submit',
                  order=dict(vehicle='S50', vehicle_group_code='VG02', planned_date='2026-11-13', vin=old[4]),
                  tasks=[dict(external_task_id=str(uuid4()), work_code='W01', options={})])
    rejection = edge(db, source, forged, webhook=True)
    assert rejection['status'] == 409, rejection
    assert order(OWNER)['id'] == oid
    db.rpc(WORKER, 'garage_submit_work', p_order_id=oid, p_expected_version=worker['version'],
           p_request_id=str(uuid4()))
    review = db.rpc(OWNER, 'garage_review_snapshot', p_order_id=oid)
    db.rpc(OWNER, 'garage_close_review', p_order_id=oid, p_expected_version=review['order_version'],
           p_expected_token=review['token'], p_request_id=str(uuid4()), p_acknowledge_missing=True)
    active[6:9] = ['Уточнить кромку', 'Задние стёкла · уточнить', 'FALSE']
    read(8)
    assert len(order(WORKER)['tasks']) == 3
    assert order(WORKER)['status'] == 'closed'
    if directory:
        browser(db, directory, chromium, oid, intake, old[4], duplicate[4], closed=True)
    print('PASS ALFORT reader, webhook, SQL roles, history, stable work and financial privacy')


def browser(db, directory, chromium, oid, intake, historical, duplicate, closed=False):
    from playwright.sync_api import expect, sync_playwright
    from order_browser_helpers import open_visit
    smoke = local_module('browser-smoke')
    server, base = smoke.serve(directory.resolve())

    def fits(page):
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        for element in page.locator('[data-alfort-column]:visible').all():
            assert element.evaluate("(e) => e.scrollWidth <= e.clientWidth + 1")

    def details(page, mechanic=False):
        panel = page.locator('details[data-alfort-source]:visible').first
        expect(panel).to_be_visible()
        if panel.get_attribute('open') is None:
            panel.locator('summary').first.focus()
            page.keyboard.press('Enter')
        for column in 'ABCDEFGHIJKL':
            if mechanic and column == 'I':
                expect(panel.locator('[data-alfort-column="I"]')).to_have_count(0)
                continue
            expect(panel.locator(f'[data-alfort-column="{column}"]').first).to_be_visible()
        fits(page)
        return panel

    try:
        with sync_playwright() as pw:
            app = pw.chromium.launch(executable_path=chromium, headless=True)
            try:
                for width in (320, 390, 1280):
                    for actor, role in [(WORKER, 'mechanic'), (OWNER, 'admin')]:
                        ctx, page, errors, live = smoke.new_page(app, {
                            'userId': actor, 'profile': dict(id=actor, name='Тест', role=role, active=True)
                        }, dict(width=width, height=844))
                        def transport(method, params):
                            return db.transport(actor, method, params)
                        page.expose_function('__garageRpcFixture', transport)
                        def visit(route):
                            page.goto(f'{base}/index.html#{route}')
                        if actor == WORKER:
                            visit('history' if closed else 'my-work')
                            if not closed:
                                preview = page.locator(f'[data-vehicle-id="{oid}"] [data-alfort-preview]')
                                expect(preview).to_contain_text('Альфорт')
                                expect(preview).to_contain_text('Ожидаем приезда')
                                expect(preview).not_to_contain_text('Готовность в таблице')
                                expect(preview).not_to_contain_text('Не отмечено')
                            open_visit(page, oid)
                        else:
                            visit('orders/' + oid)
                        comment = page.get_by_role('region', name='Комментарий к Заказу', exact=True)
                        expect(comment).to_contain_text(('Оплата 98123 BYN' if actor == OWNER else 'Скрыто')
                                                        if closed else 'Проверить кромку')
                        expect(comment).not_to_contain_text('Зона маникюра в подарок')
                        panel = details(page, actor == WORKER)
                        wrapping = panel.locator('[data-alfort-column="G"]').first
                        tint = panel.locator('[data-alfort-column="H"]').first
                        expect(wrapping.locator('mark')).to_have_text('в подарок')
                        expect(wrapping).to_contain_text('Зона маникюра в подарок')
                        expect(tint).to_contain_text('Тонировка 15%' if closed else 'Тонировка 5%')
                        expect(tint).to_contain_text('81 BYN' if actor == OWNER else 'Скрыто')
                        expect(panel).to_contain_text('#REF!')
                        expect(panel).to_contain_text('Пусто')
                        if closed:
                            expect(panel).to_contain_text('Виталик')
                            expect(panel).to_contain_text('15.11.2026')
                            expect(panel).to_contain_text('Уточнить кромку')
                            expect(panel).to_contain_text('Задние стёкла · уточнить')
                            expect(panel).to_contain_text('98123' if actor == OWNER else 'Скрыто')
                        else:
                            expect(panel).to_contain_text('Проверить кромку')
                        if actor == OWNER and not closed:
                            visit('reports')
                            archive = page.locator('[data-alfort-history]')
                            expect(archive.locator('a')).to_have_count(10)
                            archive.get_by_role('button', name=re.compile('Показать ещё')).click()
                            expect(archive.locator('a')).to_have_count(12)
                            archive.locator('summary').press('Enter')
                            expect(archive.locator('a').first).to_be_hidden()
                            archive.locator('summary').press('Enter')
                            expect(archive.locator('a').first).to_be_visible()
                            expect(archive.locator('a')).to_have_count(12)
                            page.get_by_label('Поиск по истории GPT ALFORT').fill(historical)
                            page.locator('[data-alfort-history] a').first.click()
                            expect(details(page)).to_contain_text('Архивная проверка')
                            visit('orders/intake-' + intake[duplicate]['id'])
                            expect(details(page)).to_contain_text('Другой пост')
                            visit('sheets')
                            expect(page.locator('[data-alfort-read-only]').first).to_be_visible()
                            fits(page)
                        assert not errors and not live, (errors, live)
                        ctx.close()
            finally:
                app.close()
    finally:
        server.shutdown()
        server.server_close()
    print('PASS 320/390/1280 owner and mechanic', 'closed' if closed else 'active')


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--directory', type=Path, help='Built app directory for browser checks')
    parser.add_argument('--chromium')
    args = parser.parse_args()
    with team.Database() as database:
        database.setup()
        for suite in ("alfort.sql","completion-acts.sql","task-pricing.sql"):
            database.sql(Path(__file__).with_name(suite).read_text())
        exercise(database, args.directory, args.chromium)
