"""Follow the owner’s journal into genuine, disposable PostgreSQL 17 transactions."""
from importlib.util import module_from_spec, spec_from_file_location
import csv
from pathlib import Path
import re
from playwright.sync_api import expect, sync_playwright


def exercise_journal(db, directory, chromium, owner, shots=None, *, webkit=False):
    spec = spec_from_file_location('jr_smoke', Path(__file__).with_name('browser-smoke.py'))
    smoke = module_from_spec(spec)
    spec.loader.exec_module(smoke)
    db.sql(Path(__file__).with_name('owner-journal-month.sql').read_text())
    server, base = smoke.serve(directory.resolve())
    sessions, applied = [], []
    allow_month = True
    rejected_retries = []
    allow_apply = True
    if shots:
        shots.mkdir(exist_ok=True, parents=True)

    def transport(method, params):
        if method == 'garage_report_month' and not allow_month:
            return {'data': None, 'error': {'code': '42501', 'message': 'Denied'}}
        if method == 'garage_journal_apply' and not allow_apply:
            rejected_retries.append(params)
            return {'data': None, 'error': {'code': '42501', 'message': 'Denied'}}
        response = db.transport(owner, method, params)
        if response['error'] and shots:
            print(method, response['error']['code'], response['error']['message'][:128])
        if method == 'garage_journal_apply':
            applied.append(params)
            if len(applied) == 1 and not response['error']:
                # Simulate a lost acknowledgement after a real commit.
                return {'data': None, 'error': {'code': 'NETWORK', 'message': 'Response lost'}}
        return response

    def open_journal(width, initial=True):
        context, page, errors, live = smoke.new_page(browser, {
            'userId': owner, 'profile': {'id': owner, 'role': 'admin', 'name': 'Виталий', 'active': True},
        }, {'width': width, 'height': 1040 if width >= 1300 else 900})
        sessions.append((context, errors, live))
        page.set_default_timeout(10000)
        page.expose_function('__garageRpcFixture', transport)
        page.clock.set_fixed_time('2024-12-22T12:00:00Z')
        page.goto(base + '/index.html#reports')
        expect(page.locator('.jr-totals')).to_contain_text(re.compile(r'2\s*450,00'))
        if initial:
            expect(page.locator('.jr-totals')).to_contain_text(re.compile(r'1\s*290,00'))
            expect(page.locator('.jr-totals')).to_contain_text(re.compile(r'\+1\s*160,00'))
        return page

    def screenshot(page, name):
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth'), (name, page.viewport_size)
        if shots:
            page.evaluate('document.fonts.ready')
            page.mouse.move(0, 0)
            page.screenshot(path=shots / f'5-{name}-{page.viewport_size["width"]}.png', animations='disabled')

    def button(target, label):
        return target.get_by_role('button', name=label, exact=True)

    def close(page):
        button(page, 'Закрыть сведения').click()
        expect(page.locator('.jr-drawer')).to_have_count(0)

    def check_results(page):
        button(page, 'Результат по заказам').click()
        drawer = page.locator('.jr-drawer')
        expect(drawer).to_contain_text(re.compile(r'1\s*748,00'))
        expect(drawer).to_contain_text('520,00')
        expect(drawer).to_contain_text('647,00')
        expect(drawer).to_contain_text('475,00')
        screenshot(page, 'results')
        close(page)

    def change_tax(page, value):
        page.locator('.jr-side .jr-link').filter(has_text='Налог начислен').click()
        drawer = page.locator('.jr-drawer')
        drawer.locator('.jr-record').filter(has_text='Налог за декабрь').click()
        button(drawer, 'Изменить начисление').click()
        drawer.locator('input[name=amount]').fill(value)
        button(drawer, 'Проверить изменения').click()
        expect(drawer.locator('.jr-changes')).to_contain_text(value)
        reason = drawer.get_by_label('Причина исправления')
        reason.fill('Изменение по уточнённому уведомлению')
        expect(reason).to_have_value('Изменение по уточнённому уведомлению')
        expect(reason).to_be_focused()
        expect(button(drawer, 'Подтвердить')).to_be_enabled()
        return drawer

    def exercise_costs(page):
        drawer = page.locator('.jr-drawer')
        panel = drawer.locator('.jr-content:visible')
        button(page, 'Результат по заказам').click()
        expect(panel).to_contain_text(re.compile(r'1\s*736,00'))
        screenshot(page, 'adjusted-results')
        panel.locator('.jr-record').filter(has_text='X70').click()
        button(panel, 'Изменить результат').click()
        panel.locator('[name=rent_kopeks]').fill('150')
        button(panel, 'Проверить изменения').click()
        expect(panel.get_by_role('alert')).to_contain_text('как учитывать расход')
        panel.locator('[name=rent_id]').select_option('9efa0000-0000-4000-8000-000000000052')
        panel.locator('[name=rent_id]').evaluate("e => e.scrollIntoView({block:'center'})")
        screenshot(page, 'allocation')
        button(panel, 'Проверить изменения').click()
        expect(panel.locator('.jr-changes')).to_contain_text(re.compile(r'1\s*736,00\s*BYN → 1\s*736,00'))
        panel.get_by_label('Причина исправления').fill('Отнесли долю общей аренды на визит')
        button(panel, 'Подтвердить').click()
        expect(panel).to_contain_text('Результат по заказу · Сохранено')
        button(drawer, 'Назад').click()
        expect(panel).to_contain_text('Уже учтено в заказах')
        expect(panel).to_contain_text(re.compile(r'1\s*736,00'))
        close(page)
        # A change in film consumption should be visible before it is copied.
        journal = page.locator('.owner-journal')
        journal.locator('button.jr-tx').filter(has_text='Илья').filter(has_text='X70').click()
        panel.locator('.jr-link').filter(has_text='X70').click()
        panel.locator('.jr-link').filter(has_text='Плёнка в заказе').click()
        panel.locator('[name=film-order-amount]').fill('213,00')
        button(panel, 'Проверить изменения').click()
        expect(panel.locator('.jr-changes')).to_contain_text('213,00')
        button(panel, 'Подтвердить').click()
        expect(panel).to_contain_text('Сверить с источником · плёнка')
        expect(panel).to_contain_text('210,00')
        close(page)
        expect(journal.locator('.jr-side')).to_contain_text('520,00')
        expect(journal.locator('.jr-totals')).to_contain_text(re.compile(r'\+1\s*130,00'))

    def exercise_bank(page):
        drawer = page.locator('.jr-drawer')
        panel = drawer.locator('.jr-content:visible')
        journal = page.locator('.owner-journal')
        journal.locator('button.jr-tx').filter(has_text='ALFORT').click()
        button(panel, 'Отменить весь платёж').click()
        button(panel, 'Проверить изменения').click()
        expect(panel.locator('.jr-changes')).to_contain_text('810042/12')
        panel.get_by_label('Причина исправления').fill('В выписке указана другая дата')
        button(panel, 'Подтвердить').click()
        expect(panel).to_contain_text('Отменено')
        close(page)
        expect(journal.locator('.jr-totals').locator('button').first).to_contain_text('450,00')
        button(journal, 'Новая операция').click()
        screenshot(page, 'create')
        button(panel, 'Банк · ALFORT').click()
        panel.locator('[name=received_on]').fill('2024-12-20')
        for number in ['810041/12', '810042/12']:
            panel.locator('.jr-check').filter(has_text=number).get_by_role('checkbox').check()
        amount = panel.locator('[name=amount]')
        amount.fill('1999,99')
        confirm_source = panel.get_by_label('Подтверждаю поступление ALFORT по выписке')
        confirm_source.check()
        expect(button(panel, 'Проверить изменения')).to_be_disabled()
        amount.fill('2000,00')
        expect(confirm_source).not_to_be_checked()
        confirm_source.check()
        button(panel, 'Проверить изменения').click()
        expect(panel.locator('.jr-changes')).to_contain_text('810042/12')
        button(panel, 'Подтвердить').click()
        expect(drawer).to_have_count(0)
        expect(journal.locator('.jr-totals')).to_contain_text(re.compile(r'\+1\s*130,00'))
        expect(journal.locator('button.jr-tx').filter(has_text='ALFORT')).to_have_count(1)

    def exercise_price_change(page):
        order_id = '9efa0000-0000-4000-8000-000000000005'
        visit = db.rpc(owner, 'garage_report_detail', p_month='2024-12-01', p_scope='visit',
                       p_id=order_id, p_custom=True)
        basis = visit['result']
        draft = dict(order_id=order_id, custom=True, expected_version=basis['saved']['version'],
                     result={key: basis['saved'][key] for key in ('work_date', 'revenue_kopeks', 'consumables_kopeks',
                             'labor_kopeks', 'rent_kopeks', 'other_kopeks', 'tint_assigned')}, source_token=basis['source_token'])
        token = db.rpc(owner, 'garage_journal_preview', p_action='result_save', p_payload=draft)['token']
        db.rpc(owner, 'garage_journal_apply', p_action='result_save', p_payload=draft, p_token=token,
               p_request_id='9efa0000-0000-4000-8000-000000000081', p_reason='Подтвердили исходную цену')
        button(page, 'Результат по заказам').click()
        drawer = page.locator('.jr-drawer')
        panel = drawer.locator('.jr-content:visible')
        panel.locator('.jr-record').filter(has_text='Atlas Pro').click()
        button(panel, 'Изменить результат').click()
        panel.locator('[name=consumables_kopeks]').fill('63,00')
        button(panel, 'Проверить изменения').click()
        panel.get_by_label('Причина исправления').fill('Сверка с договором')
        # A second writer updates the source between preview and apply.
        db.sql("update garage_custom.orders set customer_kopeks=65000,version=version+1 where id=:'id'", {'id': order_id})
        button(panel, 'Подтвердить').click()
        expect(panel.locator('.jr-changes')).to_contain_text('Сейчас в источнике')
        expect(panel.locator('.jr-changes')).to_contain_text('450,00')
        expect(panel.locator('.jr-changes')).to_contain_text('650,00')
        screenshot(page, 'source-conflict')
        button(panel, 'Подставить суммы источника').click()
        expect(panel.locator('.jr-changes .jr-change').first).to_contain_text('450,00')
        expect(panel.locator('.jr-changes .jr-change').last).to_contain_text('650,00')
        button(panel, 'Подтвердить').click()
        expect(panel).to_contain_text('Результат по заказу · Сохранено')
        close(page)
        audit = db.rpc(owner, 'garage_report_detail', p_scope='history', p_id=order_id, p_month='2024-12-01')['changes'][0]
        assert audit['before_data']['reference']['revenue_kopeks'] == 45000
        assert audit['after_data']['reference']['revenue_kopeks'] == 65000
        assert audit['after_data']['revenue_kopeks'] == 65000
        assert audit['after_data']['consumables_kopeks'] == 6300

    def exercise_pagination(page):
        db.sql("""
            begin;
            set local role authenticated;
            set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000001';
            select public.garage_add_cash_movement(gen_random_uuid(),'materials','2024-11-18',100,
                'cash',null,false,null,null,'Учебный рулон '||n,false) from generate_series(1,51) n;
            commit;
        """)
        journal = page.locator('.owner-journal')
        button(journal, 'Предыдущий месяц').click()
        rows = journal.locator('button.jr-tx')
        expect(rows).to_have_count(50)
        expect(journal.locator('.jr-count')).to_have_text('51')
        expect(journal.locator('.jr-totals')).to_contain_text('51,00')
        request_count = page.evaluate("__garageCalls.filter(c=>c.name==='garage_report_month').length")
        button(journal, 'Показать ещё').click()
        expect(rows).to_have_count(51)
        pages = page.evaluate("__garageCalls.filter(c=>c.name==='garage_report_month').map(c=>c.args)")
        assert len(pages) == request_count + 1 and pages[-1]['p_cursor'] and pages[-1]['p_snapshot']
        assert rows.evaluate_all('rows=>new Set(rows.map(r=>r.dataset.journalKey)).size') == 51
        rows.last.click()
        expect(page.get_by_role('dialog', name='Операция')).to_contain_text('Учебный рулон')
        close(page)
        expect(rows.last).to_be_focused()
        with page.expect_download() as downloaded:
            button(journal, 'Экспорт выборки').click()
        with downloaded.value.path().open(encoding='utf-8-sig', newline='') as source:
            assert len(list(csv.DictReader(source, delimiter=';'))) == 51
        page.get_by_label('Поиск операций').fill('Учебный рулон 5')
        expect(rows).to_have_count(3)
        expect(journal.locator('.jr-selection')).to_contain_text('3,00')
        expect(journal.locator('.jr-totals')).to_contain_text('51,00')

    def exercise_accruals(page):
        journal = page.locator('.owner-journal')
        drawer = page.locator('.jr-drawer')
        panel = drawer.locator('.jr-content:visible')
        for car, name, field, price in [('X70', 'Илья', 'payroll-amount', '177,65'),
                                        ('Atlas Pro', 'Олег', 'custom-amount', '93,60')]:
            journal.locator('button.jr-tx').filter(has_text=name).filter(has_text=car).click()
            panel.locator('.jr-link').filter(has_text=car).click()
            share = panel.locator('.jr-share').filter(has_text=name)
            button(share, 'Исправить начисление').click()
            panel.locator('[name=' + field + ']').fill(price)
            button(panel, 'Проверить изменения').click()
            expect(panel.locator('.jr-changes')).to_contain_text(price)
            panel.get_by_label('Причина исправления').fill('Сверка начисления')
            button(panel, 'Подтвердить').click()
            expect(share).to_contain_text(price)
            expect(panel).to_contain_text('Сверить с источником')
            close(page)
            expect(journal.locator('.jr-totals')).to_contain_text(re.compile(r'\+1\s*130,00'))

    def exercise_film_terms(page):
        drawer = page.locator('.jr-drawer')
        panel = drawer.locator('.jr-content:visible')
        button(page, 'Результат по заказам').click()
        panel.locator('.jr-record').filter(has_text='X50+').click()
        button(panel, 'Изменить результат').click()
        details = panel.locator('details').filter(has_text='Сверить с данными заказа')
        expect(details).to_be_visible()
        if not details.evaluate('element=>element.open'):
            details.locator('summary').click()
        details.get_by_role('button', name=re.compile('Подставить ставку, если это Geely')).click()
        expect(panel.locator('[name=consumables_kopeks]')).to_have_value('0,00')
        button(panel, 'Проверить изменения').click()
        panel.get_by_label('Причина исправления').fill('Новая ставка плёнки')
        db.sql("""
            begin;
            set local role authenticated;
            set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000001';
            select public.garage_save_order_result_terms(
              (t->>'version')::integer,(t-'version')||'{"geely_film_kopeks":5111}',gen_random_uuid())
            from public.garage_order_result_terms() t;
            commit;
        """)
        button(panel, 'Подтвердить').click()
        expect(panel.locator('.jr-changes')).to_contain_text('Ставки изменились')
        expect(panel.locator('.jr-changes')).to_contain_text('51,11')
        button(panel, 'Подставить новую ставку плёнки').click()
        expect(panel.locator('.jr-change').last).to_contain_text('51,11')
        button(panel, 'Подтвердить').click()
        expect(panel).to_contain_text('Результат по заказу · Сохранено')
        expect(panel).to_contain_text('51,11')
        close(page)

    try:
        with sync_playwright() as pw:
            browser = pw.webkit.launch() if webkit else pw.chromium.launch(executable_path=chromium, headless=True)
            try:
                for width in (320, 1024, 1440):
                    page = open_journal(width)
                    journal = page.locator('.owner-journal')
                    drawer = page.locator('.jr-drawer')
                    expect(journal.locator('.jr-side')).to_contain_text('360,00')
                    expect(journal.locator('button.jr-tx')).to_have_count(11)
                    screenshot(page, 'report')
                    journal.locator('.jr-person').filter(has_text='Илья').click()
                    expect(drawer.locator('.jr-worker-visit')).to_have_count(2)
                    x70 = drawer.locator('.jr-worker-visit').filter(has_text='X70')
                    expect(x70).to_contain_text('60,00')
                    screenshot(page, 'worker')
                    x70.click()
                    expect(drawer).to_contain_text('Акт № 810041/12')
                    expect(drawer).to_contain_text('Доля акта')
                    expect(button(drawer, 'Изменить отметку')).to_have_count(0)
                    screenshot(page, 'visit')
                    button(drawer, 'Назад').click()
                    expect(x70).to_contain_text('60,00')
                    close(page)
                    journal.locator('.jr-link').filter(has_text='Налог начислен').click()
                    drawer.locator('.jr-record').filter(has_text='Налог за декабрь').click()
                    expect(drawer).to_contain_text('45,00')
                    screenshot(page, 'tax')
                    close(page)
                    check_results(page)
                    if width != 1440:
                        continue
                    button(journal, 'Все акты').click()
                    lookup = drawer.get_by_label('Найти акт')
                    lookup.fill('TEST0000000010064')
                    expect(drawer.locator('.jr-record')).to_have_count(1)
                    expect(drawer.locator('.jr-record')).to_contain_text('VIN …0064')
                    expect(drawer.locator('.jr-record')).not_to_contain_text('TEST000')
                    drawer.locator('.jr-record').click()
                    expect(drawer.locator('.jr-content:visible')).to_contain_text('Акт № 810041/12')
                    button(drawer,'Назад').click()
                    expect(lookup).to_have_value('TEST0000000010064')
                    close(page)
                    journal.locator('button.jr-tx').filter(has_text='ALFORT').click()
                    expect(drawer).to_contain_text('810042/12')
                    expect(drawer).to_contain_text('810041/12')
                    screenshot(page, 'bank')
                    close(page)
                    page.get_by_label('Поиск операций').fill('Илья')
                    expect(journal.locator('button.jr-tx')).to_have_count(2)
                    expect(journal.locator('.jr-selection')).to_contain_text('240,00')
                    journal.locator('button.jr-tx').filter(has_text='X70').click()
                    button(drawer, 'Исправить').click()
                    drawer.locator('input[name=amount]').fill('150,00')
                    review = button(drawer, 'Проверить изменения')
                    expect(review).to_be_enabled()
                    screenshot(page, 'edit')
                    review.click()
                    expect(drawer.locator('.jr-changes')).to_contain_text('30,00')
                    expect(drawer.locator('.jr-changes')).to_contain_text(re.compile(r'1\s*130,00'))
                    confirm = button(drawer, 'Подтвердить')
                    expect(confirm).to_be_disabled()
                    drawer.get_by_label('Причина исправления').fill('Уточнили по ведомости')
                    screenshot(page, 'confirm')
                    confirm.click()
                    expect(button(drawer, 'Повторить отправку')).to_be_visible()
                    close(page)
                    page.goto(base + '/index.html#cash-flow')
                    expect(page).to_have_url(base + '/index.html#reports')
                    expect(button(journal, 'Новая операция')).to_be_disabled()
                    expect(page.get_by_label('Месяц движения')).to_have_count(0)
                    allow_month = False
                    button(journal, 'Обновить журнал').click()
                    expect(journal.get_by_role('alert')).to_contain_text('Доступ к записи закрыт')
                    expect(journal.locator('.jr-totals, .jr-log')).to_have_count(0)
                    expect(button(journal, 'Повторить отправку')).to_have_count(0)
                    assert len(applied) == 1
                    allow_month = True
                    page.evaluate("window.dispatchEvent(new Event('online'))")
                    expect(button(journal, 'Повторить отправку')).to_be_visible()
                    assert len(applied) == 1
                    allow_apply = False
                    button(journal, 'Повторить отправку').click()
                    expect(journal.get_by_role('alert')).to_contain_text('Доступ к записи закрыт')
                    assert rejected_retries == [applied[0]]
                    expect(button(journal, 'Повторить отправку')).to_have_count(0)
                    allow_apply = True
                    page.evaluate("window.dispatchEvent(new Event('online'))")
                    expect(button(journal, 'Повторить отправку')).to_be_visible()
                    assert len(applied) == 1
                    page.get_by_label('Поиск операций').fill('Илья')
                    expect(journal.locator('button.jr-tx')).to_have_count(2)
                    button(journal, 'Повторить отправку').click()
                    expect(journal.locator('.jr-totals')).to_contain_text(re.compile(r'\+1\s*130,00'))
                    expect(journal).to_contain_text('Исправление операции · Сохранено')
                    assert len(applied) == 2 and applied[0] == applied[1]
                    expect(page.get_by_label('Поиск операций')).to_have_value('Илья')
                    expect(journal.locator('.jr-selection')).to_contain_text('270,00')
                    expect(journal.locator('button.jr-tx')).to_have_count(2)
                    journal.locator('button.jr-tx').filter(has_text='X70').click()
                    button(drawer, 'История этой записи').click()
                    expect(drawer.locator('.jr-history')).to_have_count(2)
                    expect(drawer.locator('.jr-history').last).to_contain_text('Новое движение')
                    expect(drawer).to_contain_text('Уточнили по ведомости')
                    expect(drawer).to_contain_text('120,00')
                    expect(drawer).to_contain_text('150,00')
                    screenshot(page, 'history')
                    close(page)
                    check_results(page)
                    page.get_by_label('Показывать отменённые').check()
                    expect(journal.locator('button.jr-tx.voided')).to_have_count(1)
                    expect(journal.locator('.jr-selection')).to_contain_text('270,00')
                    expect(journal.locator('.jr-totals')).to_contain_text(re.compile(r'\+1\s*130,00'))
                    with page.expect_download() as downloaded:
                        button(journal, 'Экспорт выборки').click()
                    with downloaded.value.path().open(encoding='utf-8-sig', newline='') as source:
                        exported = list(csv.DictReader(source, delimiter=';'))
                    assert len(exported) == 3
                    assert sorted(r['Списано, BYN'] for r in exported) == ['', '120,00', '150,00']
                    assert all('TEST000' not in str(r) for r in exported)
                # Legacy entry points resolve to the same journal and submission state.
                for alias, title in [('act-payments', 'Акты и поступления'), ('order-results', 'Результаты по заказам')]:
                    page.goto(base + '/index.html#' + alias)
                    expect(page.get_by_role('dialog', name=title)).to_be_visible()
                    expect(page.locator('.owner-journal')).to_have_count(1)
                    close(page)
                page.goto(base + '/index.html#cash-flow')
                expect(page).to_have_url(base + '/index.html#reports')
                expect(page.get_by_label('Месяц движения')).to_have_count(0)
                expect(page.locator('.jr-totals')).to_contain_text(re.compile(r'\+1\s*130,00'))
                expect(page.get_by_label('Поиск операций')).to_have_value('Илья')
                expect(page.get_by_label('Показывать отменённые')).to_be_checked()

                peer = open_journal(1024, False)
                other = change_tax(peer, '147,00')
                own = change_tax(page, '155,00')
                button(own, 'Подтвердить').click()
                expect(own.locator('.jr-content:visible')).to_contain_text('155,00')
                button(other, 'Подтвердить').click()
                expect(other.locator('.jr-changes')).to_contain_text('Текущая запись')
                expect(other.locator('.jr-changes')).to_contain_text('155,00')
                expect(other.locator('.jr-changes')).to_contain_text('147,00')
                screenshot(peer, 'conflict')
                button(other, 'Сверить заново').click()
                expect(other.locator('.jr-changes')).to_contain_text('Было')
                expect(other.locator('.jr-changes')).to_contain_text('155,00')
                expect(other.get_by_label('Причина исправления')).to_have_value('Изменение по уточнённому уведомлению')
                button(other, 'Подтвердить').click()
                expect(other.locator('.jr-content:visible')).to_contain_text('147,00')
                close(peer)
                expect(peer.locator('.jr-side')).to_contain_text('147,00')
                expect(peer.locator('.jr-totals')).to_contain_text(re.compile(r'\+1\s*130,00'))
                exercise_costs(peer)
                exercise_bank(peer)
                exercise_price_change(peer)
                exercise_accruals(peer)
                exercise_film_terms(peer)
                exercise_pagination(peer)
                assert all(not errors and not live for _, errors, live in sessions), [(e, l) for _, e, l in sessions]
                print('Passed owner journal, visit balances, tax, multi-act receipt, separate results, atomic correction and lost receipt.')
            except BaseException:
                if shots and sessions:
                    failed = sessions[-1][0].pages[-1]
                    failed.screenshot(path=shots / 'failure.png')
                    print(failed.locator('body').inner_text()[-1200:], sessions[-1][1])
                raise
            finally:
                for context, _, _ in sessions:
                    context.close()
                browser.close()
    finally:
        server.shutdown()
        server.server_close()
