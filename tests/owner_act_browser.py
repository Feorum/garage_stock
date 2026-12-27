"""Exercise the complete Word download and numbering controls with synthetic private records."""
import base64
from io import BytesIO
from pathlib import Path
from zipfile import ZipFile
from xml.etree import ElementTree as ET

from playwright.sync_api import expect


def exercise_owner_act(browser, base, smoke, make_order, make_task):
    with BytesIO() as buf:
        with ZipFile(buf, 'w') as doc:
            doc.write(Path(__file__).parent / 'fixtures' / 'act-template.xml', 'word/document.xml')
        raw = buf.getvalue()
    chunks = [base64.b64encode(raw[i:i + 60]).decode('ascii') for i in range(0, len(raw), 60)]
    tasks = [make_task('W19', 'completed', 1), make_task('W09', 'completed', 2), make_task('W01', 'cancelled', 3)]
    tasks[0]['work_name'] = 'Тонировка задней полусферы (5%,15%)'
    tint_name = 'Тонировка задней полусферы · 15%'
    order = {**make_order(168, tasks=tasks), 'status': 'closed', 'vin': '', 'vehicle': 'S50'}
    second = {**make_order(169, 2, tasks=tasks), 'status': 'closed'}
    opened = make_order(170, 3)
    prices = [1251, 0]
    commercial = None
    listed = [48000, 32000]
    records, writes = {}, []
    seq = 0
    fail = 'template'
    issued_amounts = None  # The old test database has no payment register RPC.

    def rpc(name, args):
        nonlocal fail, seq, commercial
        order_id = args.get('p_order_id')
        if name == 'garage_list_orders':
            value = [order, second, opened]
        elif name == 'garage_owner_preferences':
            value = {}
        elif name == 'garage_order_financials':
            value = {'status': 'priced', 'tasks': [
                {'task_id': t['id'], 'effective_kopeks': p, 'private_version': 0}
                for t, p in zip(tasks, prices)
            ]}
            if commercial is not None:
                value['commercial'] = commercial
                value['effective_total_kopeks'] = sum(prices)
                for row, amount in zip(value['tasks'], listed):
                    row['listed_kopeks'] = amount
        elif name == 'garage_save_commercial':
            assert args == {'p_order_id': second['id'], 'p_expected_version': 0,
                            'p_agreed_total_kopeks': 75000, 'p_basis': 'agreed'}
            commercial.update(agreed_total_kopeks=75000, basis='agreed', version=1,
                              basis_total_kopeks=75000, internal_total_kopeks=60000)
            prices[:] = [45000, 30000]
            value = 1
        elif name == 'garage_act_get':
            value = records.get(order_id, {
                'number': None, 'suggested_number': f'{seq + 1}/11' if seq else None,
                'customer_name': 'Тестовый заказчик', 'contractor_name': 'Тестовая мастерская',
                'contract_number': 'D-17', 'contract_date': '2026-11-01', 'act_date': '2026-11-22',
                'version': 0, 'vin': '' if order_id == order['id'] else second['vin'],
            })
        elif name == 'garage_act_payments':
            if issued_amounts is None:
                return {'error': {'code': 'PGRST202', 'message': 'Synthetic old database'}, 'data': None}
            value = [{'order_id': key, 'number': records[key]['number'], 'amount_kopeks': frozen,
                      'version': 0, 'channel': 'unknown', 'status': 'unknown'}
                     for key, frozen in issued_amounts.items()]
        elif name == 'garage_act_template':
            if fail == 'template':
                fail = ''
                value = ['invalid!']
            else:
                value = chunks
        elif name == 'garage_act_save':
            writes.append(args.copy())
            current_order = order if order_id == order['id'] else second
            if fail == 'price':
                # Another Owner changed an agreed price after this file was generated.
                prices[0] = 1252
                fail = ''
            expected = {t['id']: p for t, p in zip(tasks, prices)}
            recorded = records.get(order_id, {})
            mode = recorded.get('act_format', 'grouped')
            expected = {'mode': mode, 'quote': recorded.get('pricing_snapshot') or {
                'agreed_total_kopeks': commercial['agreed_total_kopeks'] if commercial else None,
                'allocated': expected,
                'listed': {t['id']: p for t, p in zip(tasks, listed if commercial else prices)},
            }}
            fields = ('number', 'contract_number', 'contract_date', 'act_date', 'vin')
            replay = recorded and all(recorded[field] == args['p_' + field] for field in fields)
            if (args['p_expected_amounts'] != expected or args['p_expected_order_version'] != current_order['version']
                    or (not replay and args['p_expected_version'] != recorded.get('version', 0))):
                return {'error': {'code': '40001', 'message': 'Synthetic changed order or prices'}, 'data': None}
            if fail == 'number':
                seq += 1
                fail = ''
                return {'error': {'code': '23505', 'message': 'Synthetic duplicate'}, 'data': None}
            if order_id in records:
                assert recorded['number'] == args['p_number']
                revised = {field: args['p_' + field] for field in ('contract_number', 'contract_date', 'act_date', 'vin')}
                if any(recorded[field] != value for field, value in revised.items()):
                    recorded.update(revised, version=recorded['version'] + 1)
            else:
                seq = int(args['p_number'].split('/')[0])
                value = {key[2:]: v for key, v in args.items() if key not in ('p_order_id', 'p_expected_version')}
                records[order_id] = {**value, 'suggested_number': None, 'version': 1,
                    'customer_name': 'Тестовый заказчик', 'contractor_name': 'Тестовая мастерская'}
            records[order_id].update(pricing_snapshot=expected['quote'], act_format=mode)
            value = records[order_id]
            if fail == 'receipt':
                fail = ''
                return {'error': {'message': 'Synthetic lost response'}, 'data': None}
        else:
            value = [] if name != 'garage_owner_gift_offer' else None
        return {'data': value, 'error': None}

    ctx, page, errors, requests = smoke.new_page(browser, {}, {'width': 320, 'height': 900})
    try:
        page.expose_function('__garageRpcFixture', rpc)
        documents = page.get_by_role('button', name='Документы', exact=True)
        form = page.get_by_role('form', name='Акт выполненных работ', exact=True)
        submit = page.get_by_role('button', name='Скачать Word', exact=True)
        number = page.get_by_label('Номер акта', exact=True)
        act_date = page.get_by_label('Дата акта', exact=True)
        def open_panel(row):
            page.goto(f'{base}/index.html#orders/{row["id"]}')
            documents.click()
            expect(form).to_be_visible()
        def exported_text(hold_receipt=False):
            if hold_receipt:
                page.evaluate('''() => {
                    const rpc = window.__garageRpcFixture;
                    window.__garageRpcFixture = async (name, args) => {
                      const reply = await rpc(name, args);
                      if (name === 'garage_act_save') {
                        window.__garageRpcFixture = rpc;
                        await new Promise(resolve => { window.releaseActReceipt = resolve; });
                      }
                      return reply;
                    };
                }''')
            with page.expect_download() as info:
                submit.click()
                if hold_receipt:
                    page.wait_for_function('typeof window.releaseActReceipt === "function"')
                    page.get_by_role('button', name='Договор', exact=True).click()
                    expect(form).to_be_visible()
                    page.evaluate('window.releaseActReceipt()')
            assert info.value.suggested_filename.endswith('.docx')
            with ZipFile(info.value.path()) as doc:
                return ''.join(ET.fromstring(doc.read('word/document.xml')).itertext())

        page.goto(f'{base}/index.html#orders/{opened["id"]}')
        expect(page.get_by_role('heading', name=opened['vehicle'])).to_be_visible()
        documents.click()
        expect(page.get_by_role('button', name='Договор', exact=True)).to_be_visible()
        expect(page.get_by_role('button', name='Акт', exact=True)).to_have_count(0)
        expect(form).to_have_count(0)
        assert not writes
        open_panel(order)
        expect(number).to_have_value('')
        number.fill('46')
        form.get_by_role('button', name='Закрыть', exact=True).click()
        expect(form).to_have_count(0)
        expect(page.get_by_role('button', name='Обзор', exact=True)).to_be_focused()
        assert not writes
        documents.click()
        expect(number).to_have_value('')
        number.fill('47')
        page.get_by_label('VIN для акта').fill('SYNTH000000000001')
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1')
        submit.click()
        expect(page.get_by_role('alert')).to_contain_text('Не удалось сформировать')
        assert not writes
        fail = 'price'
        submit.click()
        expect(page.get_by_role('alert')).to_contain_text('Проверьте обновлённые работы')
        expect(page.locator('.act-form')).to_contain_text('12,52')
        expect(number).to_have_value('47')
        expect(page.get_by_label('VIN для акта')).to_have_value('SYNTH000000000001')
        assert not records
        fail = 'receipt'
        submit.click()
        expect(page.get_by_role('alert')).to_contain_text('Сохранение реквизитов не подтверждено')
        first = exported_text(hold_receipt=True)
        assert 'BELGEE S50' in first
        assert '47/11' in first and '12 (двенадцать)' in first
        assert first.index('1. ' + tasks[1]['work_name'] + ' – 0,00 BYN') < first.index('2. ' + tint_name + ' – 12,52 BYN')
        assert '(5%,15%)' not in first and first.count('15%') == 1 and tasks[2]['work_name'] not in first
        expect(form).to_have_count(0)
        documents.click()
        expect(page.get_by_role('heading', name='Акт № 47/11')).to_be_visible()
        expect(page.get_by_role('link', name='Показать в отчёте')).to_have_attribute('href', '#reports?visit=' + order['id'])
        page.get_by_role('button', name='Реквизиты', exact=True).click()
        expect(number).to_have_value('47/11')
        expect(number).to_have_attribute('readonly', '')
        expect(page.get_by_label('VIN для акта')).to_have_value('SYNTH000000000001')
        act_date.fill('2026-12-01')
        expect(submit).to_be_disabled()
        act_date.fill('2026-11-22')
        assert exported_text() == first
        page.set_viewport_size({'width': 1440, 'height': 900})
        open_panel(second)
        expect(number).to_have_value('48')
        act_date.fill('2026-12-02')
        expect(page.locator('.act-serial')).to_contain_text('/12')
        fail = 'number'
        submit.click()
        expect(number).to_have_value('49')
        expect(act_date).to_have_value('2026-12-02')
        expect(page.get_by_role('alert')).to_contain_text('номер уже занят')
        assert '49/12' in exported_text()
        del records[second['id']]
        prices[1] = None
        page.reload()
        documents.click()
        expect(page.get_by_role('alert')).to_contain_text(tasks[1]['work_name'])
        expect(submit).to_be_disabled()
        assert [w['p_number'] for w in writes] == ['47/11', '47/11', '47/11', '47/11', '48/12', '49/12']
        commercial = dict(agreed_total_kopeks=None, basis='catalogue', version=0, catalogue_total_kopeks=80000,
                          basis_total_kopeks=80000, internal_total_kopeks=64000)
        prices[:] = listed
        page.set_viewport_size({'width': 360, 'height': 900})
        page.reload()
        page.get_by_role('button', name='Цены', exact=True).click()
        page.get_by_role('button', name='Изменить договорную сумму заказа').click()
        page.get_by_label('Договорная сумма за заказ, BYN').fill('750')
        page.get_by_label('От какой суммы считать 80%').select_option('agreed')
        page.get_by_role('button', name='Сохранить условия').click()
        expect(page.get_by_role('complementary', name='Сводка стоимости').locator('[data-price-kind=effective]')).to_contain_text('750,00')
        # A known total cannot cover a one-kopek discrepancy in a new grouped act.
        prices[0] += 1
        page.reload()
        documents.click()
        expect(form.get_by_role('alert')).to_contain_text('не совпадают с итогом заказа')
        expect(submit).to_be_disabled()
        prices[0] -= 1
        page.reload()
        documents.click()
        preview = page.get_by_role('list', name='Работы в акте')
        expect(preview).to_contain_text('300,00')
        expect(preview).to_contain_text('450,00')
        expect(preview).to_contain_text(tint_name)
        text = exported_text()
        assert tasks[1]['work_name'] + ' – 300,00 BYN' in text
        assert tint_name + ' – 450,00 BYN' in text and '750 (семьсот пятьдесят)' in text
        assert '(5%,15%)' not in text and text.count('15%') == 1 and 'Скидка' not in text
        prices[:] = [47000, 28000]
        # A late completion changes the closed order, but cannot add a line to this issued act.
        extra = make_task('W01', 'completed', 4)
        second['tasks'] = [*tasks, extra]
        second['version'] += 1
        records[second['id']]['version'] = 2
        page.reload()
        documents.click()
        expect(preview).to_contain_text('300,00')
        expect(preview).not_to_contain_text(extra['work_name'])
        assert exported_text() == text
        records[second['id']].update(act_format='names', version=1)
        documents.click()
        legacy = exported_text()
        assert '750 (семьсот пятьдесят)' in legacy and 'BYN' not in legacy
        # The snapshot of a non-grouped revision may have been created on a late reprint.
        # The backfilled register truthfully returns a row with an unknown issue amount.
        amount = form.locator('.act-preview-total strong')
        records[second['id']]['version'] = 2
        issued_amounts = {second['id']: None}
        previous_writes = len(writes)
        page.evaluate("""() => {
            const rpc = window.__garageRpcFixture;
            let release;
            const gate = new Promise(resolve => { release = resolve; });
            window.__garageRpcFixture = async (name, args) => {
                if (name === 'garage_act_payments') await gate;
                return rpc(name, args);
            };
            window.__releaseActRegister = release;
        }""")
        documents.click()
        expect(amount).to_have_text('Проверяем…')
        expect(submit).to_be_disabled()
        page.evaluate('window.__releaseActRegister()')
        expect(amount).to_have_text('Неизвестна')
        expect(page.get_by_text('Не удалось подтвердить сумму при выдаче. Скачивание Word недоступно.')).to_be_visible()
        expect(form.get_by_role('heading', name='Акт № 50/11')).to_be_visible()
        form.evaluate('(element) => element.requestSubmit()')
        assert len(writes) == previous_writes
        form.get_by_role('button', name='Закрыть', exact=True).click()

        issued_amounts = None
        documents.click()
        expect(amount).to_have_text('Недоступна')
        expect(submit).to_be_disabled()
        form.get_by_role('button', name='Закрыть', exact=True).click()

        # With register evidence, the legacy snapshot is safe only when its total matches.
        issued_amounts = {second['id']: 74000}
        documents.click()
        expect(amount).to_have_text('740,00 BYN')
        expect(submit).to_be_disabled()
        form.get_by_role('button', name='Закрыть', exact=True).click()

        issued_amounts[second['id']] = 75000
        documents.click()
        expect(amount).to_have_text('750,00 BYN')
        page.get_by_role('button', name='Реквизиты', exact=True).click()
        expect(number).to_have_attribute('readonly', '')
        page.get_by_label('Номер договора', exact=True).fill('D-18')
        assert '750 (семьсот пятьдесят)' in exported_text()
        assert writes[-1]['p_expected_version'] == 2 and records[second['id']]['contract_number'] == 'D-18'
        assert records[second['id']]['number'] == '50/11'
        assert records[second['id']]['pricing_snapshot']['agreed_total_kopeks'] == 75000

        # Even a coincidentally matching live total is insufficient to reconstruct an old act.
        del records[second['id']]['pricing_snapshot']
        documents.click()
        expect(amount).to_have_text('750,00 BYN')
        expect(page.get_by_text('Не удалось сверить сохранённые цены с суммой при выдаче. Скачивание Word недоступно.')).to_be_visible()
        expect(submit).to_be_disabled()
        assert not errors and not requests, (errors, requests)
    finally:
        ctx.close()
    ctx, page, errors, requests = smoke.new_page(browser, {'profile': {'name': 'Механик', 'role': 'mechanic'}})
    try:
        page.goto(f'{base}/index.html#orders/{order["id"]}')
        expect(page.get_by_role('navigation', name='Кабинет механика')).to_be_visible()
        expect(page.get_by_role('button', name='Документы', exact=True)).to_have_count(0)
        expect(page.get_by_role('button', name='Скачать Word', exact=True)).to_have_count(0)
        assert not page.evaluate("(__garageCalls || []).some(c => c.name?.startsWith('garage_act_') || c.name?.includes('document_'))")
        assert not errors and not requests, (errors, requests)
    finally:
        ctx.close()
