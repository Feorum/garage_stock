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
        lists = {'garage_list_orders': orders, 'garage_staff': [{'id': mechanic, 'name': 'Механик Тестов'}]}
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
            oid = str(uuid4())
            orders.append({'id': oid, 'vehicle': saved['vehicle'], 'status': 'published', 'source': 'owner',
                           'version': 1, 'vehicle_group_code': saved['vehicle_group_code'] or 'UNLISTED',
                           'tasks': [], 'created_at': '2026-12-27T09:00:00Z',
                           'owner_creation': {'mode': saved['mode'], 'customer_id': saved['customer_id'],
                                              'crew': saved['crew'], 'released': True,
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

            page.goto(base + '/index.html#orders/new')
            form.get_by_role('combobox', name='Автомобиль', exact=True).fill('Тестовый серый')
            form.get_by_label('Тип заказа').select_option('custom')
            expect(form.get_by_role('combobox', name='Автомобиль', exact=True)).to_have_value('Тестовый серый')
            form.get_by_label('Серый заказ').check()
            form.get_by_label('Профиль заказчика').select_option('new')
            form.get_by_label('Тип заказчика').select_option('company')
            form.get_by_label('Название организации').fill('Учебная организация')
            form.get_by_label('Механик Тестов').check()
            form.get_by_role('button', name='Добавить свою работу').click()
            form.get_by_label('Название работы 1').fill('Полировка')
            form.get_by_label('Цена, BYN · Работа 1').fill('100,00')
            expect(form.get_by_text('100,00', exact=False)).to_be_visible()
            form.get_by_role('button', name='Сохранить заказ').click()
            expect(page.get_by_role('heading', name='Тестовый серый', exact=True)).to_be_visible()
            expect(page.get_by_role('region', name='Заказчик')).to_contain_text('Учебная организация')
            assert sent[1]['p_visit']['mode'] == 'grey'
            expect(page.get_by_role('button', name='Документы', exact=True)).to_have_count(0)
            page.get_by_role('button', name='Включить документы').click()
            page.get_by_role('button', name='Документы', exact=True).click()
            expect(page.get_by_role('region', name='Документ для клиента')).to_contain_text('Учебная организация')
            expect(page.get_by_role('button', name='Сменить клиента')).to_have_count(0)
            assert not errors, errors
            assert not live, live
            context.close()
            browser.close()
        print('Passed: mixed standard and grey owner creation through the production routes')
    finally:
        server.shutdown()
        server.server_close()


if __name__ == '__main__':
    main()
