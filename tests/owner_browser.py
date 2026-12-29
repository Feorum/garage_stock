"""Exercise a private two-person order, including a second write immediately after editing it."""
from datetime import datetime, timezone
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
from time import sleep

from playwright.sync_api import expect, sync_playwright


def exercise_owner_order(db, directory, chromium, owner, first, second):
    spec = spec_from_file_location('garage_owner_smoke', Path(__file__).with_name('browser-smoke.py'))
    smoke = module_from_spec(spec)
    spec.loader.exec_module(smoke)
    server, base = smoke.serve(directory.resolve())
    vehicle = 'Совместное частное назначение'
    # Keep read-after-write latency observable even on a fast local database.
    def transport(method, parameters):
        if method == 'garage_list_orders':
            sleep(0.15)
        return db.transport(owner, method, parameters)

    try:
        with sync_playwright() as pw:
            browser = pw.chromium.launch(executable_path=chromium, args=['--no-sandbox'])
            try:
                context, page, errors, requests = smoke.new_page(browser, {
                    'userId': owner, 'profile': {'id': owner, 'name': 'Test Owner', 'role': 'admin', 'active': True}
                }, {'width': 390, 'height': 844})
                page.expose_function('__garageRpcFixture', transport)
                page.goto(base + '/index.html#orders')
                page.get_by_role('link', name='Новый заказ').click()
                page.get_by_role('combobox', name='Модель автомобиля', exact=True).select_option('manual')
                page.get_by_label('Автомобиль', exact=True).fill(vehicle)
                page.get_by_role('combobox', name='Группа автомобилей', exact=True).select_option('VG02')
                page.locator('#new-work-W01').check()
                for name in ['Андрей', 'Миша']:
                    page.get_by_role('checkbox', name=name, exact=True).check()
                page.get_by_role('button', name='Отправить заказ', exact=True).click()
                panel = page.get_by_role('region', name='Подробности заказа')
                expect(panel.get_by_role('heading', name=vehicle)).to_be_visible()
                panel.get_by_role('button', name='Изменить заказ', exact=True).click()
                rates = panel.get_by_role('region', name='Цены и начисления', exact=True)
                for name in ['Андрей', 'Миша']:
                    expect(rates.get_by_text(name + ' · Назначено', exact=True)).to_be_visible()
                page.get_by_label('Цвет (необязательно)', exact=True).fill('Белый')
                page.get_by_role('button', name='Сохранить изменения', exact=True).click()
                panel.get_by_role('region', name='Состав заказа', exact=True).get_by_role(
                    'button', name='Добавить пропущенную выполненную работу').click()
                page.get_by_role('combobox', name='Пропущенная работа из каталога', exact=True).select_option('W09')
                page.get_by_role('combobox', name='Исполнитель', exact=True).select_option(first)
                page.get_by_role('checkbox', name='Миша', exact=True).check()
                page.get_by_label('Дата и время выполнения').fill('2026-11-12T14:00')
                page.get_by_label('Причина исправления').fill('Проверка предыдущей смены')
                page.get_by_role('button', name='Записать выполненную работу').click()
                panel.get_by_role('button', name='Изменить заказ', exact=True).click()
                expect(rates.get_by_text('Выполнение записано владельцем')).to_be_visible()
                result = next(o for o in db.rpc(owner, 'garage_list_orders') if o['vehicle'] == vehicle)
                assert result['colour'] == 'Белый' and len(result['tasks']) == 2
                assert all({p['mechanic_id'] for p in t['participants']} == {first, second} for t in result['tasks'])
                omitted = next(t for t in result['tasks'] if t['work_code'] == 'W09')
                completed = datetime.fromisoformat(omitted['completed_at'].replace('Z', '+00:00'))
                assert completed == datetime(2026, 11, 12, 11, tzinfo=timezone.utc)
                assert all(p['confirmation_origin'] == 'owner_recorded' for p in omitted['participants'])
                page.goto(base + '/index.html#orders/' + result['id'])
                page.get_by_text('Другие действия', exact=True).click()
                page.once('dialog', lambda dialog: dialog.accept())
                page.get_by_role('button', name='Удалить заказ', exact=True).click()
                expect(page).to_have_url(base + '/index.html#orders')
                assert all(row['id'] != result['id'] for row in db.rpc(owner, 'garage_list_orders'))
                assert all(row['id'] != result['id'] for row in db.rpc(first, 'garage_list_orders'))
                assert not errors and not requests, (errors, requests)
                context.close()
            finally:
                browser.close()
    finally:
        server.shutdown()
        server.server_close()
    print('Passed private team creation, consecutive Owner edits, omission provenance and Minsk wall time.')


def exercise_order_creation(db, directory, chromium, owner, member, outsider):
    spec = spec_from_file_location('garage_owner_creation_smoke', Path(__file__).with_name('browser-smoke.py'))
    smoke = module_from_spec(spec)
    spec.loader.exec_module(smoke)
    assert db.rpc(owner, 'garage_owner_creation_ready') is True
    server, base = smoke.serve(directory.resolve())
    vehicle = 'Тестовый серый заказ после обновления'
    customer = 'Тестов Тест Тестович'

    try:
        with sync_playwright() as pw, pw.chromium.launch(executable_path=chromium, args=['--no-sandbox']) as browser:
            context, page, errors, requests = smoke.new_page(browser, {
                'userId': owner, 'profile': {'id': owner, 'name': 'Test Owner', 'role': 'admin', 'active': True}
            }, {'width': 390, 'height': 844})
            page.expose_function('__garageRpcFixture', lambda method, params: db.transport(owner, method, params))
            page.goto(base + '/index.html#orders')
            page.get_by_role('link', name='Новый заказ', exact=True).click()
            form = page.get_by_role('form', name='Новый заказ')
            form.get_by_role('combobox', name='Автомобиль', exact=True).fill(vehicle)
            form.get_by_label('Тип заказа').select_option('custom')
            form.get_by_label('Профиль заказчика').select_option('new')
            form.get_by_label('ФИО').fill(customer)
            form.get_by_role('button', name='Добавить свою работу').click()
            form.get_by_label('Название работы 1').fill('Учебная услуга')
            form.get_by_label('Цена, BYN · Работа 1').fill('200,00')
            expect(form.locator('footer')).to_contain_text('240,00 BYN')
            form.get_by_role('button', name='Сохранить черновик').click()
            expect(page.get_by_role('heading', name=vehicle, exact=True)).to_be_visible()
            visit = next(order for order in db.rpc(owner, 'garage_list_orders') if order['vehicle'] == vehicle)
            oid = visit['id']
            assert not visit['owner_creation']['released']
            assert all(row['id'] != oid for row in db.rpc(member, 'garage_list_orders'))

            page.get_by_role('button', name='Изменить заказ', exact=True).click()
            edit = page.get_by_role('form', name='Изменить заказ')
            edit.get_by_label('Серый заказ').check()
            expect(edit.locator('footer')).to_contain_text('200,00 BYN')
            edit.get_by_role('checkbox', name='Андрей', exact=True).check()
            edit.get_by_role('button', name='Сохранить заказ').click()
            expect(page.get_by_role('heading', name=vehicle, exact=True)).to_be_visible()
            expect(page.get_by_role('button', name='Документы', exact=True)).to_have_count(0)
            page.get_by_role('button', name='Включить документы').click()
            page.get_by_role('button', name='Документы', exact=True).click()
            expect(page.get_by_role('region', name='Документ для клиента')).to_contain_text(customer)
            assert db.rpc(owner, 'garage_order_financials', p_order_id=oid)['effective_gross_kopeks'] == 20000
            assert any(row['id'] == oid for row in db.rpc(member, 'garage_list_orders'))
            assert all(row['id'] != oid for row in db.rpc(outsider, 'garage_list_orders'))

            task_id = visit['tasks'][0]['id']
            page.get_by_role('button', name='Цены', exact=True).click()
            prices = page.get_by_role('table', name='Работы и цены')
            prices.get_by_role('button', name='Изменить стоимость', exact=False).click()
            prices.get_by_label('Стоимость работы, BYN', exact=True).fill('0')
            prices.get_by_role('button', name='Сохранить стоимость', exact=True).click()
            expect(prices.get_by_role('button', name='Изменить стоимость · 0,00 BYN', exact=True)).to_be_visible()
            page.get_by_role('button', name='Изменить заказ', exact=True).click()
            expect(edit.get_by_label('Цена, BYN · Работа 1')).to_have_value('0,00')
            expect(edit.locator('footer').locator('strong')).to_have_text('0,00 BYN')
            edit.get_by_text('Дополнительно', exact=True).click()
            edit.get_by_label('Цвет', exact=True).fill('Белый')
            edit.get_by_role('button', name='Сохранить заказ').click()
            expect(page.get_by_role('heading', name=vehicle, exact=True)).to_be_visible()
            saved = next(order for order in db.rpc(owner, 'garage_list_orders') if order['id'] == oid)
            assert saved['colour'] == 'Белый' and [row['id'] for row in saved['tasks']] == [task_id]
            assert db.rpc(owner, 'garage_order_financials', p_order_id=oid)['effective_gross_kopeks'] == 0
            assert not errors and not requests, (errors, requests)
            context.close()
    finally:
        server.shutdown()
        server.server_close()
    print('Passed post-upgrade owner creation, Grey release, crew isolation, linked documents and saved zero price.')
