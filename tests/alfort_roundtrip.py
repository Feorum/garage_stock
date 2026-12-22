"""Synthetic orders only. The real book ID identifies a profile inside a disposable DB.
The edge handler uses the pipe-only fixture from test-alfort. No network calls.
"""
import base64
import csv
from zipfile import ZipFile
from xml.etree import ElementTree as ET
import importlib.util
import io
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4

spec = importlib.util.spec_from_file_location("alfort_fixture", Path(__file__).with_name("test-alfort.py"))
alfort = importlib.util.module_from_spec(spec)
spec.loader.exec_module(alfort)
team = alfort.team
BOOK = "1TKdMetvVN6fmoey8cmWzEx7XNursvsUtU6lTW1tNB0U"


def exercise_roundtrip(db, directory=None, chromium=None):
    owner = team.OWNER
    people = [team.A, team.B, team.C]
    db.sql("update public.profiles set name='Фёдор' where id=:'id'", {'id': people[2]})
    source = str(uuid4())
    db.sql(r"""
        begin;
        set local role authenticated;
        select set_config('request.jwt.claim.sub', :'owner', true) as subject \gset
        select garage_register_sheet('GPT ALFORT', :'sheet', :'source', repeat('g',40)) as registered \gset
        commit;
        insert into garage_sheet_pull_feeds(source_id,sheet_gid,credential_secret_id,reader_only)
          values (:'source',:'gid',gen_random_uuid(),true);
    """, dict(owner=owner, sheet=BOOK, source=source, gid=alfort.GID))
    def row(n):
        return ['2026-12-06', 'Вс', 'Тест', 'S50', f'TEST{n:013d}', 'Белый', 'W11', '',
                'TRUE' if n == 5 else 'FALSE', 'Бокс 1', '07.12.2026', 'Оставить ключи']
    rows = [row(n) for n in range(1, 6)]
    rows[1][6] = 'W09, W10, W11'
    rows[3][11] = 'Текст из формулы'
    rows[4][11] = 'Выплата 887766 BYN'
    def read(minute, write=True, protocol='alfort_roundtrip_v1'):
        stream = io.StringIO()
        csv.writer(stream).writerows(alfort.HEADERS + rows)
        body = dict(spreadsheet_id=BOOK, sheet_gid=alfort.GID, csv=stream.getvalue(),
                    grid_rows=1000,csv_rows=len(rows)+2,protocol=protocol if write else 'alfort_complete_v1',
                    date_displays=[[n+3,'06.12'] for n in range(len(rows))],
                    cell_notes=[[n+3,'Заметка G','Заметка H'] for n in range(len(rows))],
                    notes_read_at=datetime.now(timezone.utc).isoformat(timespec='milliseconds').replace('+00:00','Z'))
        if write:
            body['blocked_rows'] = [i+3 for i,r in enumerate(rows) if r[4] == row(4)[4] and r[11]=='Текст из формулы']
        response = alfort.edge(db, source, body, minute)
        assert response['status'] == 200 and response['result']['failed'] == 0, response
        return response['result']

    def mirror():
        return db.rpc(owner, 'garage_alfort_mirror')['rows']

    def order(actor, oid):
        return next(o for o in db.rpc(actor, 'garage_list_orders') if o['id'] == oid)

    pre = {o['id'] for o in db.rpc(owner, 'garage_list_orders')}
    read(0, False)
    read(2, False)
    baseline = mirror()
    assert len(baseline) == 5 and baseline[-1]['state'] == 'completed', baseline
    assert not baseline[-1]['order_id']
    # A visit absent at the instant of cutover enters the fixed manifest.
    # Its later exact return must unblock both task execution and feedback.
    stale_task = order(people[0],baseline[2]['order_id'])['tasks'][0]['id']
    returning = rows.pop(2)
    read(4, False)
    audit = db.rpc(owner, 'garage_alfort_cutover_audit', p_source_id=source)
    assert baseline[2]['order_id'] in {o['id'] for o in audit['archive_standard']}
    assert audit['source_rows'] == 4 and audit['checked_rows'] == 1
    db.rpc(owner, 'garage_apply_alfort_cutover',p_source_id=source,p_fingerprint=audit['fingerprint'])
    if directory:
        legacy_layout={'columns':['vehicle','amount'],'sort':{'column':'amount','direction':'desc'}}
        legacy_views=[{'id':'hidden','name':'п','columns':['vehicle']},
                      {'id':'kept','name':'Проверка','columns':['date','vehicle']}]
        db.rpc(owner,'garage_save_owner_preference',p_owner_id=owner,p_key='orderTable',
               p_value={'main':legacy_layout,'views':legacy_views})
        browser_step(db,directory,chromium,'activate',baseline[0]['order_id'])
        journal_settings=db.rpc(owner,'garage_owner_preferences')['orderTable']
        assert journal_settings['main']==legacy_layout and journal_settings['views']==legacy_views
        assert journal_settings['alfortMain']['sort'] is None and len(journal_settings['alfortMain']['columns'])==14
        browser_step(db,directory,chromium,'mechanic',baseline[0]['order_id'])
    assert db.transport(people[0],'garage_alfort_mirror',{})['error']
    for actor in (owner, people[0]):
        visible = db.rpc(actor, 'garage_list_orders')
        assert not pre.intersection(o['id'] for o in visible)
        if actor != owner:
            assert '887766' not in str(visible)
    assert db.transport(people[0],'garage_check_work',dict(p_task_id=stale_task,p_request_id=str(uuid4())))['error']
    assert db.sql("select garage_board.alfort_mirror_vin('TEST‑ 0000000000001')") == 'TEST0000000000001'
    rows.insert(2,returning)
    read(6, False)
    assert not any(x['state']=='removed' for x in mirror())
    assert order(owner,baseline[2]['order_id']) and order(people[0],baseline[2]['order_id'])
    for index, linked in enumerate(baseline[:4]):
        oid = linked['order_id']
        assert oid, linked
        tasks = order(people[0],oid)['tasks']
        assert sorted(task['work_code'] for task in tasks) == ['OPS_HEAT','OPS_PREP'] + (['W09','W10'] if index == 1 else []) + ['W11']
        if index == 3:
            priced = next(t['id'] for t in tasks if t['work_code']=='W11')
            db.rpc(owner,'garage_save_task_pricing',p_task_id=priced,p_expected_version=0,
                   p_override_kopeks=15000,p_private_comment='internal',p_request_id=str(uuid4()))
        for task in tasks:
            members = {'OPS_PREP':[people[2]], 'OPS_HEAT':[people[1]], 'W09':people[:1],'W10':people[:1],'W11':people[:index+1]}[task['work_code']]
            for worker in members:
                db.rpc(worker,'garage_check_work',p_task_id=task['id'],p_request_id=str(uuid4()))
        db.rpc(people[0],'garage_submit_work',p_order_id=oid,p_expected_version=order(people[0],oid)['version'],
               p_request_id=str(uuid4()))
        if directory and index==0:
            browser_step(db,directory,chromium,'close',oid)
            continue
        review = db.rpc(owner,'garage_review_snapshot',p_order_id=oid)
        db.rpc(owner,'garage_close_review',p_order_id=oid,p_expected_version=review['order_version'],
               p_expected_token=review['token'],p_request_id=str(uuid4()),p_acknowledge_missing=True)
    result = read(8)
    commands = result['alfort_commands']
    assert [c['row_number'] for c in commands] == [3,4,5], result
    assert commands[1]['block'].splitlines()[1:-1] == [
        'Фёдор - Подготовка', 'Миша - Загрев, Зона маникюра 50%',
        'Андрей - Лобач, Стойки, Зона маникюра 50%']
    for n,c in enumerate(commands):
        block = c['block']
        assert 'Подготовка' in block and 'Загрев' in block and 'Зона маникюра' in block
        assert block.count('%') == [0,2,3][n] and 'BYN' not in block
        if n:
            assert ('50%' if n==1 else '33%') in block
        rows[n][8] = 'TRUE'
        rows[n][11] += '\n\n' + block
    assert read(10)['alfort_commands'] == []
    assert '[Garage ALFORT' not in str(order(people[0],baseline[0]['order_id']).get('alfort_source'))
    if directory:
        custom = db.rpc(owner,'garage_save_custom_order',p_order_id=None,p_expected_version=0,p_request_id=str(uuid4()),
                        p_order=dict(vehicle='Кастомный заказ после перехода',services='',visit_date='2026-12-08',
                            status='open',customer_kopeks=334455,payments=[],allocations=[],works=[
                                dict(id=str(uuid4()),name='Полировка',kind='work',wrapping=False,payments=[
                                    dict(mechanic_id=people[0],kopeks=44444)])
                            ]))
        browser_step(db,directory,chromium,'performers',custom['id'])
    rows.reverse()
    read(12)
    assert [x['raw']['vin'] for x in mirror()] == [r[4] for r in rows]
    missing = rows.pop()
    read(14)
    assert len([x for x in mirror() if x['state']=='removed'])==1
    if directory:
        browser_step(db,directory,chromium,'removed')
    rows.insert(1,missing)
    read(16)
    assert not any(x['state']=='removed' for x in mirror())
    removed_id=baseline[3]['order_id']
    # Rehearse another switch with a matched, already issued document and
    # an independently checked manager row. Reservations alone are insufficient.
    db.rpc(owner,'garage_rollback_alfort_cutover',p_source_id=source)
    old = next(r for r in rows if r[4]==row(4)[4])
    old[8], old[11] = 'TRUE', 'Принято менеджером'
    assert read(18)['alfort_commands']==[]
    with io.BytesIO() as buf:
        with ZipFile(buf,'w') as template:
            template.write(Path(__file__).parent/'fixtures'/'act-template.xml','word/document.xml')
        encoded = base64.b64encode(buf.getvalue()).decode('ascii')
    db.sql('''insert into garage_act.config(customer_name,contractor_name,contract_number,contract_date,template_chunks,last_issued_number)
              values('Client','Shop','Q7','2026-11-01',1,'98/11') on conflict do nothing;
              insert into garage_act.template_parts(part_index,data_base64) values(0,:'template')
              on conflict(part_index) do update set data_base64=excluded.data_base64;''', {'template':encoded})
    meta = db.rpc(owner,'garage_act_get',p_order_id=removed_id)
    # The current issue operation freezes both the task prices and the register's original total.
    frozen_quote = {'agreed_total_kopeks': None, 'listed': {priced:15000}, 'allocated': {priced:15000}}
    issued = db.rpc(owner,'garage_act_save',p_order_id=removed_id,p_number=meta['suggested_number'],
                    p_contract_number=meta['contract_number'],p_contract_date=meta['contract_date'],
                    p_act_date=meta['act_date'],p_vin=old[4],p_expected_version=0,
                    p_expected_order_version=order(owner,removed_id)['version'],
                    p_expected_amounts={'mode':'grouped','quote':frozen_quote})
    assert issued['number'] and issued['pricing_snapshot']==frozen_quote
    assert next(row for row in db.rpc(owner,'garage_act_payments') if row['order_id']==removed_id)['amount_kopeks']==15000
    assert int(db.sql("select count(*) from garage_payroll.revisions where order_id=:'oid'",{'oid':removed_id}))>0
    def financial_history():
        return [db.sql(f"select md5(coalesce(jsonb_agg(to_jsonb(t) order by to_jsonb(t)::text)::text,'')) from {table} t")
                for table in ('garage_payroll.revisions','garage_pay.revisions','garage_ledger.rows','garage_ledger.revisions')]
    db.sql('''insert into garage_ledger.imports(id,name,filename,source_sha256,status)
              values(:'book','Synthetic receipts','receipts.xlsx',repeat('e',64),'ready');
              insert into garage_ledger.sheets(id,import_id,sheet_key,name,sort)
              values(:'sheet',:'book','one','Fixture',1);
              insert into garage_ledger.rows(id,sheet_id,section,position,original_section,cells)
              values(:'row',:'sheet','settlement',1,'settlement',
                jsonb_build_object('B','{"type":"number","value":42}'::jsonb,'C',
                  jsonb_build_object('type','string','value','Cash','origin_order','standard:'||:'oid')));
              insert into garage_ledger.revisions(row_id,version,actor_id,action,after_state,reason,request_id)
              select id,1,:'actor','add',jsonb_build_object('cells',cells),'Cash',gen_random_uuid()
                from garage_ledger.rows where id=:'row';''',
           dict(book=str(uuid4()),sheet=str(uuid4()),row=str(uuid4()),oid=removed_id,actor=owner))
    prior = financial_history()
    audit = db.rpc(owner,'garage_alfort_cutover_audit',p_source_id=source)
    assert any(x['order_id']==removed_id and x['impact']['act'] and x['impact']['ledger'] for x in audit['preserve'])
    db.rpc(owner,'garage_apply_alfort_cutover',p_source_id=source,p_fingerprint=audit['fingerprint'])
    assert read(20)['alfort_commands']==[]
    assert db.rpc(owner,'garage_act_get',p_order_id=removed_id)['number']==issued['number']
    if directory:
        rates = db.rpc(owner,'garage_order_financials',p_order_id=removed_id)
        current_price = next(task for task in rates['tasks'] if task['task_id']==priced)
        db.rpc(owner,'garage_save_task_pricing',p_task_id=priced,p_expected_version=current_price['private_version'],
               p_override_kopeks=19000,p_private_comment='synthetic price after issue',p_request_id=str(uuid4()))
        rates = db.rpc(owner,'garage_order_financials',p_order_id=removed_id)
        assert next(task for task in rates['tasks'] if task['task_id']==priced)['effective_kopeks']==19000
        browser_step(db,directory,chromium,'download',removed_id)
        browser_step(db,directory,chromium,'delete',removed_id)
    else:
        version=order(owner,removed_id)['version']
        db.rpc(owner,'garage_delete_order',p_order_id=removed_id,p_custom=False,
               p_expected_version=version,p_request_id=str(uuid4()))
    read(22)
    assert financial_history()==prior
    assert db.sql("select number from garage_act.documents where order_id=:'oid'",{'oid':removed_id})==issued['number']
    assert db.sql("select amount_kopeks from garage_act.issued_amounts where order_id=:'oid'",{'oid':removed_id})=='15000'
    assert sum(x['state']=='removed' for x in mirror())==1
    assert db.sql("select count(*) from garage_task_completions where order_id=:'oid'",{'oid':removed_id})=='3'
    db.rpc(owner,'garage_rollback_alfort_cutover',p_source_id=source)
    assert pre <= {o['id'] for o in db.rpc(owner,'garage_list_orders')}
    print('PASS ALFORT full scan, cutover, participants 1/2/3, review, retry, sort, disappearance, return and rollback')
    rows.append(row(10))
    exercise_progress(db, source, rows[-1], read, mirror, order)
    return result


def exercise_progress(db, source, row, read, mirror, order):
    # The same source transitions from the old, completion-only protocol.
    owner, a, b, c = team.OWNER, team.A, team.B, team.C
    original = row[11]
    minute = 22

    def poll():
        nonlocal minute
        minute += 2
        result = read(minute, protocol='alfort_progress_v1')
        return [cmd for cmd in result['alfort_commands'] if cmd['source_key'].endswith(row[4])]

    def dispatch(command):
        response = alfort.edge(db, source, dict(spreadsheet_id=BOOK, sheet_gid=alfort.GID,
                              protocol='alfort_progress_dispatch_v1', commands=[command]))
        return response['status'] == 200 and response['result'].get('valid') is True

    def apply(command, final=False):
        assert command['complete'] is final and dispatch(command), command
        prior = command['previous_block']
        assert row[11] == original + ('\n\n' + prior if prior else '')
        row[11] = original + ('\n\n' + command['block'] if command['block'] else '')
        if final:
            row[8] = 'TRUE'

    assert not poll() and not poll()
    oid = next(x['order_id'] for x in mirror() if x['raw']['vin'] == row[4])
    tasks = {t['work_code']:t['id'] for t in order(a,oid)['tasks']}

    def check(actor, code):
        db.rpc(actor,'garage_check_work',p_task_id=tasks[code],p_request_id=str(uuid4()))

    check(a,'W11')
    single, = poll()
    assert 'Андрей - Зона маникюра' in single['block'] and '%' not in single['block']
    apply(single)
    # No acknowledgement before the last confirmation is withdrawn.
    task = next(t for t in order(a,oid)['tasks'] if t['id']==tasks['W11'])
    db.rpc(a,'garage_uncheck_work',p_task_id=task['id'],p_expected_version=task['version'],p_request_id=str(uuid4()))
    undo, = poll()
    assert undo['block']=='' and undo['previous_block']==single['block']
    apply(undo)
    assert not poll() and row[11]==original and row[8]=='FALSE'

    check(a,'W11')
    stale, = poll()
    check(b,'W11')
    assert not dispatch(stale)
    pair, = poll()
    assert pair['block'].count('50%')==2
    apply(pair)
    check(c,'W11')
    check(c,'OPS_PREP')
    check(b,'OPS_HEAT')
    all_done, = poll()
    assert all_done['block'].count('33%')==3 and 'Загрев' in all_done['block']
    apply(all_done)
    assert order(a,oid)['alfort_source']['notes'] == original
    assert row[8]=='FALSE' and row[11].count('[Garage ALFORT ')==1

    # Owner closure overtakes the ACK of an otherwise identical progress report.
    db.rpc(a,'garage_submit_work',p_order_id=oid,p_expected_version=order(a,oid)['version'],p_request_id=str(uuid4()))
    review = db.rpc(owner,'garage_review_snapshot',p_order_id=oid)
    db.rpc(owner,'garage_close_review',p_order_id=oid,p_expected_version=review['order_version'],
           p_expected_token=review['token'],p_request_id=str(uuid4()),p_acknowledge_missing=True)
    final, = poll()
    assert final['previous_block']==final['block']==all_done['block']
    apply(final, True)
    during_delivery = db.transport(owner,'garage_delete_order',dict(p_order_id=oid,p_custom=False,
        p_expected_version=order(owner,oid)['version'],p_request_id=str(uuid4())))
    assert during_delivery['error']['code']=='40001'
    assert row[8]=='TRUE' and not poll()
    assert order(a,oid)['alfort_source']['notes'] == original
    assert db.sql("select count(*) from garage_task_completions where order_id=:'oid'",{'oid':oid})=='3'
    assert db.sql("select has_function_privilege('authenticated','public.garage_alfort_progress_dispatch(uuid,text,text,text,jsonb)','execute')")=='f'
    assert not read(minute+2)['alfort_commands'], 'Legacy reader must never receive progress'
    print('PASS incremental L, last undo, stale dispatch, team shares, lost ACK, final checkbox and v1 isolation')


def browser_step(db, directory, chromium, step, oid=None):
    from playwright.sync_api import sync_playwright, expect
    smoke = alfort.local_module('browser-smoke')
    server, base = smoke.serve(directory.resolve())
    try:
        with sync_playwright() as pw:
            browser = pw.chromium.launch(executable_path=chromium, headless=True)
            actor = team.B if step == 'mechanic' else team.OWNER
            role = 'mechanic' if actor == team.B else 'admin'
            ctx, page, errors, live = smoke.new_page(browser, {
                'userId':actor, 'profile':dict(id=actor,name='Тест',role=role,active=True)
            },dict(width=390,height=844))
            page.expose_function('__garageRpcFixture',lambda method,args:db.transport(actor,method,args))
            page.set_default_timeout(7000)
            path = 'history' if step=='mechanic' else 'orders/'+oid if step in ('close','delete','download') else 'orders'
            page.goto(base + '/index.html#' + path)
            if step=='activate':
                journal=page.get_by_role('region',name='Список заказов',exact=True)
                expect(journal).to_have_count(1)
                expect(page.get_by_text('Переход на GPT ALFORT',exact=True)).to_have_count(0)
                expect(page.locator('.owner-alfort-preview')).to_have_count(0)
                completed=journal.locator('[data-alfort-state="completed"]')
                expect(completed).to_have_count(1)
                expect(completed.get_by_text('Отмечено',exact=True)).to_be_visible()
                live_row=journal.locator(f'[data-alfort-row="3"][data-order-id="{oid}"]')
                expect(live_row.get_by_text('Не отмечено',exact=True)).to_be_visible()
                expect(live_row.locator('time')).to_have_text('06.12')
                expect(live_row.locator('time')).to_have_attribute('datetime','2026-12-06')
                expect(live_row.locator('.od-cell-people .od-cell-value')).to_have_text('Не назначены')
                expect(live_row.locator('.od-cell-vehicle .od-cell-value')).to_contain_text('VIN …0001')
                expect(live_row).not_to_contain_text('TEST0000000000001')
                assert journal.locator('[data-alfort-row]').first.get_attribute('data-alfort-row') == '3'

                journal.get_by_role('button',name='Столбцы',exact=True).click()
                panel=journal.get_by_role('list',name='Столбцы таблицы')
                expect(panel.get_by_role('checkbox')).to_have_count(14)
                for label in ('Дата визита','День','Менеджер','Автомобиль','VIN','Цвет','Оклейка','Тонировка','Готовность в таблице',
                              'Место','Дата выдачи авто','Примечание','Исполнители','Статус'):
                    panel.get_by_role('checkbox',name=f'Показывать столбец «{label}»',exact=True).check()
                expect(live_row.locator('.od-cell')).to_have_count(14)
                expect(live_row.locator('.od-cell-wrapping .od-cell-value span')).to_have_attribute('title','W11\nЗаметка G')
                expect(live_row.locator('.od-cell-handover .od-cell-value')).to_have_text('07.12.2026')
                journal.get_by_role('button',name='Столбцы',exact=True).click()

                journal.get_by_role('combobox',name='Столбец сортировки').select_option('vin:asc')
                journal.get_by_role('combobox',name='Столбец сортировки').select_option('vin:desc')
                expect(journal.locator('[data-alfort-row]').first).not_to_have_attribute('data-order-id',oid)
                journal.get_by_role('combobox',name='Столбец сортировки').select_option('')
                expect(journal.locator('[data-alfort-row]').first).to_have_attribute('data-order-id',oid)
                journal.get_by_role('combobox',name='День заказа').select_option('2026-12-06')
                journal.get_by_role('searchbox',name='Поиск заказов').fill('TEST0000000000001')
                expect(journal.locator('[data-alfort-row]')).to_have_count(1)
                with page.expect_download() as downloaded:
                    journal.get_by_role('button',name='Экспорт',exact=True).click()
                with downloaded.value.path().open(encoding='utf-8-sig',newline='') as contents:
                    exported=list(csv.reader(contents,delimiter=';'))
                assert len(exported)==2 and len(exported[0])==14
                assert exported[1][exported[0].index('Дата визита')]=='06.12'
                assert exported[1][exported[0].index('Готовность в таблице')]=='Не отмечено'

                live_row.get_by_role('link').click()
                card=page.get_by_role('dialog',name='Карточка заказа')
                expect(card.get_by_role('region',name='Комментарий менеджера',exact=True)).to_contain_text('Оставить ключи')
                page.keyboard.press('Escape')
                journal.get_by_role('button',name='Сбросить фильтры').click()
                completed.get_by_role('button').click()
                dialog=page.get_by_role('dialog')
                expect(dialog).to_contain_text('Заметка G')
                expect(dialog).to_contain_text('Завершён по таблице')
                page.keyboard.press('Escape')
                page.set_viewport_size({'width':1440,'height':1000})
                head=journal.get_by_role('group',name='Сортировка по столбцам')
                expect(head.get_by_role('button',name='Дата выдачи авто',exact=True)).to_be_visible()
                expect(journal.get_by_role('combobox',name='Столбец сортировки')).to_have_value('')
            elif step=='performers':
                journal=page.get_by_role('region',name='Список заказов',exact=True)
                closed=journal.locator('[data-alfort-row="3"]')
                names=closed.locator('.od-cell-people .od-cell-value')
                expect(names).to_contain_text('Фёдор')
                assert set(names.locator('.visit-person > :last-child').all_text_contents()) == {'Фёдор','Миша','Андрей'}
                expect(closed.get_by_role('link')).to_be_visible()
                custom=journal.locator(f'[data-order-id="{oid}"]')
                expect(custom.locator('.od-cell-people .od-cell-value')).to_have_text('Андрей')
                expect(custom.locator('.od-cell-date .od-cell-value')).to_have_text('08.12.2026')
                expect(custom.locator('.od-cell-completion .od-cell-value')).to_have_text('—')
                expect(custom).not_to_contain_text('44444')
                expect(custom).not_to_contain_text('334455')
            elif step=='mechanic':
                page.get_by_text('Завершён по таблице',exact=True).first.click()
                expect(page.locator('.mb-history-panel')).to_be_visible()
                expect(page.locator('.mb-history-panel [data-alfort-column="I"]')).to_have_count(0)
                expect(page.locator('.mb-history-panel')).not_to_contain_text('Готовность')
                assert '887766' not in page.locator('body').inner_text()
                page.goto(base+'/index.html#my-work')
                card = page.locator(f'[data-vehicle-id="{oid}"]')
                card.get_by_role('button').first.click()
                expect(card).to_contain_text('Подготовка')
                expect(card).to_contain_text('Загрев')
                heat = card.get_by_role('checkbox', name='Загрев', exact=True)
                heat.click()
                expect(heat).to_be_checked()
                expect(card.locator(f'[data-task-id] [data-mechanic-id="{team.B}"]')).to_be_visible()
            elif step=='close':
                review=db.rpc(actor,'garage_review_snapshot',p_order_id=oid)
                page.get_by_role('button',name='Сверить и закрыть',exact=True).click()
                if review['requires_acknowledgement']:
                    page.get_by_label('Закрыть заказ с неуказанными').check()
                close=page.get_by_role('button',name='Закрыть заказ',exact=True)
                expect(close).to_be_enabled()
                close.click()
                expect(close).to_have_count(0)
            elif step=='download':
                number = db.rpc(actor,'garage_act_get',p_order_id=oid)['number']
                page.get_by_role('button',name='Документы',exact=True).click()
                expect(page.locator('.act-preview-total strong')).to_have_text('150,00 BYN')
                with page.expect_download() as download:
                    page.get_by_role('button',name='Скачать Word',exact=True).click()
                with ZipFile(download.value.path()) as doc:
                    text = ''.join(ET.fromstring(doc.read('word/document.xml')).itertext())
                    assert number in text and 'TEST0000000000004' in text
                    assert '150,00 BYN' in text and '190,00 BYN' not in text
                    assert 'Подготовка' not in text and 'Загрев' not in text
            elif step=='delete':
                page.once('dialog',lambda dialog:dialog.accept())
                page.get_by_text('Другие действия',exact=True).click()
                page.get_by_role('button',name='Удалить заказ',exact=True).click()
                expect(page.locator('[data-alfort-state="removed"]')).to_have_count(1)
            elif step=='removed':
                removed=page.locator('[data-alfort-state="removed"]')
                expect(removed).to_have_count(1)
                removed.get_by_role('button').click()
                dialog=page.get_by_role('dialog')
                expect(dialog).to_contain_text('Заказа больше нет')
                expect(dialog).to_contain_text('Последний снимок заказа')
                expect(dialog).to_contain_text('Загрев')
                expect(dialog.get_by_role('link',name='Открыть заказ')).to_have_count(0)
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
            assert not errors and not live,(errors,live)
            ctx.close()
            browser.close()
        print('PASS ALFORT mobile', step)
    finally:
        server.shutdown()
        server.server_close()
