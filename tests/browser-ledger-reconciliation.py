#!/usr/bin/env python3
"""Check owner reconciliation against synthetic versions through the normal ledger route."""

import argparse
from copy import deepcopy
import importlib.util
from pathlib import Path

from playwright.sync_api import expect, sync_playwright


ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location('ledger_browser', ROOT / 'tests/browser-ledger.py')
browser_ledger = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(browser_ledger)
cell = browser_ledger.cell
smoke = browser_ledger.smoke

VIN = 'ZXY12345678901234'
SECOND_VIN = 'ZXY12345678901235'
DATE = cell('2026-11-02', 'date')


def row(id_, number, section, cells, **fields):
    return {
        'id': id_, 'source_row': number, 'section': section, 'original_section': section,
        'cells': cells, 'original_cells': deepcopy(cells), 'archived': False, 'version': 1, **fields,
    }


def sheet(id_, book_id, profile, rows):
    return {
        'id': id_, 'import_id': book_id, 'name': 'Ноябрь',
        'metadata': {'profile': profile, 'sections': [
            {'id': 'source_headers', 'label': 'Заголовки'},
            {'id': profile, 'label': 'Заказы' if profile == 'orders' else 'Расчёты'},
        ]},
        'rows': rows,
    }


def fixture():
    orders = [
        row('order-matched', 2, 'orders', {
            'A': DATE, 'C': cell('Тестовый менеджер'), 'E': cell(VIN), 'G': cell('Бампер'),
            'H': cell('15%'), 'I': cell(True, 'boolean'), 'J': cell('Готово к выдаче'),
        }),
        row('order-unmatched', 3, 'orders', {'A': DATE, 'E': cell(SECOND_VIN)}),
        row('header', 1, 'source_headers', {'E': cell('VIN')}),
        row('archived', 4, 'orders', {'A': DATE, 'E': cell(VIN)}, archived=True),
    ]
    old = [row('old-settlement', 2, 'settlement', {'A': DATE, 'C': cell(VIN), 'W': cell(7)},
               metadata={'cell_sources': {'W': {'formatted_value': '007/10'}}})]
    new = [
        row('linked-settlement', 2, 'settlement', {
            'A': DATE, 'C': cell('Тестовая оклейка\nVIN ' + VIN),
            'W': cell(7), 'X': cell(400),
        }, metadata={'cell_sources': {'C': {'note': 'Тестовое примечание\nВторая строка'},
                                      'W': {'formatted_value': '007/11'}}}),
        row('owner-work', 3, 'settlement', {
            'A': DATE, 'C': cell(SECOND_VIN), 'V': cell('Тестовый плательщик'),
        }),
        row('unknown-act', 4, 'settlement', {
            'A': DATE, 'C': cell(SECOND_VIN), 'W': cell('#REF!', 'error', '=#REF!', '#REF!'),
        }),
        row('zero-act', 5, 'settlement', {'A': DATE, 'C': cell('Тестовая строка'), 'W': cell(0)},
            metadata={'cell_sources': {'W': {'formatted_value': ''}}}),
    ]
    return {'ledger': {
        'imports': [
            {'id': 'book-orders', 'name': 'Тестовые заказы', 'revision': 1},
            {'id': 'book-settlement-old', 'name': 'Тестовые расчёты', 'revision': 1,
             'imported_at': '2026-11-07T10:00:00Z'},
            {'id': 'book-settlement-new', 'name': 'Тестовые расчёты', 'revision': 1,
             'imported_at': '2026-11-09T10:00:00Z'},
        ],
        'sheets': [
            sheet('sheet-orders', 'book-orders', 'orders', orders),
            sheet('sheet-settlement-old', 'book-settlement-old', 'settlement', old),
            sheet('sheet-settlement-new', 'book-settlement-new', 'settlement', new),
        ],
    }}


def open_ledger(browser, base, data):
    result = smoke.new_page(browser, data, viewport={'width': 390, 'height': 844})
    _, page, _, _ = result
    page.goto(base + '/index.html#ledger')
    smoke.ready(page, data.get('profile', {}).get('name', 'Test Owner'))
    return result


def check_owner(browser, base):
    context, page, errors, live = open_ledger(browser, base, fixture())
    try:
        open_comparison = page.get_by_role('button', name='Сверка заказов и расчёта', exact=True)
        expect(page.get_by_role('combobox', name='Раздел', exact=True)).to_have_value('orders')
        open_comparison.click()
        panel = page.locator('#ledger-reconciliation')
        alternate = panel.get_by_label('Книга и лист расчёта')
        expect(alternate).to_have_value('')
        labels = alternate.locator('option').all_text_contents()
        assert len(labels) == 3 and len(set(labels)) == 3, labels
        assert all('Ноябрь' in label and 'Тестовые расчёты' in label for label in labels[1:])
        assert not page.evaluate('__garageCalls.some(c => c.args?.p_sheet_id === "sheet-settlement-new")')
        alternate.select_option('sheet-settlement-old')
        expect(panel.get_by_text('Сопоставлено · № 007/10', exact=False)).to_be_visible()
        alternate.select_option('sheet-settlement-new')
        expect(panel.get_by_text('Действующие заказы · 2 / Строки расчёта · 4', exact=True)).to_be_visible()
        expect(panel.get_by_text('Сопоставлено · № 007/10', exact=False)).to_have_count(0)
        linked = panel.locator('.ledger-reconciliation-record').filter(has_text='Сопоставлено · № 007/11')
        expect(linked).to_contain_text('Заказ · строка 2 / Расчёт · строка 2')
        linked.locator(':scope > summary').click()
        for label, value in [('G · Оклейка', 'Бампер'), ('H · Тонировка', '15%'), ('I · Готовность', 'Да'),
                             ('J · Заметки исполнения', 'Готово к выдаче'), ('W · № счёта / акта', '007/11')]:
            fact = linked.locator('.ledger-reconciliation-facts > div').filter(has=page.get_by_text(label, exact=True))
            expect(fact.locator('dd')).to_have_text(value)
        facts = linked.locator('.ledger-reconciliation-facts')
        expect(facts.get_by_text('Примечание к ячейке · Тестовое примечание Вторая строка', exact=True)).to_be_visible()
        settlement = linked.locator('.ledger-reconciliation-side').last
        values = settlement.locator('.ledger-source-detail').first
        values.get_by_text('Все значения записи', exact=True).click()
        expect(values.get_by_text('400', exact=True)).to_be_visible()
        panel.get_by_label('Статус сверки').select_option('without-act')
        expect(panel.locator('.ledger-reconciliation-record')).to_have_count(1)
        owner = panel.locator('.ledger-reconciliation-record')
        expect(owner).to_contain_text('Работа владельца без акта')
        owner.locator(':scope > summary').click()
        expect(owner.locator('.ledger-reconciliation-facts').get_by_text('Тестовый плательщик', exact=True)).to_be_visible()
        panel.get_by_label('Статус сверки').select_option('act-unknown')
        expect(panel.locator('.ledger-reconciliation-record')).to_have_count(1)
        expect(panel.locator('.ledger-reconciliation-record')).to_contain_text('Статус акта не определён')
        panel.get_by_label('Статус сверки').select_option('act-only')
        expect(panel.locator('.ledger-reconciliation-record')).to_have_count(1)
        expect(panel.locator('.ledger-reconciliation-record')).to_contain_text('Расчёт с актом без пары · № 0')
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')

        page.get_by_role('button', name='Вернуться к журналу', exact=True).click()
        page.get_by_role('combobox', name='Версия книги', exact=True).select_option('book-settlement-new')
        expect(page.get_by_role('combobox', name='Раздел', exact=True)).to_have_value('settlement')
        open_comparison.click()
        expect(panel.get_by_label('Книга и лист заказов')).to_have_value('sheet-orders')
        expect(panel.get_by_text('Сопоставлено · № 007/11', exact=False)).to_be_visible()
        assert not page.evaluate('''__garageCalls.some(c =>
            ["garage_ledger_save_row", "garage_ledger_restore"].includes(c.name))''')
        smoke.sign_out(page)
        expect(panel).to_have_count(0)
        assert not errors and not live, (errors, live)
    finally:
        context.close()


def check_stale_counterpart(browser, base):
    data = fixture()
    data['ledger']['imports'][2]['revision'] = 3
    context, page, errors, live = open_ledger(browser, base, data)
    try:
        page.get_by_role('button', name='Сверка заказов и расчёта', exact=True).click()
        panel = page.locator('#ledger-reconciliation')
        # A sheet and its calculation context can agree while both are older than the book list.
        revision = "n => { __garageLedgerState.imports.find(b => b.id === 'book-settlement-new').revision = n }"
        page.evaluate(revision, 2)
        panel.get_by_label('Книга и лист расчёта').select_option('sheet-settlement-new')
        expect(panel.get_by_text('Не удалось загрузить лист для сверки.', exact=True)).to_be_visible()
        expect(panel.locator('.ledger-reconciliation-record')).to_have_count(0)
        page.evaluate(revision, 3)
        panel.get_by_role('button', name='Загрузить ещё раз').click()
        expect(panel.get_by_text('Сопоставлено · № 007/11', exact=False)).to_be_visible()
        assert not page.evaluate("__garageCalls.some(c => ['garage_ledger_save_row', 'garage_ledger_restore'].includes(c.name))")
        assert not errors and not live, (errors, live)
    finally:
        context.close()


def check_mechanic(browser, base):
    context, page, errors, live = open_ledger(
        browser, base, {**fixture(), 'profile': {'name': 'Test Mechanic', 'role': 'mechanic'}},
    )
    try:
        expect(page.locator('#ledger-reconciliation')).to_have_count(0)
        expect(page.get_by_role('link', name='Учёт бизнеса', exact=True)).to_have_count(0)
        assert not page.evaluate('__garageCalls.some(c => c.name?.startsWith("garage_ledger_"))')
        assert not errors and not live, (errors, live)
    finally:
        context.close()


def run(args):
    server, base = smoke.serve(args.directory)
    try:
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(executable_path=args.chromium, headless=True)
            try:
                check_owner(browser, base)
                check_stale_counterpart(browser, base)
                check_mechanic(browser, base)
            finally:
                browser.close()
    finally:
        server.shutdown()
        server.server_close()
    print('Owner reconciliation and mechanic isolation verified with synthetic ledger data.')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--directory', type=Path, default=ROOT / 'dist')
    parser.add_argument('--chromium', default='/usr/bin/chromium')
    run(parser.parse_args())
