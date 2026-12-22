"""Follow the owner’s journal into genuine, disposable PostgreSQL 17 transactions."""
from importlib.util import module_from_spec, spec_from_file_location
import csv
from pathlib import Path
import re
from playwright.sync_api import expect, sync_playwright


def exercise_journal(db, directory, chromium, owner, shots=None):
    spec = spec_from_file_location('jr_smoke', Path(__file__).with_name('browser-smoke.py'))
    smoke = module_from_spec(spec)
    spec.loader.exec_module(smoke)
    db.sql(Path(__file__).with_name('owner-journal-month.sql').read_text())
    server, base = smoke.serve(directory.resolve())
    sessions, applied = [], []
    if shots:
        shots.mkdir(exist_ok=True, parents=True)

    def transport(method, params):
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
        close(page)

    def change_tax(page, value):
        page.locator('.jr-side .jr-link').filter(has_text='Налог начислен').click()
        drawer = page.locator('.jr-drawer')
        drawer.locator('.jr-record').filter(has_text='Налог за декабрь').click()
        button(drawer, 'Изменить начисление').click()
        drawer.locator('input[name=amount]').fill(value)
        button(drawer, 'Проверить изменения').click()
        expect(drawer.locator('.jr-changes')).to_contain_text(value)
        drawer.get_by_label('Причина исправления').fill('Изменение по уточнённому уведомлению')
        return drawer

    try:
        with sync_playwright() as pw:
            browser = pw.chromium.launch(executable_path=chromium, headless=True)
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
                    button(drawer, 'Повторить отправку').click()
                    expect(journal.locator('.jr-totals')).to_contain_text(re.compile(r'\+1\s*130,00'))
                    assert len(applied) == 2 and applied[0] == applied[1]
                    close(page)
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
