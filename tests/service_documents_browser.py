"""Owner order cards, isolated directory and real Office downloads. Synthetic parties only."""
from pathlib import Path
import json
from zipfile import ZipFile
from xml.etree import ElementTree as ET

from playwright.sync_api import expect


SHOP = dict(name='Тестовая мастерская', fullName='Общество «Тестовая мастерская»', city='г. Пример',
            address='Юридическая, 2', site='Проезд, 4', taxId='000000001', account='WORKSHOP-ACCOUNT', bic='TEST',
            bank='Учебный банк', bankAddress='Площадь, 1', phone='0000', email='shop@example.invalid', title='директора',
            representative='Примера Алексея Петровича', basis='Устава', signature='А. П. Пример')
PERSONAL = ['ONE-USE-PASSPORT', 'ONE-USE-ID', 'ONE-USE-BANK']
PROFILE_KEYS = {'kind', 'name', 'address', 'signature', 'unp', 'postal', 'representative', 'basis'}


def exercise_service_documents(browser, base, smoke, make_order, make_task, shots=None, directory_rpc=None):
    works = [make_task('W09', 'completed', 1), make_task('W19', 'pending', 2)]
    visit = {**make_order(186, 80, works), 'vehicle': 'S50', 'vin': 'SYNTH000000000001'}
    custom = dict(id='cccccccc-cccc-4ccc-8ccc-000000000080', vehicle='ТЕСТ Купе', visit_date='2026-12-23',
                  version=1, status='closed', services='HIDDEN-COMMENT', payments=[], allocations=[],
                  customer_price_mode='works', customer_kopeks=9010, works=[
                      dict(id='row', name='Полировка', price_kopeks=9010, kind='work', wrapping=False, payments=[])])
    directory = {'clients': [], 'workshop': None}
    drafts, templates = {}, {}
    sent = []
    current_price = 31003
    offline_prices = False
    lock_draft = False
    denied_method = None

    def rpc(name, args):
        sent.append((name, args))
        if name == 'garage_order_financials' and offline_prices:
            return {'data': None, 'error': {'code': 'NETWORK'}}
        if name == 'garage_save_document_draft' and lock_draft:
            return {'data': None, 'error': {'code': '55P03'}}
        if name == denied_method:
            return {'data': None, 'error': {'code': '42501'}, 'status': 403}
        if directory_rpc and 'document_' in name:
            return directory_rpc(name, args)
        key = (args.get('p_order_id'), args.get('p_custom'), args.get('p_kind'), args.get('p_id'))
        if name == 'garage_document_editor':
            if not args['p_id']:
                result = [k[3] for k in drafts if k[:3] == key[:3]]
            else:
                party = next(row['profile']['kind'] for row in directory['clients'] if row['id'] == args['p_id'])
                versions = templates.get(party, []) if args['p_kind'] == 'contract' else []
                version, payload = drafts.get(key, (0, None))
                pinned = payload['templateVersion'] if payload else 0
                result = dict(version=version, source='a'*64, payload=payload, latest=versions[-1] if versions else None,
                              pinned=versions[pinned-1] if pinned else None)
        elif name == 'garage_save_document_template':
            revisions = templates.setdefault(args['p_kind'], [])
            assert args['p_expected_version'] == len(revisions)
            result = len(revisions) + 1
            revisions.append(dict(version=result, body=args['p_payload']))
        elif name == 'garage_save_document_draft':
            assert args['p_expected_version'] == drafts.get(key, (0,))[0]
            result = args['p_expected_version'] + 1
            drafts[key] = (result, args['p_payload'])
        elif name == 'garage_list_orders':
            result = [visit]
        elif name == 'garage_custom_orders':
            result = custom if args.get('p_order_id') else [custom]
        elif name == 'garage_order_financials':
            result = {'status': 'priced', 'effective_total_kopeks': current_price + 5000, 'tasks': [
                {'task_id': t['id'], 'effective_kopeks': price, 'private_comment': 'HIDDEN-COMMENT'}
                for t, price in zip(works, [current_price, 5000])]}
        elif name == 'garage_document_directory':
            result = directory
        elif name == 'garage_save_document_workshop':
            version = directory['workshop']['version'] if directory['workshop'] else 0
            assert args['p_expected_version'] == version
            result = version + 1
            directory['workshop'] = dict(version=result, details=args['p_details'])
        elif name == 'garage_save_document_client':
            assert set(args['p_profile']) == PROFILE_KEYS
            result = args['p_expected_version'] + 1
            directory['clients'] = [c for c in directory['clients'] if c['id'] != args['p_id']] + [
                dict(version=result, id=args['p_id'], profile=args['p_profile'])]
        elif name == 'garage_delete_document_client':
            directory['clients'] = [c for c in directory['clients'] if c['id'] != args['p_id']]
            result = None
        elif name == 'garage_owner_preferences':
            result = {}
        else:
            result = None if name == 'garage_owner_gift_offer' else []
        return {'data': result, 'error': None}

    context, page, errors, requests = smoke.new_page(browser, {}, {'width': 1440, 'height': 1000})
    page.set_default_timeout(6500)
    page.expose_function('__garageRpcFixture', rpc)
    page.clock.set_fixed_time('2026-12-25T21:15:00Z')

    def button(name):
        return page.get_by_role('button', name=name, exact=True)

    def field(name):
        return page.get_by_label(name, exact=True)

    def check_screen(name):
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1')
        if shots:
            Path(shots).mkdir(exist_ok=True, parents=True)
            page.screenshot(path=str(Path(shots) / (name + '.png')), full_page=True, animations='disabled')

    def printed_layout():
        return page.locator('.doc-page').evaluate_all("""pages => pages.map(svg => [
          svg.getAttribute('viewBox'),
          [...svg.querySelectorAll('text')].map(el => [el.textContent, ...['x','y','font-size','font-weight']
            .map(key => el.getAttribute(key))]),
          [...svg.querySelectorAll('line')].map(el => ['x1','y1','x2','y2'].map(key => el.getAttribute(key)))
        ])""")

    def preview_fixed_paper(letter=False):
        size = page.viewport_size
        layout = printed_layout()
        assert layout and layout[0][0] == ('0 0 612 792' if letter else '0 0 595.28 841.89')
        assert layout[0][1] and page.locator('.doc-page input, .doc-page textarea').count() == 0
        button('Предпросмотр').click()
        expect(page.get_by_role('article', name='Предпросмотр документа')).to_be_visible()
        assert not page.locator('.doc-page [data-doc-jump]').count()
        for width in [1440, 360]:
            page.set_viewport_size(dict(width=width, height=920))
            page.wait_for_function("""() => Math.abs(document.querySelector('.doc-page').getBoundingClientRect().width
              - document.querySelector('.paper-scroll').clientWidth) < 1.1""")
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1')
            assert printed_layout() == layout
        button('Увеличить').click()
        page.wait_for_function("""() => {
          const el = document.querySelector('.paper-scroll')
          return el.scrollWidth > el.clientWidth && document.documentElement.scrollWidth <= innerWidth + 1
        }""")
        assert printed_layout() == layout
        button('Лист целиком').click()
        page.wait_for_function("""() => document.querySelector('.doc-page').getBoundingClientRect().height <= innerHeight * .72 + 1""")
        button('По ширине').click()
        page.set_viewport_size(size)
        assert printed_layout() == layout

    def save():
        button('Сохранить черновик').click()
        expect(page.get_by_text('Черновик сохранён.', exact=True)).to_be_visible()
        expect(button('Сохранить черновик')).to_be_disabled()

    def download(excel=False):
        with page.expect_download() as info:
            button('Скачать Excel' if excel else 'Скачать Word').click()
        file = info.value
        assert file.suggested_filename.endswith('.xlsx' if excel else '.docx')
        with ZipFile(file.path()) as archive:
            assert archive.testzip() is None
            for path in archive.namelist():
                if path.endswith(('.xml', '.rels')):
                    ET.fromstring(archive.read(path))
            root = ET.fromstring(archive.read('xl/worksheets/sheet1.xml' if excel else 'word/document.xml'))
        text = ''.join(root.itertext())
        assert 'HIDDEN-COMMENT' not in text
        return text

    try:
        page.goto(base + '/index.html#orders/' + visit['id'])
        button('Документы').click()
        expect(button('Акт')).to_have_count(0)
        button('Реквизиты мастерской').click()
        upload = field('Заполнить из файла Garage')
        upload.set_input_files(dict(name='unknown.json', mimeType='application/json', buffer=b'{"bad":1}'))
        expect(page.get_by_role('alert')).to_contain_text('Выберите файл JSON')
        upload.set_input_files(dict(name='synthetic.json', mimeType='application/json', buffer=json.dumps(SHOP).encode()))
        expect(field('Расчётный счёт')).to_have_value(SHOP['account'])
        expect(field('Адрес мастерской')).to_have_value(SHOP['site'])
        check_screen('workshop')
        field('Адрес мастерской').fill('Паспорт: ' + PERSONAL[0])
        button('Сохранить реквизиты').click()
        expect(page.get_by_role('alert')).to_contain_text('Уберите паспортные')
        assert not any(name == 'garage_save_document_workshop' for name, args in sent)
        field('Адрес мастерской').fill(SHOP['site'])
        button('Сохранить реквизиты').click()
        expect(page.get_by_text('Реквизиты мастерской сохранены.')).to_be_visible()
        button('Изменить реквизиты').click()
        field('Расчётный счёт').fill('NEW-WORKSHOP-ACCOUNT')
        button('Сохранить реквизиты').click()
        button('Добавить клиента').click()
        field('ФИО клиента').fill('Клиент Тестовый')
        field('Адрес проживания').fill('Паспорт: ' + PERSONAL[0])
        button('Сохранить профиль').click()
        expect(page.get_by_role('alert')).to_contain_text('Уберите паспортные')
        assert not any(name == 'garage_save_document_client' for name, args in sent)
        field('Адрес проживания').fill('Улица, 5')
        field('Фамилия и инициалы для подписи').fill('Клиент Т.')
        button('Сохранить профиль').click()
        expect(field('Номер договора')).to_have_value('26/12/26')
        expect(field('Паспорт')).to_have_attribute('autocomplete', 'off')
        page.locator('.doc-page rect[data-doc-jump="workshop.fullName"]').first.click()
        expect(field('Полное название')).to_be_focused()
        check_screen('person')
        field('Паспорт').fill(PERSONAL[0])
        field('Личный номер').fill(PERSONAL[1])
        field('Номер договора').fill('Д-12')
        lock_draft = True
        button('Сохранить черновик').click()
        expect(page.get_by_role('alert')).to_contain_text('Повторите сохранение')
        expect(field('Номер договора')).to_have_value('Д-12')
        expect(field('Паспорт')).to_have_value(PERSONAL[0])
        lock_draft = False
        save()
        preview_fixed_paper()
        expect(page.get_by_role('article', name='Предпросмотр документа')).to_contain_text('ДОГОВОР № Д-12')
        check_screen('contract-preview')
        text = download()
        button('Редактировать').click()
        assert 'NEW-WORKSHOP-ACCOUNT' in text and all(s in text for s in PERSONAL[:2])
        expect(field('Паспорт')).to_have_value('')
        expect(field('Личный номер')).to_have_value('')
        button('Изменить шаблон').click()
        terms = field('Условия договора')
        original = terms.input_value()
        assert 'ремонт и обслуживание автомобилей' in original
        assert 'Клиент Тестовый' not in field('Вводная часть').input_value()
        terms.fill(original + ' Паспорт: ' + PERSONAL[0])
        button('Сохранить шаблон').click()
        expect(page.get_by_role('alert')).to_contain_text('банковские')
        assert not any(name == 'garage_save_document_template' for name, args in sent)
        terms.fill(original.replace('{Срок}', ''))
        button('Сохранить шаблон').click()
        expect(page.get_by_role('alert')).to_contain_text('{Срок}')
        terms.fill(original.replace('ремонт и обслуживание автомобилей', 'согласованные работы по заявке'))
        check_screen('template')
        button('Сохранить шаблон').click()
        expect(page.get_by_text('Шаблон сохранён для новых договоров этого типа.')).to_be_visible()
        expect(page.locator('.document-paper')).to_contain_text('согласованные работы по заявке')
        # A saved document retains its old wording until the owner adopts and saves the revision.
        page.once('dialog', lambda d: d.accept())
        button('Счёт-фактура').click()
        button('Договор').click()
        expect(field('Номер договора')).to_have_value('Д-12')
        expect(field('Паспорт')).to_have_value('')
        expect(page.locator('.document-paper')).to_contain_text('ремонт и обслуживание автомобилей')
        button('Применить новый шаблон').click()
        save()
        field('Паспорт').fill(PERSONAL[0])
        field('Личный номер').fill(PERSONAL[1])
        text = download()
        assert 'согласованные работы по заявке' in text and 'Д-12' in text
        field('Паспорт').fill(PERSONAL[0])
        button('Счёт-фактура').click()
        field('Номер счёта').fill('18/12')
        offline_prices = True
        page.evaluate("window.dispatchEvent(new Event('focus'))")
        expect(button('Повторить загрузку цен')).to_be_visible()
        expect(field('Номер счёта')).to_have_value('18/12')
        expect(button('Сохранить черновик')).to_be_disabled()
        expect(button('Скачать Word')).to_be_disabled()
        offline_prices = False
        button('Повторить загрузку цен').click()
        expect(button('Сохранить черновик')).to_be_enabled()
        expect(field('Номер счёта')).to_have_value('18/12')
        expect(field('Автомобиль в счёте')).to_have_value('BELGEE S50')
        expect(field('Работа 2')).to_have_count(0)
        expect(page.get_by_role('region', name='Сверка с заказом')).to_contain_text('-50,00')
        field('Включить запланированные работы').check()
        expect(field('Работа 2')).to_have_value('тонировка задней полусферы · 15%')
        field('Объединить работы в одну строку счёта с общей ценой').check()
        save()
        check_screen('invoice')
        text = download()
        assert text.count('на автомобиле') == 1
        assert '360,03' in text and 'тонировка' in text.lower() and all(s not in text for s in PERSONAL)
        field('Объединить работы в одну строку счёта с общей ценой').uncheck()
        page.locator('.doc-page rect[data-doc-jump="document.vehicle"]').first.click()
        expect(field('Автомобиль в счёте')).to_be_focused()
        button('Добавить строку').click()
        field('Работа 3').fill('Дополнительная услуга')
        button('Предпросмотр').click()
        expect(page.locator('.document-paper')).to_contain_text('Дополнительная услуга')
        expect(page.locator('.document-paper')).to_contain_text('Сумма неизвестна')
        button('Редактировать').click()
        field('Цена за ед., BYN').nth(2).fill('12,50')
        button('Выше · Работа 3').click()
        expect(field('Работа 2')).to_have_value('Дополнительная услуга')
        button('Убрать · Работа 3').click()
        page.get_by_role('button', name='Клиент Тестовый', exact=True).click()
        field('ФИО заказчика').fill('Только в счёте')
        expect(page.locator('.doc-page text[data-doc-jump="customer.name"]')).to_have_attribute('data-origin', 'manual')
        save()
        page.reload()
        button('Документы').click()
        button('Счёт-фактура').click()
        page.get_by_role('button', name='Клиент Тестовый').click()
        expect(field('Номер счёта')).to_have_value('18/12')
        expect(field('Работа 2')).to_have_value('Дополнительная услуга')
        expect(page.locator('.document-paper')).to_contain_text('Только в счёте')
        page.once('dialog', lambda d: d.dismiss())
        field('Работа 1').fill('Изменённая услуга')
        button('Сменить клиента').click()
        expect(field('Работа 1')).to_have_value('Изменённая услуга')
        confirm = page.get_by_role('checkbox', name='Подтверждаю разницу')
        expect(confirm).not_to_be_checked()
        button('Скачать Word').click()
        expect(page.get_by_role('alert')).to_contain_text('подтвердите разницу')
        confirm.check()
        field('Цена за ед., BYN').nth(1).fill('12,51')
        expect(confirm).not_to_be_checked()
        save()
        confirm.check()
        check_screen('invoice-edited')
        preview_fixed_paper(letter=True)
        expect(page.locator('.document-paper')).to_contain_text('322,54')
        check_screen('invoice-preview')
        text = download()
        assert 'Только в счёте' in text and '322,54' in text and 'Дополнительная услуга' in text
        assert 'Изменённая услуга' in text
        expect(confirm).not_to_be_checked()
        button('Договор').click()
        expect(field('Паспорт')).to_have_value('')
        expect(page.locator('.document-paper')).to_contain_text('Клиент Тестовый')
        field('Паспорт').fill(PERSONAL[0])
        button('Сменить клиента').click()
        button('Добавить клиента').click()
        page.get_by_role('combobox', name='Тип клиента').select_option('company')
        field('Название организации').fill('Учебный заказчик')
        field('УНП клиента').fill('000000009')
        field('Юридический адрес клиента').fill('Переулок, 12')
        field('Представитель в родительном падеже').fill('директора Образца')
        field('Основание полномочий').fill('Устава')
        field('Фамилия и инициалы для подписи').fill('Образец А. Б.')
        button('Сохранить профиль').click()
        bank = field('Банковские реквизиты клиента')
        expect(bank).to_have_value('')
        bank.fill(PERSONAL[2])
        button('Обзор').click()
        expect(bank).to_have_count(0)
        button('Документы').click()
        expect(bank).to_have_value('')
        bank.fill(PERSONAL[2])
        text = download()
        assert 'автоматически продлевается' in text and PERSONAL[2] in text and PERSONAL[0] not in text
        expect(bank).to_have_value('')
        bank.fill(PERSONAL[2])
        button('Изменить профиль').click()
        field('Почтовый адрес').fill('Ящик 15')
        button('Сохранить профиль').click()
        expect(bank).to_have_value('')
        page.reload()
        button('Документы').click()
        field('Поиск клиента').fill('000000009')
        page.get_by_role('button', name='Учебный заказчик').click()
        expect(bank).to_have_value('')
        page.set_viewport_size({'width': 360, 'height': 900})
        check_screen('company-mobile')
        preview_fixed_paper()
        button('Заказ-наряд').click()
        expect(field('VIN или номер кузова')).to_have_value(visit['vin'])
        expect(field('Работа 1')).to_have_value(works[0]['work_name'])
        expect(field('Работа 2')).to_have_count(0)
        button('Добавить материал мастерской').click()
        field('Наименование · Материалы мастерской 1').fill('Плёнка')
        field('Ед. изм. · Материалы мастерской 1').fill('м')
        field('Цена, BYN · Материалы мастерской 1').fill('10,03')
        field('Стоимость, BYN').fill('300')
        expect(page.locator('.doc-page text[data-doc-jump="works.0.price"]')).to_have_attribute('data-origin', 'manual')
        field('Пробег, км').fill('65000')
        field('Контроль качества, комплектности и технического состояния проведён').check()
        save()
        button('Обзор').click()
        button('Документы').click()
        expect(field('Пробег, км')).to_have_value('65000')
        expect(field('Контроль качества, комплектности и технического состояния проведён')).not_to_be_checked()
        expect(field('Наименование · Материалы мастерской 1')).to_have_value('Плёнка')
        confirm.check()
        check_screen('work-order-mobile')
        preview_fixed_paper()
        expect(page.locator('.document-paper')).to_contain_text('310,03')
        check_screen('work-preview-mobile')
        text = download(True)
        assert visit['vin'] in text and 'Плёнка' in text and '310.03' in text and 'тонировка' not in text.lower()
        assert all(s not in text for s in PERSONAL)
        expect(confirm).not_to_be_checked()
        button('Редактировать').click()
        field('Работа 1').fill('Сохранить при обновлении')
        confirm.check()
        current_price += 1
        button('Скачать Excel').click()
        expect(page.get_by_role('alert')).to_contain_text('изменились')
        button('Обновить данные').click()
        button('Оставить правки').click()
        expect(field('Работа 1')).to_have_value('Сохранить при обновлении')
        expect(confirm).not_to_be_checked()
        expect(page.get_by_role('region', name='Сверка с заказом')).to_contain_text('-50,01')
        save()
        page.goto(base + '/index.html#orders/custom-' + custom['id'])
        button('Документы').click()
        page.get_by_role('button', name='Клиент Тестовый').click()
        button('Счёт-фактура').click()
        expect(field('Номер счёта')).to_have_value('')
        field('Номер счёта').fill('22/12')
        save()
        text = download()
        assert 'Полировка' in text and '90,10' in text and 'NEW-WORKSHOP-ACCOUNT' in text
        button('Договор').click()
        expect(page.locator('.document-paper')).to_contain_text('согласованные работы по заявке')
        button('Изменить профиль').click()
        page.once('dialog', lambda dialog: dialog.accept())
        button('Удалить профиль').click()
        expect(page.get_by_role('button', name='Клиент Тестовый')).to_have_count(0)
        page.get_by_role('button', name='Учебный заказчик').click()
        button('Договор').click()
        bank.fill(PERSONAL[2])
        denied_method = 'garage_document_directory'
        button('Скачать Word').click()
        expect(page.get_by_role('alert')).to_contain_text('Доступ к справочнику закрыт')
        expect(bank).to_have_count(0)
        expect(page.get_by_text('Учебный заказчик')).to_have_count(0)
        expect(button('Сменить клиента')).to_have_count(0)
        denied_method = None
        button('Повторить загрузку').click()
        page.get_by_role('button', name='Учебный заказчик').click()
        expect(bank).to_have_value('')
        button('Изменить профиль').click()
        denied_method = 'garage_save_document_client'
        button('Сохранить профиль').click()
        expect(page.get_by_role('alert')).to_contain_text('Доступ к справочнику закрыт')
        expect(field('Название организации')).to_have_count(0)
        denied_method = None
        button('Повторить загрузку').click()
        page.get_by_role('button', name='Учебный заказчик').click()
        bank.fill(PERSONAL[2])
        assert all(s not in json.dumps(sent) for s in PERSONAL)
        assert not any(name.startswith('garage_act_') or name.startswith('garage_save_') and 'document_' not in name
                       for name, args in sent)
        storage = page.evaluate('JSON.stringify({local: {...localStorage}, session: {...sessionStorage}, cookie: document.cookie})')
        assert all(s not in storage and s not in page.url for s in PERSONAL + ['NEW-WORKSHOP-ACCOUNT', 'Учебный заказчик'])
        page.evaluate("window.__garageAuth.switchMechanic('22222222-2222-4222-8222-222222222222')")
        expect(page.get_by_role('navigation', name='Кабинет механика')).to_be_visible()
        expect(bank).to_have_count(0)
        expect(button('Документы')).to_have_count(0)
        assert not errors and not requests, (errors, requests)
    finally:
        context.close()


def exercise_directory_database(db, directory, chromium, owner):
    """Repeat the order-card sequence with the profile RPCs backed by temporary PostgreSQL."""
    import runpy
    from playwright.sync_api import sync_playwright
    fixtures = runpy.run_path(str(Path(__file__).with_name('browser-owner-editing.py')))
    smoke = fixtures['smoke']
    existing_clients = {row['id']: row for row in db.rpc(owner, 'garage_document_directory')['clients']}
    db.sql("""
        insert into public.garage_orders(id,vehicle,vehicle_group_code,source,status,created_by)
          values('aaaaaaaa-aaaa-4aaa-8aaa-000000000080','Document fixture','VG02','owner','published',:'owner');
        insert into garage_custom.orders(id,owner_id,vehicle,visit_date,status,payments,allocations)
          values('cccccccc-cccc-4ccc-8ccc-000000000080',:'owner','Custom document fixture',current_date,'closed','[]','[]');
    """, {'owner':owner})
    server, base = smoke.serve(directory.resolve())
    try:
        with sync_playwright() as pw:
            browser = pw.chromium.launch(executable_path=chromium, headless=True)
            exercise_service_documents(browser, base, smoke, fixtures['order'], fixtures['task'],
                                       directory_rpc=lambda method, args: db.transport(owner, method, args))
            browser.close()
        saved = db.rpc(owner, 'garage_document_directory')
        clients = {row['id']: row for row in saved['clients']}
        assert {client_id: clients.get(client_id) for client_id in existing_clients} == existing_clients
        created_clients = [row for client_id, row in clients.items() if client_id not in existing_clients]
        assert len(created_clients) == 1
        assert created_clients[0]['profile']['postal'] == 'Ящик 15'
        assert saved['workshop']['details']['account'] == 'NEW-WORKSHOP-ACCOUNT'
        assert not any(token in json.dumps(saved) for token in PERSONAL)
        exercise_locked_draft(db, owner, created_clients[0]['id'])
        print('Passed owner order downloads and private document directory against PostgreSQL.')
    finally:
        server.shutdown()


def exercise_locked_draft(db, owner, client_id):
    """Distinguish a rolled-back pricing lock from an actual conflicting edit."""
    import select
    import subprocess
    from uuid import uuid4

    order_id = 'aaaaaaaa-aaaa-4aaa-8aaa-000000000080'
    task_id = str(uuid4())
    db.sql("insert into public.garage_order_tasks(id,order_id,work_code,work_name) "
           "values(:'tid',:'oid','W01','Test task');", {'oid': order_id, 'tid': task_id})
    scope = dict(p_order_id=order_id, p_custom=False, p_id=client_id, p_kind='workOrder')
    editor = db.rpc(owner, 'garage_document_editor', **scope)
    assert editor['version'] > 0
    payload = {**editor['payload'], 'source': editor['source']}
    args = dict(**scope, p_expected_version=editor['version'], p_payload=payload)
    with subprocess.Popen(
        ['docker', '--host=unix:///var/run/docker.sock', 'exec', '-i', db.container, 'psql',
         '-XqAt', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', '-v', 'tid=' + task_id],
        env=db.environment, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
    ) as locker:
        try:
            locker.stdin.write("begin; select id from public.garage_order_tasks where id=:'tid' for update;\n")
            locker.stdin.flush()
            assert select.select([locker.stdout], [], [], 10)[0]
            assert locker.stdout.readline().strip() == task_id
            result = db.transport(owner, 'garage_save_document_draft', args)
            assert result['error']['code'] == '55P03', result['error']
        finally:
            locker.communicate("rollback;\n", timeout=10)
    assert db.rpc(owner, 'garage_save_document_draft', **args) == editor['version'] + 1
