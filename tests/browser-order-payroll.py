"""Exercise the Owner's order payroll and dated rate controls using local test data."""
import argparse
from copy import deepcopy
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
import re

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
spec = spec_from_file_location('garage_smoke', ROOT / 'tests/browser-smoke.py')
smoke = module_from_spec(spec)
spec.loader.exec_module(smoke)


class Fixture:
    def __init__(self):
        self.staff = [{'id': 'a', 'name': 'Андрей'}, {'id': 'm', 'name': 'Миша'}]
        self.order = {'id': 'visit', 'vehicle': 'BELGEE X50', 'vehicle_group_code': 'VG02', 'order_number': 'G-123',
                      'status': 'published', 'source': 'owner', 'priority': 'normal', 'version': 1,
                      'tasks': [{'id': 'task', 'work_code': 'W01', 'work_name': 'Оклейка капота', 'version': 1,
                                 'status': 'completed', 'options': {}, 'participants': []}]}
        self.rates = [{'mechanic_id': 'm', 'name': 'Миша', 'effective_date': '2026-11-01', 'rate_bp': 1500}]
        self.pay = {'applicable': True, 'version': 0, 'token': '0', 'closed': False, 'history': [],
                    'missing_prices': [], 'missing_rates': [], 'prep_ids': [], 'heat_ids': [],
                    'basis_kopeks': 90000, 'cap_kopeks': 22500, 'total_kopeks': 20100, 'excess_kopeks': 0,
                    'automatic_reserve_kopeks': 4500, 'reserve_kopeks': 4500, 'override_reserve_kopeks': None,
                    'automatic_additional_kopeks': 0, 'additional_kopeks': 0, 'override_additional_kopeks': None,
                    'people': [{'mechanic_id': 'a', 'name': 'Андрей', 'automatic_kopeks': 20100,
                                'kopeks': 20100, 'override_kopeks': None}],
                    'lines': [{'task_id': 'task', 'work_date': '2026-11-30', 'basis_kopeks': 90000,
                               'people': [{'mechanic_id': 'a', 'name': 'Андрей', 'rate_bp': 2500}]}]}
        self.saves = []
        self.rate_saves = []

    def rpc(self, method, params):
        replies = {'garage_list_orders': [self.order], 'garage_manager_intakes': [], 'garage_custom_orders': [], 'garage_staff': self.staff,
                   'garage_owner_gift_offer': None, 'garage_mechanic_rates': self.rates, 'garage_order_payroll': self.pay,
                   'garage_order_financials': {'status': 'priced', 'effective_total_kopeks': 112500, 'tasks': []}}
        if method == 'garage_save_order_payroll':
            assert params['p_expected_token'] == self.pay['token'] and params['p_request_id']
            self.saves.append(deepcopy(params))
            person = self.pay['people'][0]
            person['override_kopeks'] = next((p['kopeks'] for p in params['p_amounts'] if p['mechanic_id'] == 'a'), None)
            person['kopeks'] = person['automatic_kopeks'] if person['override_kopeks'] is None else person['override_kopeks']
            self.pay.update(prep_ids=params['p_prep_ids'], heat_ids=params['p_heat_ids'], total_kopeks=person['kopeks'],
                            excess_kopeks=max(0, person['kopeks'] - 22500))
            automatic_additional = max(0, 22500 - person['kopeks']) if self.pay['closed'] else 0
            for field, default in [('reserve', 4500), ('additional', automatic_additional)]:
                override = params['p_' + field + '_kopeks']
                self.pay.update({field + '_kopeks': default if override is None else override,
                                 'override_' + field + '_kopeks': override, 'automatic_' + field + '_kopeks': default})
            self.pay['version'] += 1
            self.pay['token'] = str(self.pay['version'])
            return {'data': self.pay, 'error': None}
        if method == 'garage_save_mechanic_rate':
            self.rate_saves.append(deepcopy(params))
            self.rates.append({'mechanic_id': 'm', 'name': 'Миша', 'effective_date': params['p_effective_date'],
                               'rate_bp': params['p_rate_bp']})
            return {'data': params['p_rate_bp'], 'error': None}
        return {'data': replies.get(method), 'error': None}


def check_legacy_payout_row(browser, base):
    fixture = Fixture()
    person = {'mechanic_id': 'a', 'name': 'Андрей', 'former': False}
    payout = {'version': 1, 'pool_kopeks': 4600, 'candidates': [person],
              'shares': [{**person, 'basis_points': 10000, 'kopeks': 4600}]}
    pricing = {'status': 'priced', 'effective_total_kopeks': 112500, 'tasks': [
        {'task_id': 'task', 'catalogue_kopeks': 112500, 'private_version': 0, 'payout': payout}]}
    writes = []

    def rpc(method, params):
        if method == 'garage_order_financials':
            return {'data': pricing, 'error': None}
        if method == 'garage_pay_save_amounts':
            writes.append(params)
            payout.update(version=2, pool_kopeks=4715, shares=[{**person, 'basis_points': 10000, 'kopeks': 4715}])
            return {'data': payout, 'error': None}
        return fixture.rpc(method, params)

    context, page, errors, live = smoke.new_page(browser, {}, viewport={'width': 390, 'height': 844})
    try:
        page.expose_function('__garageRpcFixture', rpc)
        page.goto(base + '/index.html#orders/edit-visit')
        job = page.locator('tbody[data-task-id="task"]')
        payout_cell = job.locator('[data-column=payout]')
        button = payout_cell.get_by_role('button', name='Изменить распределение')
        expect(button).to_contain_text('46,00')
        button.click()
        expect(job.locator('tr')).to_have_count(1)
        field = payout_cell.get_by_label('Андрей, BYN')
        expect(field).to_be_focused()
        field.fill('47,15')
        payout_cell.get_by_label('Причина распределения').fill('Уточнённая выплата')
        payout_cell.get_by_role('button', name='Сохранить распределение').click()
        expect(button).to_contain_text('47,15')
        expect(button).to_be_focused()
        assert writes[0]['p_amounts'] == [{'mechanic_id': 'a', 'kopeks': 4715}]
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
        assert not errors and not live, (errors, live)
    finally:
        context.close()


def check_wrapping_steps(browser, base):
    for mixed in (False, True):
        fixture = Fixture()
        wrapping = fixture.order['tasks'][0]
        tint = {**wrapping, 'id': 'tint', 'work_code': 'W19', 'work_name': 'Тонировка задней полусферы'}
        fixture.order['tasks'] = [tint, wrapping] if mixed else [tint]
        fixture.pay['lines'] = [{**fixture.pay['lines'][0], 'task_id': task['id']} for task in fixture.order['tasks']]
        # The tint-only case also exercises an earlier RPC response without wrapping_steps.
        if mixed:
            fixture.pay['wrapping_steps'] = True
        context, page, errors, live = smoke.new_page(browser, {})
        try:
            page.expose_function('__garageRpcFixture', fixture.rpc)
            page.goto(base + '/index.html#orders/visit')
            detail = page.get_by_role('dialog', name='Карточка заказа')
            labels = ('Подготовка', 'Загрев')
            for tab in ('Обзор', 'Цены'):
                detail.get_by_role('button', name=tab, exact=True).click()
                for text in labels:
                    expect(detail.get_by_text(text, exact=True)).to_have_count(0)
            detail.get_by_role('button', name='Расчёт механиков', exact=True).click()
            section = detail.locator('.order-payroll')
            expect(section.get_by_text('Всего исполнителям', exact=True)).to_be_visible()
            edit_steps = section.get_by_role('button', name='Выбрать исполнителей подготовки и загрева')
            if mixed:
                edit_steps.click()
                for text in labels:
                    group = section.get_by_role('group', name=text + ' · 3%')
                    expect(group.get_by_role('checkbox', name='Миша')).to_be_visible()
            else:
                expect(edit_steps).to_have_count(0)
                for text in labels:
                    expect(section.get_by_text(text, exact=True)).to_have_count(0)
            assert not errors and not live, (errors, live)
        finally:
            context.close()


def check_separate_stage_budget(browser, base):
    fixture = Fixture()
    fixture.pay.update(formula_version=2, wrapping_steps=True, basis_kopeks=82400, wrapping_basis_kopeks=82400,
                       stage_budget_kopeks=2472, budget_basis_kopeks=77456, cap_kopeks=19364,
                       prep_ids=['a'], heat_ids=['m'], direct_kopeks=12360, total_kopeks=17300, rounding_kopeks=-4,
                       reserve_basis_kopeks=100000, reserve_kopeks=5000, automatic_reserve_kopeks=5000)
    fixture.pay['people'][0].update(automatic_kopeks=14800, kopeks=14800, direct_kopeks=12360,
                                    stage_kopeks=2472, automatic_stage_kopeks=2472, rounding_kopeks=-32)
    fixture.pay['people'].append({'mechanic_id': 'm', 'name': 'Миша', 'override_kopeks': None,
                                  'automatic_kopeks': 2500, 'kopeks': 2500, 'direct_kopeks': 0,
                                  'stage_kopeks': 2472, 'automatic_stage_kopeks': 2472, 'rounding_kopeks': 28})
    fixture.pay['lines'][0]['basis_kopeks'] = 82400
    fixture.pay['lines'][0]['people'][0].update(rate_bp=1500, payout_kopeks=12360)
    financials = {'status': 'priced', 'effective_total_kopeks': 125000,
                  'tasks': [{'task_id': 'task', 'effective_kopeks': 125000}]}

    def rpc(method, params):
        if method == 'garage_review_snapshot':
            missing = bool(fixture.pay['missing_prices'])
            return {'data': {'order_id': 'visit', 'order_version': 1, 'token': 'reviewed',
                             'financials': financials, 'requires_acknowledgement': missing,
                             'payroll': {**fixture.pay, 'additional_kopeks': None if missing else 7004}}, 'error': None}
        return fixture.rpc(method, params)

    context, page, errors, live = smoke.new_page(browser, {}, viewport={'width': 390, 'height': 844})
    try:
        page.expose_function('__garageRpcFixture', rpc)
        # Do not silently include an omitted rounding adjustment in stage pay.
        rounding = fixture.pay.pop('rounding_kopeks')
        page.goto(base + '/index.html#orders/visit')
        closing = page.get_by_role('region', name='Сверка заказа')
        closing.get_by_role('button', name='Сверить и закрыть', exact=True).click()
        expect(closing.get_by_text('Не удалось сверить заказ.', exact=True)).to_be_visible()
        expect(closing.get_by_role('button', name='Закрыть заказ', exact=True)).to_be_disabled()
        expect(closing.get_by_text('Подготовка и загрев', exact=True)).to_have_count(0)
        fixture.pay['rounding_kopeks'] = rounding
        closing.get_by_role('button', name='Обновить сверку', exact=True).click()
        expect(closing.get_by_text('К начислению механикам').locator('..')).to_contain_text('173,00')
        expect(closing.get_by_text('Андрей', exact=True).locator('..')).to_contain_text('148,00')
        expect(closing.get_by_text('Миша', exact=True).locator('..')).to_contain_text('25,00')
        expect(closing.get_by_text('Начислено за основные работы').locator('..')).to_contain_text('123,60')
        expect(closing.get_by_text('Подготовка и загрев', exact=True).locator('..')).to_contain_text('49,44')
        expect(closing.get_by_text('Округление до рубля', exact=True).locator('..')).to_contain_text('-0,04')
        expect(closing.get_by_text('Доп прем', exact=True).locator('..')).to_contain_text('70,04')

        page.get_by_role('button', name='Расчёт механиков', exact=True).click()
        section = page.locator('.order-payroll')
        expect(section.get_by_text('Бюджет подготовки и загрева · по 3% «Цены» оклейки').locator('..')).to_contain_text('24,72')
        expect(section.get_by_text('«Цена» оклейки', exact=True)).to_have_count(0)
        expect(section.get_by_text('«Цена» за вычетом подготовки и загрева').locator('..')).to_contain_text('774,56')
        expect(section.get_by_text('Лимит основных работ · 25%').locator('..')).to_contain_text('193,64')
        person = section.get_by_role('button', name='Изменить сумму · Андрей')
        expect(person).to_contain_text('148,00')
        expect(person.locator('..')).to_contain_text('Округление до рубля · -0,32')
        misha = section.get_by_role('button', name='Изменить сумму · Миша')
        expect(misha).to_contain_text('25,00')
        expect(misha.locator('..')).to_contain_text('Округление до рубля · +0,28')
        rounding = section.get_by_text('Округление до рубля', exact=True).locator('..')
        expect(rounding).to_contain_text('-0,04')
        additional = section.get_by_role('button', name='Изменить сумму · доп прем')
        expect(additional).to_contain_text('70,04')
        section.get_by_text('Работы и ставки на дату выполнения').click()
        expect(section.get_by_text(re.compile(r'Андрей · 15% · 123,60\sBYN'))).to_be_visible()

        fixture.pay['people'][0].update(kopeks=1003, override_kopeks=1003, direct_kopeks=0, stage_kopeks=1003,
                                        rounding_kopeks=0)
        fixture.pay.update(direct_kopeks=0, total_kopeks=3503, rounding_kopeks=28, token='manual')
        page.evaluate("window.dispatchEvent(new CustomEvent('garage-order-finance-updated', {detail:'visit'}))")
        expect(person).to_contain_text('10,03')
        expect(person.locator('..')).to_contain_text('Округление до рубля · ')
        expect(rounding).to_contain_text('+0,28')
        person.click()
        field = section.get_by_label('Андрей, BYN')
        expect(field).to_be_focused()
        field.fill('218,36')
        warning = section.get_by_text(re.compile(r'После сохранения начисления за основные работы превысят лимит на'))
        expect(warning).to_have_count(0)
        field.fill('219,86')
        expect(warning).to_contain_text('1,50')
        field.press('Escape')

        fixture.pay['people'][0].update(automatic_kopeks=None, kopeks=None, override_kopeks=None, direct_kopeks=None,
                                        stage_kopeks=2472, rounding_kopeks=None)
        fixture.pay.update(direct_kopeks=None, total_kopeks=None, rounding_kopeks=None, token='missing-rate')
        page.evaluate("window.dispatchEvent(new CustomEvent('garage-order-finance-updated', {detail:'visit'}))")
        expect(additional).to_contain_text('Уточняется')
        person.click()
        field.fill('219,86')
        expect(warning).to_contain_text('1,50')
        field.press('Escape')
        assert not fixture.saves

        fixture.pay.update(missing_prices=['task'], stage_budget_kopeks=None, cap_kopeks=None)
        page.get_by_role('button', name='Обзор', exact=True).click()
        expect(closing.get_by_text('Нет цен в прайсе Б/н BYN · Оклейка капота')).to_be_visible()
        expect(closing.get_by_text('Доп прем', exact=True).locator('..')).to_contain_text('Не определено')
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
        assert not errors and not live, (errors, live)
    finally:
        context.close()


def check_budget_boundaries(browser, base):
    fixture = Fixture()
    fixture.pay.update(formula_version=2, direct_kopeks=20100, override_additional_kopeks=0)
    worker = fixture.pay['people'][0]
    worker.update(direct_kopeks=20100, automatic_stage_kopeks=0)
    peer = {'mechanic_id': 'm', 'name': 'Миша', 'direct_kopeks': 0, 'kopeks': 0, 'automatic_stage_kopeks': 0}
    fixture.pay['people'].append(peer)
    context, page, errors, live = smoke.new_page(browser, {}, viewport={'width': 320, 'height': 844})
    try:
        page.expose_function('__garageRpcFixture', fixture.rpc)
        section = page.locator('.order-payroll')
        additional = section.get_by_role('button', name='Изменить сумму · доп прем')
        fund = section.get_by_text('Всего в премиальный фонд').locator('..')
        warning = section.get_by_text(re.compile('После сохранения начисления'))

        def open_calculation():
            if page.url == 'about:blank':
                page.goto(base + '/index.html#orders/visit')
            else:
                page.reload()
            page.get_by_role('button', name='Расчёт механиков', exact=True).click()
            expect(additional).to_be_visible()

        def preview_amount():
            section.get_by_role('button', name='Изменить сумму · Андрей').click()
            section.get_by_label('Андрей, BYN').fill('225,01')

        open_calculation()
        expect(additional).to_contain_text('0,00')
        expect(additional.locator('..')).to_contain_text('Вручную · расчёт 24,00')
        expect(fund).to_contain_text('45,00')
        preview_amount()
        expect(warning).to_contain_text('0,01')

        # A known zero for the other mechanic or the stage is different from a missing amount.
        fixture.pay.update(override_additional_kopeks=None, direct_kopeks=None, total_kopeks=None)
        peer.update(direct_kopeks=None, kopeks=None)
        open_calculation()
        expect(fund).to_contain_text('Уточняется')
        preview_amount()
        expect(warning).to_have_count(0)
        peer.update(direct_kopeks=0, kopeks=0)
        worker.update(automatic_stage_kopeks=None)
        open_calculation()
        preview_amount()
        expect(warning).to_have_count(0)

        # Closed figures come from the snapshot even if a fresh preview would give 24,00.
        fixture.order.update(status='closed', closed_at='2026-11-30T12:00:00Z')
        fixture.pay.update(closed=True, direct_kopeks=20100, total_kopeks=20100,
                           automatic_additional_kopeks=1751, additional_kopeks=1751)
        worker.update(automatic_stage_kopeks=0)
        open_calculation()
        expect(additional).to_contain_text('17,51')
        expect(fund).to_contain_text('62,51')
        fixture.pay.update(additional_kopeks=None, automatic_additional_kopeks=None)
        open_calculation()
        expect(additional).to_contain_text('Уточняется')
        expect(fund).to_contain_text('Уточняется')
        assert not fixture.saves and not errors and not live, (fixture.saves, errors, live)
    finally:
        context.close()


def run(browser, base):
    fixture = Fixture()
    context, page, errors, live = smoke.new_page(browser, {'profile': {'role': 'admin', 'name': 'Виталий'}},
                                                 viewport={'width': 390, 'height': 844})
    try:
        page.expose_function('__garageRpcFixture', fixture.rpc)
        page.goto(base + '/index.html#orders/visit')
        section = page.locator('.order-payroll')
        page.get_by_role('button', name='Расчёт механиков', exact=True).click()
        additional = section.get_by_role('button', name='Изменить сумму · доп прем')
        preliminary = section.get_by_text('Предварительно · начислится при закрытии', exact=True)
        expect(additional).to_contain_text('24,00')
        expect(preliminary).to_be_visible()
        assert not fixture.saves
        expect(section.get_by_text('Всего в премиальный фонд').locator('..')).to_contain_text(re.compile(r'69,00\sBYN'))
        andrey = section.locator('.payroll-amount-row').filter(has=page.locator('dt', has_text=re.compile('^Андрей$')))
        start = andrey.get_by_role('button', name='Изменить сумму · Андрей')
        rows = section.locator('.payroll-amounts > div')
        count = rows.count()
        start.click()
        inline_field = andrey.get_by_label('Андрей, BYN')
        expect(inline_field).to_be_focused()
        expect(rows).to_have_count(count)
        expect(section.locator('.payroll-editor')).to_have_count(0)
        inline_field.fill('100')
        inline_field.press('Escape')
        expect(start).to_be_focused()
        assert not fixture.saves
        start.click()
        inline_field.fill('235,00')
        expect(section.get_by_text(re.compile(r'После сохранения начисления превысят потолок на 10,00'))).to_be_visible()
        andrey.get_by_role('button', name='Сохранить расчёт').click()
        expect(start).to_be_focused()
        expect(section.get_by_text(re.compile(r'Начисления выше потолка на 10,00'))).to_be_visible()
        expect(additional).to_have_text(re.compile(r'^0,00\sBYN'))
        assert fixture.saves[-1]['p_amounts'] == [{'mechanic_id': 'a', 'kopeks': 23500}]
        section.get_by_role('button', name='Изменить сумму · Андрей').click()
        section.get_by_role('button', name='По расчёту').click()
        expect(section.get_by_role('button', name='Изменить сумму · Андрей')).to_contain_text('201,00')
        section.get_by_role('button', name='Изменить сумму · доп прем').click()
        bonus = section.locator('.payroll-amount-row').filter(has=page.locator('dt', has_text=re.compile('^доп прем$')))
        bonus.get_by_label('доп прем, BYN').fill('19,31')
        section.get_by_role('button', name='Сохранить расчёт').click()
        expect(section.get_by_role('button', name='Изменить сумму · доп прем')).to_contain_text('19,31')
        section.get_by_role('button', name='Выбрать исполнителей подготовки и загрева').click()
        section.get_by_role('group', name='Подготовка · 3%').get_by_label('Миша').check()
        section.get_by_role('button', name='Сохранить расчёт').click()
        expect(section.locator('.payroll-roles')).to_contain_text('Миша')
        assert fixture.saves[-1]['p_prep_ids'] == ['m'] and fixture.saves[-1]['p_heat_ids'] == []
        assert fixture.saves[-1]['p_additional_kopeks'] == 1931
        fixture.pay.update(closed=True, automatic_additional_kopeks=2400)
        page.evaluate("window.dispatchEvent(new CustomEvent('garage-order-finance-updated', {detail:'visit'}))")
        expect(preliminary).to_have_count(0)
        expect(additional).to_contain_text('19,31')
        section.get_by_text('Ставки механиков', exact=True).click()
        expect(section.locator('.payroll-rates')).to_be_visible()
        section.get_by_role('combobox').select_option('m')
        section.get_by_label('Действует с').fill('2026-12-01')
        expect(section.get_by_label('Ставка, %')).to_have_value('15,00')
        section.get_by_label('Ставка, %').fill('20')
        section.get_by_role('button', name='Сохранить ставку').click()
        expect(section.get_by_text('С 01.12.2026 · 20%')).to_be_visible()
        assert fixture.rate_saves[-1]['p_rate_bp'] == 2000 and fixture.rate_saves[-1]['p_expected_rate_bp'] is None
        section.get_by_role('button', name='Изменить сумму · Андрей').click()
        section.get_by_label('Андрей, BYN').fill('123')
        fixture.pay['token'] = 'updated-elsewhere'
        page.evaluate("window.dispatchEvent(new CustomEvent('garage-order-finance-updated', {detail:'visit'}))")
        expect(section.get_by_text(re.compile('Расчёт изменился'))).to_be_visible()
        expect(section.get_by_label('Андрей, BYN')).to_have_value('123')
        expect(section.get_by_role('button', name='Сохранить расчёт')).to_be_disabled()
        section.get_by_role('button', name='Отмена', exact=True).click()
        fixture.pay = {'applicable': False, 'historical': True}
        page.reload()
        page.get_by_role('button', name='Расчёт механиков', exact=True).click()
        expect(section.get_by_role('link', name='Распределение по работам')).to_be_visible()
        expect(section.get_by_role('button', name='Сохранить расчёт')).to_have_count(0)
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
        assert not errors and not live, (errors, live)
    finally:
        context.close()


if __name__ == '__main__':
    args = argparse.ArgumentParser(description=__doc__)
    args.add_argument('--directory', type=Path, default=ROOT / 'dist')
    args.add_argument('--chromium', default=None)
    options = args.parse_args()
    server, base = smoke.serve(options.directory.resolve())
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(executable_path=options.chromium, args=['--no-sandbox'])
            try:
                run(browser, base)
                check_legacy_payout_row(browser, base)
                check_wrapping_steps(browser, base)
                check_separate_stage_budget(browser, base)
                check_budget_boundaries(browser, base)
            finally:
                browser.close()
    finally:
        server.shutdown()
        server.server_close()
    print('Passed Owner order payroll, dated rates, manual overrides, mobile layout and conflict checks.')
