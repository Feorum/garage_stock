#!/usr/bin/env python3
"""Exercise the private editable ledger with synthetic records and no live requests."""
import argparse
from copy import deepcopy
import importlib.util
import json
from pathlib import Path
import re

from playwright.sync_api import sync_playwright, expect

from finance_dialog_browser import open_finance_shortcut
from session_preload_browser import watch_loading

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location('garage_smoke', ROOT / 'tests/browser-smoke.py')
smoke = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(smoke)
smoke.SDK = (ROOT / 'tests/fake-ledger.js').read_text(encoding='utf-8') + '\n' + smoke.SDK


def cell(value, kind=None, formula=None, cached=None):
    return {'value': value, 'type': kind or ('number' if isinstance(value, (int, float)) else 'string'),
            'formula': formula, 'cached': cached, 'format': ''}


def fixture(**options):
    headers = [{'column': col, 'label': label, 'type': kind} for col, label, kind in (
        ('A', 'Date', 'date'), ('B', 'Price', 'number'), ('C', 'Description', 'string'),
        ('G', 'Owner earnings', 'number'), ('H', 'Staff allocation', 'number'))]
    rows = []
    for number, price, text in ((2, 100, 'Synthetic hood film'), (3, 50, 'Synthetic rear tint')):
        cells = {'A': cell('2026-11-02', 'date'), 'B': cell(price), 'C': cell(text),
                 'G': cell(price / 2, formula=f'=B{number}*0.5', cached=price / 2)}
        if number == 3:
            cells['H'] = cell('#REF!', 'error', '=#REF!', '#REF!')
        rows.append({'id': f'row-{number}', 'source_row': number, 'section': 'ledger', 'position': number,
                     'cells': cells, 'original_cells': deepcopy(cells), 'version': 1, 'archived': False})
    total = {'B': cell(150, formula='=SUM(B2:B3)', cached=150), 'C': cell('Source formula totals')}
    rows.append({'id': 'row-5', 'source_row': 5, 'section': 'ledger_totals', 'position': 5,
                 'cells': total, 'original_cells': deepcopy(total), 'version': 1, 'archived': False})
    header = {'C': cell('Synthetic source header')}
    rows.append({'id': 'header-1', 'source_row': 1, 'section': 'source_headers', 'position': 1,
                 'cells': header, 'original_cells': deepcopy(header), 'version': 1, 'archived': False})
    sheets = []
    for month, name in ((10, 'October 2026'), (11, 'November 2026')):
        month_rows = deepcopy(rows)
        if month == 10:
            for row in month_rows:
                row['id'] = 'old-' + row['id']
        sheets.append({'id': f'sheet-{month}', 'import_id': 'workbook', 'name': name,
                       'metadata': {'source_period': {'year': 2026, 'month': month}, 'headers': headers,
                                    'sections': [{'id': 'source_headers', 'label': 'Source headers', 'addable': False},
                                                 {'id': 'ledger', 'label': 'Work entries', 'kind': 'entries'},
                                                 {'id': 'ledger_totals', 'label': 'Source totals', 'addable': False}],
                                    'warnings': [{'code': 'source_cached_error', 'cell': 'H3', 'message': '#REF!'},
                                                 'Synthetic source calculation needs review.']},
                       'rows': month_rows})
    return {'ledger': {'imports': [{'id': 'workbook', 'name': 'Synthetic business workbook', 'revision': 1}],
                       'sheets': sheets}, **options}


def settlement_fixture(**options):
    data = fixture(**options)
    for sheet in data['ledger']['sheets']:
        headers = [{'column': column, 'label': label} for column, label in (
            ('A', 'Дата'), ('B', 'Цена'), ('C', 'Название'), ('G', 'Мой заработок'),
            ('I', 'Тестовый сотрудник'), ('V', 'Плательщик'), ('W', '№ счета'),
            ('X', 'нал/нал'), ('Y', 'б/н BYN'))]
        sheet['metadata'] = {
            'source_period': sheet['metadata']['source_period'], 'profile': 'settlement',
            'sections': [{'id': 'settlement', 'label': 'Расчёты', 'addable': True, 'headers': headers}],
        }
        sheet['rows'] = sheet['rows'][:2]
        row, owner_row = sheet['rows']
        for record in sheet['rows']:
            record['section'] = 'settlement'
            record['original_section'] = 'settlement'
        row['cells'].update({'B': cell(250), 'S': cell(7.5, formula='=B2*3%', cached=7.5), 'T': cell(13),
                             'V': cell('Synthetic payer'), 'W': cell(14), 'X': cell(51), 'Y': cell(72)})
        row['metadata'] = {'cell_sources': {'C': {'note': 'Original note\nSecond line'},
                                            'W': {'formatted_value': '0014/11'},
                                            'S': {'formatted_value': '7,50'}}}
        owner_row['cells'] = {'C': cell('Synthetic owner work'), 'V': cell('Different synthetic payer')}
        for record in sheet['rows']:
            record['original_cells'] = deepcopy(record['cells'])
    return data


def open_page(browser, base, data, viewport=None):
    context, page, errors, live = smoke.new_page(browser, data, viewport=viewport)
    page.goto(base + '/index.html#ledger')
    smoke.ready(page, data.get('profile', {}).get('name', 'Test Owner'))
    if data.get('profile', {}).get('role', 'admin') == 'admin':
        expect(page.locator('[data-ledger-row="row-2"]')).to_be_visible()
        expect(page.locator('.ledger-workspace')).to_have_attribute('aria-busy', 'false')
    return context, page, errors, live


def entry(page, row='row-2'):
    return page.locator(f'[data-ledger-row="{row}"]')


def expand(page, row='row-2'):
    record = entry(page, row)
    if record.get_attribute('open') is None:
        record.locator(':scope > summary').click()
    return record


def edit(page, row='row-2'):
    expand(page, row).get_by_role('button', name='Изменить запись', exact=True).click()
    return page.locator('.ledger-form')


def save(page, reason='Synthetic correction'):
    page.get_by_label('Причина изменения', exact=True).fill(reason)
    page.locator('.ledger-form').get_by_role('button', name='Сохранить изменения', exact=True).click()


def stored(page, column='B', row='row-2'):
    return page.evaluate('([column,id]) => __garageLedgerState.sheets.find(s => s.id === "sheet-11").rows.find(r => r.id === id).cells[column]', [column, row])


def finished(context, errors, live):
    assert not errors, errors
    assert not live, live
    context.close()


def check_settlement_entry(browser, base):
    context, page, errors, live = open_page(browser, base, settlement_fixture())
    expect(entry(page)).to_have_attribute('data-settlement-act', 'act')
    expect(entry(page, 'row-3')).to_have_attribute('data-settlement-act', 'owner')
    expect(expand(page, 'row-3')).not_to_contain_text('Цена не указана')
    record = expand(page)
    expect(record.locator('.ledger-record-body > .ledger-values').first).to_contain_text('0014/11')
    form = edit(page)
    expect(form.locator('#ledger-field-W')).to_have_value('0014/11')
    note = form.get_by_label('Примечание к названию (C)', exact=True)
    expect(note).to_have_value('Original note\nSecond line')
    note.fill('Edited note\nDifferent line')
    save(page, 'Edit only the synthetic workbook note')
    expect(page.locator('.ledger-form')).to_have_count(0)
    assert stored(page, 'W')['value'] == 14
    assert stored(page, 'S')['formula'] == '=B2*3%'
    assert stored(page, 'T')['value'] == 13
    record = expand(page)
    expect(record.locator('.ledger-record-body > .ledger-values').first).to_contain_text('Edited note Different line')
    record.get_by_text('Исходные значения и формулы книги', exact=True).click()
    expect(record.locator('.ledger-source-detail')).to_contain_text('Original note Second line')
    expect(record.locator('.ledger-source-detail')).to_contain_text('7,50')

    page.get_by_role('button', name='Добавить запись', exact=True).click()
    form = page.locator('.ledger-form')
    for column, value in {'B': '133,25 + 67.25', 'C': 'Synthetic new owner work', 'F': '30 + 5',
                          'G': '0', 'I': '50 + 10', 'R': '-10', 'V': 'Another synthetic payer',
                          'X': '22', 'Y': '85,25 + 10,15', 'Z': '18.745'}.items():
        form.locator('#ledger-field-' + column).fill(value)
    expect(form.locator('#ledger-field-W')).to_have_value('')
    expect(form.locator('#ledger-field-S')).to_have_text('10,03')
    expect(form.locator('#ledger-field-T')).to_have_text('10,03')
    expect(form.locator('#ledger-field-U')).to_have_text('95,45')
    form.get_by_label('Примечание к названию (C)', exact=True).fill('Manual note\nSecond line')
    form.get_by_label('Причина изменения', exact=True).fill('Synthetic new owner settlement')
    form.get_by_role('button', name='Добавить запись', exact=True).click()
    expect(page.locator('.ledger-form')).to_have_count(0)
    created = page.evaluate('__garageLedgerState.sheets[1].rows.find(r => r.source_row === null)')
    cells = created['cells']
    submissions = page.evaluate('__garageCalls.filter(c => c.name === "garage_ledger_save_row").map(c => c.args.p_cells)')
    assert all(submission.get('format') == 'garage-settlement-v1' for submission in submissions)
    assert submissions[-1]['cells'] == cells and 'format' not in cells and 'cells' not in cells
    assert cells['B']['value'] == 200.5 and cells['B']['expression'] == '133,25 + 67.25'
    assert cells['F']['value'] == 35 and cells['I']['value'] == 60 and cells['R']['value'] == -10
    assert cells['G']['value'] == 0 and cells['X']['value'] == 22 and abs(cells['Y']['value'] - 95.4) < 1e-10
    assert cells['Z']['value'] == 18.745
    assert 'W' not in cells and cells['C']['note'] == 'Manual note\nSecond line'
    assert abs(cells['S']['value'] - 10.025) < 1e-10
    assert abs(cells['T']['value'] - 10.025) < 1e-10
    assert abs(cells['U']['value'] - 95.45) < 1e-10
    expect(entry(page, created['id'])).to_have_attribute('data-settlement-act', 'owner')
    expect(expand(page, created['id']).get_by_text('S · Аренда', exact=True).locator('..').locator('dd').first).to_have_text('10,03')

    form = edit(page, created['id'])
    expect(form.locator('#ledger-field-B')).to_have_value('133,25 + 67.25')
    form.locator('#ledger-field-G').fill('150')
    form.locator('#ledger-field-W').fill('005/11')
    expect(form.locator('#ledger-field-U')).to_have_text('-54,55')
    save(page, 'Change the recorded amount and add a literal act number')
    expect(page.locator('.ledger-form')).to_have_count(0)
    assert abs(stored(page, 'U', created['id'])['value'] - (-54.55)) < 1e-10
    assert stored(page, 'W', created['id'])['value'] == '005/11'
    expect(entry(page, created['id'])).to_have_attribute('data-settlement-act', 'act')
    finished(context, errors, live)


def check_settlement_prefill(browser, base):
    order_id = 'bbbbbbbb-bbbb-4bbb-8bbb-000000000042'
    order = {
        'id': order_id, 'order_number': 'G-000042', 'vehicle': 'Synthetic completed order',
        'vin': '', 'source': 'owner', 'status': 'closed', 'planned_date': '2026-11-05', 'version': 1,
        'tasks': [{'id': 'synthetic-task', 'work_code': 'W01', 'work_name': 'Synthetic completed work',
                   'status': 'completed', 'version': 1, 'options': {}}],
    }
    other_id = 'bbbbbbbb-bbbb-4bbb-8bbb-000000000043'
    other = {**order, 'id': other_id, 'order_number': 'G-000043'}
    data = settlement_fixture(orders=[order, other], settlementOrders={order_id: {
        'garage_act_get': {'number': '0042/11', 'customer_name': 'Synthetic act payer'},
        'garage_order_financials': {'commercial': {'internal_total_kopeks': 20000}},
        'garage_order_film': {'amount_kopeks': 2200},
        'garage_order_payroll': {'applicable': True, 'people': [
            {'mechanic_id': 'worker-1', 'name': 'Тестовый сотрудник', 'kopeks': 4500}]},
    }})
    data['settlementOrders'][other_id] = deepcopy(data['settlementOrders'][order_id])
    data['settlementOrders'][other_id]['garage_order_payroll']['people'].append(
        {'mechanic_id': 'worker-2', 'name': 'Тестовый сотрудник', 'kopeks': 1200})
    context, page, errors, live = open_page(browser, base, data)
    page.get_by_role('button', name='Добавить запись', exact=True).click()
    form = page.locator('.ledger-form')
    form.locator('#ledger-field-B').fill('150')
    form.locator('#ledger-field-C').fill('Unrelated draft title')
    form.locator('#ledger-field-Y').fill('130')
    note = form.get_by_label('Примечание к названию (C)', exact=True)
    note.fill('Existing note\nKeep both lines')
    form.get_by_text('Заполнить из закрытого заказа', exact=True).click()
    form.get_by_role('button', name='Показать заказы', exact=True).click()
    apply = form.get_by_role('button', name='Подставить в запись', exact=True)
    form.get_by_role('combobox').select_option('standard:' + other_id)
    expect(form.get_by_role('alert')).to_contain_text('вручную')
    expect(apply).to_have_count(0)
    expect(form.locator('#ledger-field-I')).to_have_value('')
    expect(form.locator('#ledger-field-Y')).to_have_value('130')
    form.get_by_role('combobox').select_option('standard:' + order_id)
    apply.click()
    expect(form).to_contain_text('В форме уже указано другое название или номер акта')
    expect(form.locator('#ledger-field-W')).to_have_value('')
    form.locator('#ledger-field-C').fill('')
    note.fill('x' * 8000)
    apply.click()
    expect(form).to_contain_text('Примечание не может быть длиннее 8000 символов.')
    expect(form.locator('#ledger-field-W')).to_have_value('')
    note.fill('Existing note\nKeep both lines')
    apply.click()
    expect(form.locator('#ledger-field-A')).to_have_value('2026-11-05')
    expect(form.locator('#ledger-field-B')).to_have_value('150')
    expect(form.locator('#ledger-field-C')).to_have_value('Synthetic completed order')
    expect(form.locator('#ledger-field-F')).to_have_value('22,00')
    expect(form.locator('#ledger-field-I')).to_have_value('45,00')
    expect(form.locator('#ledger-field-V')).to_have_value('Synthetic act payer')
    expect(form.locator('#ledger-field-W')).to_have_value('0042/11')
    expect(form.locator('#ledger-field-Y')).to_have_value('130')
    expect(note).to_have_value(re.compile(r'^Existing note\nKeep both lines\n\n.+'))
    assert 'G-000042' not in note.input_value()
    expect(form).to_contain_text('Проверьте сохранённый ввод: B · Цена.')
    form.get_by_label('Причина изменения', exact=True).fill('Synthetic app order settlement')
    form.get_by_role('button', name='Добавить запись', exact=True).click()
    expect(page.locator('.ledger-form')).to_have_count(0)
    created = page.evaluate('__garageLedgerState.sheets[1].rows.find(r => r.source_row === null)')
    assert created['cells']['C']['origin_order'] == 'standard:' + order_id
    record = expand(page, created['id'])
    expect(record.get_by_role('link', name='Открыть заказ в приложении', exact=True)).to_have_attribute('href', '#orders/' + order_id)
    finished(context, errors, live)


def check_warm_book(browser, base):
    context, page, errors, live = smoke.new_page(browser, fixture())
    try:
        page.clock.set_fixed_time('2026-12-29T11:00:00Z')
        page.goto(base + '/index.html#ledger')
        expect(entry(page)).to_be_visible()
        page.evaluate("location.hash='#home'")
        expect(page.locator('.ledger-workspace')).to_have_count(0)
        watch_loading(page)
        page.evaluate("""() => {
          __garageTest.rpcDelays = {garage_ledger_imports: 500};
          __garageLedgerState.imports[0].revision = 2;
        }""")
        page.clock.set_fixed_time('2026-12-29T11:02:00Z')
        page.evaluate("dispatchEvent(new Event('focus'))")
        page.wait_for_function("__garageCalls.filter(c=>c.name==='garage_ledger_imports').length===2")
        page.evaluate("location.hash='#ledger'")
        expect(entry(page)).to_be_visible()
        assert not page.evaluate('__loadingScreens')
        expect(page.locator('.ledger-source')).to_contain_text('версия 2')
        page.evaluate("""() => {
          __garageTest.rpcErrors = {garage_ledger_imports: {code:'42501',message:'Denied'}};
        }""")
        page.clock.set_fixed_time('2026-12-29T11:04:00Z')
        page.evaluate("dispatchEvent(new Event('focus'))")
        expect(page.locator('.ledger-workspace [role=alert]')).to_contain_text('Журнал недоступен')
        expect(page.locator('.ledger-source, [data-ledger-row], .ledger-form')).to_have_count(0)
        assert not errors and not live, (errors, live)
    finally:
        context.close()


def check_custom_prefill(browser, base):
    def work(index, mechanic, amount):
        return {'id': f'eeeeeeee-eeee-4eee-8eee-{index:012d}', 'kind': 'work', 'wrapping': False,
                'name': f'Учебная работа {index}', 'payments': [{
                    'mechanic_id': f'dddddddd-dddd-4ddd-8ddd-{mechanic:012d}',
                    'name': 'Тестовый сотрудник', 'kopeks': amount}]}

    def order(index, second):
        return {'id': f'bbbbbbbb-bbbb-4bbb-8bbb-{index:012d}', 'vehicle': f'Учебный автомобиль {index}',
                'status': 'closed', 'version': 1, 'visit_date': '2026-11-05', 'customer_kopeks': 10000,
                'services': 'Учебный заказ', 'payments': [], 'allocations': [],
                'works': [work(1, 1, 1234), second]}

    orders = [order(1, work(2, 2, 766)), order(2, work(2, 1, None)), order(3, work(2, 1, 766))]
    data = settlement_fixture(orders=[], customOrders=orders)
    context, page, errors, live = smoke.new_page(browser, data, {'width': 390, 'height': 844})
    try:
        page.goto(base + '/index.html#today')
        smoke.ready(page, 'Test Owner')
        opener = open_finance_shortcut(page)
        page.locator('.workspace-menu a[href="#ledger"]').click()
        page.get_by_role('button', name='Добавить запись', exact=True).click()
        form = page.locator('.ledger-form')
        form.locator('#ledger-field-Y').fill('87,13')
        form.get_by_text('Заполнить из закрытого заказа', exact=True).click()
        form.get_by_role('button', name='Показать заказы', exact=True).click()
        select = form.get_by_role('combobox')
        apply = form.get_by_role('button', name='Подставить в запись', exact=True)
        for invalid in orders[:2]:
            select.select_option('custom:' + invalid['id'])
            expect(form.get_by_role('alert')).to_contain_text('вручную')
            expect(apply).to_have_count(0)
            expect(form.locator('#ledger-field-I')).to_have_value('')
            expect(form.locator('#ledger-field-Y')).to_have_value('87,13')
        select.select_option('custom:' + orders[2]['id'])
        apply.click()
        expect(form.locator('#ledger-field-I')).to_have_value('20,00')
        expect(form.locator('#ledger-field-U')).to_contain_text('70,00')
        expect(form.locator('#ledger-field-Y')).to_have_value('87,13')
        form.get_by_label('Причина изменения', exact=True).fill('Проверка начислений за две работы')
        form.get_by_role('button', name='Добавить запись', exact=True).click()
        expect(form).to_have_count(0)
        cells = page.evaluate('__garageLedgerState.sheets[1].rows.find(r => r.source_row === null).cells')
        assert [cells[c]['value'] for c in 'BISTUY'] == [100, 20, 5, 5, 70, 87.13]
        assert cells['C']['origin_order'] == 'custom:' + orders[2]['id']
        assert not page.evaluate("""__garageCalls.some(c => ['garage_add_cash_movement',
            'garage_save_alfort_receipt', 'garage_act_save', 'garage_save_custom_order'].includes(c.name))""")
        page.keyboard.press('Escape')
        expect(page).to_have_url(base + '/index.html#today')
        expect(opener).to_be_focused()
        assert not errors and not live, (errors, live)
    finally:
        context.close()


def run(args):
    args.output.mkdir(parents=True, exist_ok=True)
    server, base = smoke.serve(args.directory)
    passed = []
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=args.chromium, headless=True)
        try:
            context, page, errors, live = smoke.new_page(browser, fixture())
            page.goto(base + '/index.html#home')
            smoke.ready(page, 'Test Owner')
            page.wait_for_function('__garageCalls.some(c => c.name === "garage_ledger_context")')
            page.evaluate('location.hash = "#ledger"')
            expect(entry(page)).to_be_visible()
            previous = page.evaluate('__garageCalls.filter(c => c.name?.startsWith("garage_ledger_")).length')
            assert previous == 3
            page.evaluate('location.hash = "#home"')
            expect(page.locator('.ledger-workspace')).to_have_count(0)
            page.evaluate('location.hash = "#ledger"')
            expect(entry(page)).to_be_visible()
            assert page.evaluate('__garageCalls.filter(c => c.name?.startsWith("garage_ledger_")).length') == previous
            period = page.get_by_role('combobox', name='Лист / период', exact=True)
            period.select_option('sheet-10')
            expect(entry(page, 'old-row-2')).to_be_visible()
            period.select_option('sheet-11')
            expect(entry(page)).to_be_visible()
            edit(page).locator('#ledger-field-B').fill('112')
            save(page)
            expect(page.locator('.ledger-form')).to_have_count(0)
            period.select_option('sheet-10')
            expect(page.locator('.ledger-source')).to_contain_text('версия 2')
            passed.append('Workspace preloads and reuses ledger data, invalidates sibling sheets after edits')
            finished(context, errors, live)

            check_warm_book(browser, base)
            passed.append('An open warm workbook follows newer revisions and removes rows on revoked access')

            context, page, errors, live = open_page(browser, base, fixture())
            expect(page.get_by_role('combobox', name='Лист / период', exact=True)).to_have_value('sheet-11')
            expect(page.get_by_role('combobox', name='Раздел', exact=True)).to_have_value('ledger')
            expect(page.get_by_role('combobox', name='Раздел', exact=True).locator('option:checked')).to_have_text('Основные записи')
            expect(entry(page).locator('.ledger-row-date')).to_have_text('02.11.2026')
            expect(entry(page).locator('.ledger-row-description')).to_have_text('Synthetic hood film')
            page.get_by_text('Замечания к исходным данным: 2', exact=True).click()
            expect(page.get_by_text('В исходной ячейке сохранена ошибка. · H3 · #REF!', exact=True)).to_be_visible()
            expect(page.get_by_text('Synthetic source calculation needs review.', exact=True)).to_have_count(0)
            assert '\nnull\n' not in page.locator('.ledger-workspace').inner_text()
            expect(entry(page, 'row-3')).to_contain_text('Недоступно: 1')
            record = expand(page)
            record.get_by_text('Исходные значения и формулы книги', exact=True).click()
            expect(record.locator('.ledger-source-detail')).to_contain_text('100')
            expect(record.locator('.ledger-source-detail')).to_contain_text('B · Price')
            expect(record).to_contain_text('=B2*0.5')
            passed.append('Russian labels, dates and warning explanations preserve original source text and formula evidence')
            review_filter = page.get_by_role('button', name='Требуют проверки', exact=False)
            review_filter.click()
            expect(entry(page, 'row-2')).to_have_count(0)
            expect(entry(page, 'row-3')).to_have_count(1)
            review_filter.click()
            expect(entry(page, 'row-2')).to_have_count(1)
            passed.append('Review filter opens only rows with current issues and restores the full section')
            form = edit(page)
            form.locator('#ledger-field-B').fill('120')
            save(page)
            expect(page.locator('.ledger-form')).to_have_count(0)
            assert stored(page)['value'] == 120
            expect(expand(page).locator('.ledger-record-body > .ledger-values').first).to_contain_text('60')
            assert page.evaluate('__garageLedgerState.sheets[1].rows[0].original_cells.B.value') == 100
            # Only an explicit override may replace the displayed formula result, including with zero.
            form = edit(page)
            form.get_by_text('Сохранённые расчёты и ручные значения', exact=True).click()
            computed = form.locator('#ledger-field-G')
            expect(computed).to_be_disabled()
            expect(computed).to_have_value('60')
            form.locator('#ledger-override-G').check()
            computed.fill('0')
            save(page, 'Verified zero allocation')
            expect(form).to_have_count(0)
            manual = stored(page, 'G')
            assert manual['override'] and manual['value'] == 0
            assert manual['formula'] == '=B2*0.5' and manual['cached'] == 50
            form = edit(page)
            form.get_by_text('Сохранённые расчёты и ручные значения', exact=True).click()
            form.locator('#ledger-override-G').uncheck()
            save(page, 'Return to the recorded formula')
            expect(form).to_have_count(0)
            restored = stored(page, 'G')
            assert not restored['override'] and restored['formula'] == '=B2*0.5'
            expect(expand(page).locator('.ledger-record-body > .ledger-values').first).to_contain_text('60')
            passed.append('A deliberate zero override retains formula evidence and restoring it uses the current input')
            form = edit(page, 'row-3')
            form.get_by_text('Сохранённые расчёты и ручные значения', exact=True).click()
            form.locator('#ledger-override-H').check()
            form.locator('#ledger-field-H').fill('7')
            save(page, 'Verified staff allocation')
            expect(page.locator('.ledger-form')).to_have_count(0)
            assert stored(page, 'H', 'row-3')['override'] is True
            assert stored(page, 'H', 'row-3')['formula'] == '=#REF!'
            expect(entry(page, 'row-3')).to_contain_text('Вручную: 1')
            page.get_by_role('combobox', name='Раздел', exact=True).select_option('source_headers')
            expect(expand(page, 'header-1').get_by_role('button', name='Изменить запись', exact=True)).to_have_count(0)
            expect(page.get_by_role('button', name='Добавить запись', exact=True)).to_be_disabled()
            page.get_by_role('combobox', name='Раздел', exact=True).select_option('ledger')
            passed.append('Latest period, primary section, formula calculation, source evidence and audited override')
            # Simulate moving straight to the price as soon as the editor is available.
            # Its initial focus must already be in place before this interaction.
            page.evaluate('''() => {
                const observer = new MutationObserver(() => {
                    const price = document.getElementById('ledger-field-B');
                    if (!price) return;
                    observer.disconnect();
                    window.__ledgerOpeningFocus = document.activeElement.id;
                    price.focus();
                });
                observer.observe(document.querySelector('.ledger-workspace'), {childList: true, subtree: true});
            }''')
            page.get_by_role('button', name='Добавить запись', exact=True).click()
            expect(page.locator('#ledger-field-B')).to_be_focused()
            assert page.evaluate('window.__ledgerOpeningFocus') == 'ledger-field-A'
            page.keyboard.insert_text('30')
            page.locator('#ledger-field-C').fill('Synthetic manual row')
            page.get_by_label('Причина изменения', exact=True).fill('New synthetic entry')
            page.locator('.ledger-form').get_by_role('button', name='Добавить запись', exact=True).click()
            expect(page.locator('.ledger-form')).to_have_count(0)
            created = page.evaluate('__garageLedgerState.sheets[1].rows.find(r => r.source_row === null)')
            assert created['cells']['B']['value'] == 30
            assert not any(c.get('formula') for c in created['cells'].values())
            page.get_by_text('Текущие итоги по столбцам раздела', exact=True).click()
            expect(page.locator('.ledger-source-detail').filter(has=page.get_by_text('Текущие итоги по столбцам раздела', exact=True))).to_contain_text('200')
            page.get_by_role('combobox', name='Раздел', exact=True).select_option('ledger_totals')
            expect(entry(page, 'row-5').locator('.ledger-row-amount')).to_have_text('170')
            expect(page.get_by_role('button', name='Добавить запись', exact=True)).to_be_disabled()
            page.get_by_role('combobox', name='Раздел', exact=True).select_option('ledger')
            expand(page, created['id']).get_by_role('button', name='История / архив', exact=True).click()
            page.get_by_label('Причина архивации или восстановления', exact=True).fill('Archive duplicate')
            page.get_by_role('button', name='В архив', exact=True).click()
            expect(entry(page, created['id'])).to_have_count(0)
            page.get_by_role('combobox', name='Записи', exact=True).select_option('all')
            expand(page, created['id']).get_by_role('button', name='История и восстановление', exact=True).click()
            page.get_by_label('Причина архивации или восстановления', exact=True).fill('Recover manual entry')
            page.locator('.ledger-history li').filter(has_text='New synthetic entry').get_by_role('button', name='Восстановить эту версию', exact=True).click()
            expect(page.locator('.ledger-form')).to_have_count(0)
            expect(entry(page, created['id'])).not_to_contain_text('В архиве')
            page.screenshot(path=str(args.output / 'ledger-desktop.png'), full_page=True)
            passed.append('Manual entries total independently of source SUM ranges; archive and history recovery')
            finished(context, errors, live)

            context, page, errors, live = open_page(browser, base, fixture(ledgerConflictOnce=True))
            edit(page).locator('#ledger-field-B').fill('135')
            save(page)
            expect(page.get_by_role('button', name='Применить мой ввод к последней версии', exact=True)).to_be_visible()
            expect(page.locator('#ledger-field-B')).to_have_value('135')
            page.get_by_role('button', name='Применить мой ввод к последней версии', exact=True).click()
            expect(page.locator('#ledger-field-C')).to_have_value('Changed by another Owner')
            save(page, 'Merged correction')
            expect(page.locator('.ledger-form')).to_have_count(0)
            assert stored(page)['value'] == 135 and stored(page, 'C')['value'] == 'Changed by another Owner'
            passed.append('Concurrent changes require explicit review and preserve both Owners’ fields')
            finished(context, errors, live)

            context, page, errors, live = open_page(browser, base, fixture(loseLedgerResponseOnce=True))
            edit(page).locator('#ledger-field-B').fill('140')
            save(page)
            expect(page.get_by_text('Изменение не подтверждено', exact=True)).to_be_visible()
            expect(page.locator('#ledger-field-B')).to_have_value('140')
            save(page)
            expect(page.locator('.ledger-form')).to_have_count(0)
            calls = page.evaluate('__garageCalls.filter(c => c.name === "garage_ledger_save_row")')
            assert calls and all('format' not in call['args']['p_cells'] for call in calls)
            assert len(calls) == 2 and calls[0]['args']['p_request_id'] == calls[1]['args']['p_request_id']
            assert page.evaluate('__garageLedgerState.sheets[1].rows[0].version') == 2
            passed.append('Lost response retains request ID and retries without duplicating a mutation')
            finished(context, errors, live)

            context, page, errors, live = open_page(browser, base, fixture(ledgerFailRefreshAfterSave=True))
            edit(page).locator('#ledger-field-B').fill('145')
            save(page)
            expect(page.get_by_text('Изменение сохранено. Обновите журнал, чтобы загрузить текущие расчёты.', exact=True)).to_be_visible()
            expect(page.get_by_role('button', name='Добавить запись', exact=True)).to_be_disabled()
            expect(expand(page).locator('.ledger-record-body > .ledger-values').first).to_contain_text('Недоступно')
            page.get_by_role('button', name='Обновить журнал', exact=True).click()
            expect(page.get_by_role('button', name='Добавить запись', exact=True)).to_be_enabled()
            expect(expand(page).locator('.ledger-record-body > .ledger-values').first).to_contain_text('72,5')
            passed.append('Confirmed save with failed refresh flags unavailable calculations and recovers')
            finished(context, errors, live)

            data = fixture(ledgerSheetError='sheet-10')
            data['ledger']['sheets'][1]['rows'][0]['cells']['B']['value'] = None
            context, page, errors, live = open_page(browser, base, data, {'width': 390, 'height': 844})
            expect(expand(page)).to_contain_text('Цена не указана. Пустая цена остаётся неизвестной.')
            page.get_by_role('combobox', name='Лист / период', exact=True).select_option('sheet-10')
            expect(page.get_by_text('Журнал недоступен', exact=True)).to_be_visible()
            expect(page.get_by_role('combobox', name='Лист / период', exact=True)).to_have_value('sheet-11')
            expect(page.get_by_role('button', name='Добавить запись', exact=True)).to_be_enabled()
            edit(page)
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth'), 'Mobile viewport overflow'
            page.screenshot(path=str(args.output / 'ledger-mobile.png'), full_page=True)
            passed.append('Blank price review, failed worksheet rollback and compact mobile editing')
            finished(context, errors, live)

            data = fixture()
            literal = cell('#REF!', 'error')
            data['ledger']['sheets'][1]['rows'][0]['cells']['H'] = deepcopy(literal)
            data['ledger']['sheets'][1]['rows'][0]['original_cells']['H'] = deepcopy(literal)
            context, page, errors, live = open_page(browser, base, data)
            edit(page).locator('#ledger-field-B').fill('160')
            save(page)
            expect(page.locator('.ledger-form')).to_have_count(0)
            assert stored(page, 'H') == literal
            edit(page).locator('#ledger-field-H').fill('9')
            save(page, 'Replace source error with verified amount')
            expect(page.locator('.ledger-form')).to_have_count(0)
            assert stored(page, 'H')['value'] == 9 and not stored(page, 'H').get('override')
            passed.append('Literal source errors survive unrelated edits and accept verified input replacements')
            finished(context, errors, live)

            check_settlement_entry(browser, base)
            passed.append('Settlement entry retains source display and notes, accepts sparse independent amounts, and regenerates manual calculations')
            check_settlement_prefill(browser, base)
            passed.append('Issued-act prefill preserves draft amounts and note, blocks conflicts, and saves an app-order link')
            check_custom_prefill(browser, base)
            passed.append('Custom settlement includes both work accruals and protects ambiguous recipients and manual input')

            for role in ('mechanic',):
                context, page, errors, live = open_page(browser, base, fixture(profile={'name': 'Test Mechanic', 'role': role}))
                expect(page.get_by_role('link', name='Учёт бизнеса', exact=True)).to_have_count(0)
                assert not page.evaluate('__garageCalls.some(c => c.name?.startsWith("garage_ledger_"))')
                assert 'Synthetic business workbook' not in page.locator('body').inner_text()
                finished(context, errors, live)
            context, page, errors, live = open_page(browser, base, fixture())
            smoke.sign_out(page)
            expect(page.locator('.ledger-workspace')).to_have_count(0)
            assert 'Synthetic business workbook' not in page.locator('body').inner_text()
            passed.append('Owner-only navigation/RPC guard and private ledger cleared on sign-out')
            finished(context, errors, live)
        finally:
            browser.close()
            server.shutdown()
            server.server_close()
    result = {'passed': passed, 'count': len(passed), 'live_database_requests': 0}
    (args.output / 'result.json').write_text(json.dumps(result, indent=2) + '\n', encoding='utf-8')
    print(json.dumps(result, indent=2))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--directory', type=Path, default=ROOT / 'dist')
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--chromium', default='/usr/bin/chromium')
    run(parser.parse_args())
