"""Exercise the shared creation screen through the live owner route."""
import argparse
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
from uuid import uuid4

from playwright.sync_api import expect, sync_playwright


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--directory', type=Path, required=True)
    parser.add_argument('--chromium', required=True)
    args = parser.parse_args()
    spec = spec_from_file_location('owner_creation_smoke', Path(__file__).with_name('browser-smoke.py'))
    smoke = module_from_spec(spec)
    spec.loader.exec_module(smoke)
    server, base = smoke.serve(args.directory.resolve())
    mechanic = str(uuid4())
    orders = []
    sent = []
    customers = []

    def transport(method, params):
        lists = {'garage_list_orders': orders, 'garage_staff': [{'id': mechanic, 'name': 'Механик Тестов'}],
                 'garage_owner_preferences': {}, 'garage_owner_order_note': {'note': '', 'version': 0}}
        answer = lists.get(method, [])
        if method == 'garage_owner_creation_ready':
            answer = True
        if method == 'garage_document_directory':
            answer = {'clients': customers, 'workshop': None}
        if method == 'garage_quote_order':
            answer = {'status': 'priced', 'net_amount': 100}
        if method == 'garage_save_owner_visit':
            sent.append(params)
            saved = params['p_visit']
            if saved.get('new_customer'):
                customers.append({'id': saved['customer_id'], 'version': 1, 'profile': saved['new_customer']})
            oid = params['p_order_id'] or str(uuid4())
            tasks = [{'id': service.get('id') or str(uuid4()), 'work_code': service.get('code', 'OWNER_WORK'),
                      'work_name': service.get('name', 'Тонировка задней полусферы'),
                      'options': service.get('options', {}), 'status': 'pending', 'version': 1}
                     for service in saved['services']]
            previous = next((order for order in orders if order['id'] == oid), None)
            if previous:
                assert previous['version'] == params['p_version']
                orders.remove(previous)
            old_creation = previous['owner_creation'] if previous else {}
            old_prices = old_creation.get('draft_prices', {})
            orders.append({'id': oid, 'vehicle': saved['vehicle'], 'status': 'published', 'source': 'owner',
                           'version': params['p_version'] + 1, 'planned_date': saved['planned_date'],
                           'vehicle_group_code': saved['vehicle_group_code'] or 'UNLISTED',
                           'tasks': tasks, 'created_at': '2026-12-27T09:00:00Z',
                           'owner_creation': {'mode': saved['mode'], 'customer_id': saved['customer_id'],
                                              'intake_source': saved['intake_source'], 'crew': saved['crew'],
                                              'draft_prices': {task['id']: service.get('price', old_prices.get(task['id']))
                                                               for task, service in zip(tasks, saved['services'])
                                                               if task['work_code'] == 'OWNER_WORK'},
                                              'draft_total': saved.get('agreed_total', old_creation.get('draft_total')),
                                              'commercial_version': int('agreed_total' in saved) + old_creation.get('commercial_version', 0),
                                              'released': bool(tasks and saved['crew']),
                                              'documents_enabled': saved['mode'] != 'grey'}})
            answer = {'order_id': oid}
        if method == 'garage_set_owner_visit_documents':
            target = next(item for item in orders if item['id'] == params['p_order_id'])
            target['owner_creation']['documents_enabled'] = params['p_enabled']
            answer = params['p_enabled']
        return {'data': answer, 'error': None, 'status': 200}

    try:
        with sync_playwright() as pw:
            browser = pw.chromium.launch(executable_path=args.chromium, args=['--no-sandbox'])
            context, page, errors, live = smoke.new_page(browser, {'profile': {'name': 'Owner', 'role': 'admin'}},
                                                          viewport={'width': 390, 'height': 820})
            page.expose_function('__garageRpcFixture', transport)
            page.goto(base + '/index.html#orders')
            page.get_by_role('link', name='Новый заказ', exact=True).click()
            form = page.get_by_role('form', name='Новый заказ')
            form.get_by_role('combobox', name='Автомобиль', exact=True).fill('Тестовый автомобиль')
            form.get_by_label('Плановая дата').fill('2026-12-29')
            form.get_by_label('Источник заказа').select_option('manager')
            form.get_by_label('Профиль заказчика').select_option('new')
            form.get_by_label('ФИО').fill('Тестов Тест Тестович')
            form.get_by_text('Работы из прайса', exact=True).click()
            form.get_by_label('Группа автомобиля').select_option('VG02')
            form.get_by_label('Добавить работу из прайса').select_option('W19')
            form.get_by_role('combobox', name='Тонировка', exact=True).select_option('5')
            form.get_by_role('button', name='Добавить свою работу').click()
            form.get_by_label('Название работы 2').fill('Накладка')
            form.get_by_label('Цена, BYN · Работа 2').fill('120,00')
            form.get_by_label('Механик Тестов').check()
            expect(form.get_by_text('264,00', exact=False)).to_be_visible()
            assert form.evaluate('(element) => element.scrollWidth <= element.clientWidth')
            assert form.evaluate('''element => {
                const footer = element.querySelector('footer').getBoundingClientRect();
                const navigation = document.querySelector('.workspace-nav').getBoundingClientRect();
                return footer.bottom <= navigation.top;
            }'''), 'Mobile save bar overlaps the workspace navigation'
            form.get_by_role('button', name='Сохранить заказ').click()
            expect(page.get_by_role('heading', name='Тестовый автомобиль', exact=True)).to_be_visible()
            assert sent[0]['p_visit']['mode'] == 'standard'
            assert sent[0]['p_visit']['intake_source'] == 'manager'
            assert sent[0]['p_visit']['services'] == [{'code': 'W19', 'options': {'tint_percent': 5}},
                                                       {'name': 'Накладка', 'price': 12000}]
            assert sent[0]['p_visit']['crew'] == [mechanic]
            assert 'due_date' not in sent[0]['p_visit']
            expect(page.get_by_role('region', name='Состав заказа')).to_contain_text('Накладка')
            page.get_by_role('button', name='Изменить заказ', exact=True).click()
            edit = page.get_by_role('form', name='Изменить заказ')
            expect(edit.get_by_label('Плановая дата')).to_have_value('2026-12-29')
            expect(edit.get_by_label('Цена, BYN · Работа 2')).to_have_value('120,00')
            page.set_viewport_size({'width': 1440, 'height': 940})
            expect(edit.get_by_label('Тип заказа')).to_have_value('standard')
            expect(edit.get_by_label('Цена, BYN · Работа 2')).to_be_visible()
            edit.get_by_role('button', name='Отмена', exact=True).click()

            page.goto(base + '/index.html#orders')
            page.get_by_role('link', name='Новый заказ', exact=True).click()
            form.get_by_role('combobox', name='Автомобиль', exact=True).fill('Тестовый серый')
            form.get_by_label('Тип заказа').select_option('custom')
            expect(form.get_by_role('combobox', name='Автомобиль', exact=True)).to_have_value('Тестовый серый')
            form.get_by_label('Профиль заказчика').select_option('new')
            form.get_by_label('Тип заказчика').select_option('company')
            form.get_by_label('Название организации').fill('Учебная организация')
            form.get_by_role('button', name='Добавить свою работу').click()
            form.get_by_label('Название работы 1').fill('Полировка')
            form.get_by_label('Цена, BYN · Работа 1').fill('100,00')
            form.get_by_text('Согласованная сумма', exact=True).click()
            form.get_by_label('Сумма за заказ, BYN').fill('200,00')
            expect(form.locator('footer')).to_contain_text('240,00 BYN')
            expect(form.locator('footer')).to_contain_text('40,00 BYN')
            form.get_by_role('button', name='Сохранить черновик').click()
            expect(page.get_by_role('heading', name='Тестовый серый', exact=True)).to_be_visible()
            assert sent[1]['p_visit']['mode'] == 'custom'
            assert sent[1]['p_visit']['agreed_total'] == 20000
            expect(page.get_by_text('Черновик', exact=True).first).to_be_visible()
            page.get_by_role('button', name='Изменить заказ', exact=True).click()
            expect(edit.get_by_label('Сумма за заказ, BYN')).to_have_value('200,00')
            edit.get_by_label('Серый заказ').check()
            expect(edit.locator('footer')).to_contain_text('200,00 BYN')
            expect(edit.locator('footer')).to_contain_text('Без надбавки')
            page.set_viewport_size({'width': 390, 'height': 820})
            edit.get_by_label('Серый заказ').uncheck()
            expect(edit.locator('footer')).to_contain_text('240,00 BYN')
            edit.get_by_label('Серый заказ').check()
            expect(edit.locator('footer')).to_contain_text('200,00 BYN')
            expect(edit.get_by_label('Цена, BYN · Работа 1')).to_have_value('100,00')
            page.set_viewport_size({'width': 1440, 'height': 940})
            edit.get_by_label('Механик Тестов').check()
            edit.get_by_role('button', name='Сохранить заказ').click()
            expect(page.get_by_role('heading', name='Тестовый серый', exact=True)).to_be_visible()
            expect(page.get_by_role('region', name='Заказчик')).to_contain_text('Учебная организация')
            assert sent[2]['p_order_id'] is not None
            assert sent[2]['p_visit']['mode'] == 'grey'
            assert sent[2]['p_visit']['crew'] == [mechanic]
            assert 'price' not in sent[2]['p_visit']['services'][0]
            assert list(orders[-1]['owner_creation']['draft_prices'].values()) == [10000]
            expect(page.get_by_role('button', name='Документы', exact=True)).to_have_count(0)
            page.get_by_role('button', name='Включить документы').click()
            page.get_by_role('button', name='Документы', exact=True).click()
            expect(page.get_by_role('region', name='Документ для клиента')).to_contain_text('Учебная организация')
            expect(page.get_by_role('button', name='Сменить клиента')).to_have_count(0)
            assert not errors, errors
            assert not live, live
            context.close()
            browser.close()
        print('Passed: standard and custom owner forms on desktop and mobile, grey release, and linked documents')
    finally:
        server.shutdown()
        server.server_close()


if __name__ == '__main__':
    main()
