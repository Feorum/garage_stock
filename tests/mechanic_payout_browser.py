"""Exercise the owner's recipient selection and the mechanic's personal statement."""
import asyncio
import re

from playwright.sync_api import expect

from finance_dialog_browser import open_finance_shortcut


def exercise_recipient_reload(browser, base, new_page, kind):
    """An old selection cannot authorize a new movement when the current list is unavailable."""
    order = {'id': 'visit', 'custom': False, 'number': 'G-12', 'vehicle': 'Тестовый заказ',
             'order_day': '2025-12-29', 'customer_kopeks': None}
    release = asyncio.Event()
    reads = 0
    saves = []

    async def rpc(name, args):
        nonlocal reads
        if name == 'garage_mechanic_accounts':
            reads += 1
            if reads == 2:
                await release.wait()
                return {'data': None, 'error': {'code': 'NETWORK', 'message': 'Test roster unavailable'}}
            return {'data': [{'id': 'old', 'name': 'Анна', 'active': reads == 1},
                             {'id': 'current', 'name': 'Борис', 'active': True}], 'error': None}
        if name == 'garage_add_cash_movement':
            saves.append(args)
            return {'data': args['p_request_id'], 'error': None}
        return {'data': {'garage_cash_entry_orders': [order], 'garage_owner_preferences': {}}.get(name, []),
                'error': None}

    context, page, errors, live = new_page(browser, {'legacyFinance': True}, {'width': 390, 'height': 844})
    try:
        page.expose_function('__garageRpcFixture', rpc)
        page.goto(base + '/index.html#cash-flow')
        page.get_by_role('button', name='Добавить движение').click()
        form = page.get_by_role('form', name='Добавить движение')
        movement = form.get_by_label('Вид движения')
        movement.select_option(value='mechanic')
        recipient = form.get_by_label('Учётная запись механика')
        recipient.select_option(value='old')
        movement.select_option(value='materials')
        expect(recipient).to_have_count(0)
        movement.select_option(value=kind)
        form.get_by_role('combobox', name='Заказ', exact=True).select_option(value='standard-visit')
        form.locator('input[type=date]').fill('2026-01-03')
        if kind == 'mechanic':
            form.get_by_label('Сумма, BYN').fill('9,53')
        submit = form.get_by_role('button', name=re.compile('^Сохранить (движение|отметку)$'))

        def assert_blocked():
            # A disabled required select is skipped by native form validation.
            form.dispatch_event('submit')
            assert not page.evaluate("__garageCalls.some(call => call.name === 'garage_add_cash_movement')")
            expect(submit).to_be_disabled()

        expect(recipient).to_be_disabled()
        assert_blocked()
        release.set()
        retry = form.get_by_role('button', name='Повторить загрузку')
        expect(retry).to_be_visible()
        assert_blocked()
        retry.click()
        expect(recipient.locator('option')).to_have_text(['Выберите получателя', 'Борис'])
        expect(recipient).to_have_value('')
        assert_blocked()
        recipient.select_option(value='current')
        submit.click()
        expect(form).to_have_count(0)
        assert len(saves) == 1 and saves[0]['p_mechanic_id'] == 'current' and saves[0]['p_kind'] == kind
        assert saves[0]['p_amount_kopeks'] == (953 if kind == 'mechanic' else 0)
        assert not errors and not live, (errors, live)
    finally:
        release.set()
        context.close()


def exercise_rejected_order_reload(browser, base, new_page):
    """Revising an explicitly rejected payment must require an order from the active results."""
    order = {'id': 'visit', 'custom': False, 'number': 'G-12', 'vehicle': 'Тестовый заказ',
             'order_day': '2025-12-29', 'customer_kopeks': None}
    saves = []
    reads = 0

    def rpc(name, args):
        nonlocal reads
        if name == 'garage_cash_entry_orders' and args['p_kind'] == 'contractor':
            reads += 1
            if reads == 2:
                return {'data': None, 'error': {'code': 'NETWORK', 'message': 'Test outage'}}
            return {'data': [{**order, 'custom': reads > 2}], 'error': None}
        if name == 'garage_add_cash_movement':
            saves.append(args)
            if len(saves) == 1:
                return {'data': None, 'error': {'code': '22023', 'message': 'Synthetic rejection'}}
            return {'data': args['p_request_id'], 'error': None}
        return {'data': {} if name == 'garage_owner_preferences' else [], 'error': None}

    context, page, errors, live = new_page(browser, {'legacyFinance': True}, {'width': 390, 'height': 844})
    try:
        page.expose_function('__garageRpcFixture', rpc)
        page.goto(base + '/index.html#cash-flow')
        page.get_by_role('button', name='Добавить движение').click()
        form = page.get_by_role('form', name='Добавить движение')
        form.get_by_label('Вид движения').select_option(value='contractor')
        orders = form.get_by_role('combobox', name='Заказ', exact=True)
        orders.select_option('standard-visit')
        form.get_by_label('Дата движения').fill('2026-01-03')
        form.get_by_label('Имя подрядчика').fill('Тестовый мастер')
        form.get_by_label('Сумма, BYN').fill('3,21')
        submit = form.get_by_role('button', name='Сохранить движение')
        submit.click()
        retry = form.get_by_role('button', name='Повторить поиск')
        expect(retry).to_be_visible()
        form.get_by_label('Имя подрядчика').fill('Исправленное имя')
        expect(orders).to_be_disabled()
        expect(submit).to_be_disabled()
        form.dispatch_event('submit')
        assert len(saves) == 1
        retry.click()
        expect(orders).to_be_enabled()
        expect(orders).to_have_value('')
        expect(submit).to_be_disabled()
        orders.select_option('custom-visit')
        submit.click()
        expect(form).to_have_count(0)
        assert len(saves) == 2 and saves[0]['p_request_id'] != saves[1]['p_request_id']
        assert not saves[0]['p_custom'] and saves[1]['p_custom'] and saves[1]['p_amount_kopeks'] == 321
        assert saves[1]['p_contractor'] == 'Исправленное имя'
        assert not errors and not live, (errors, live)
    finally:
        context.close()


def exercise_mechanic_payout(browser, base, new_page):
    order = {'id': 'visit', 'custom': True, 'number': None, 'vehicle': 'Тестовый заказ',
             'order_day': '2025-12-29', 'customer_kopeks': None}
    roster = [
        {'id': 'a', 'name': 'Анна', 'active': True, 'email': 'anna@example.invalid'},
        {'id': 'old', 'name': 'Борис', 'active': False},
        {'id': 'b', 'name': 'Борис', 'active': True},
        {'id': 'cccccccc-0000-4000-8000-000000000003', 'name': 'Анна', 'active': True},
    ]
    requests = []

    def owner_rpc(name, args):
        if name == 'garage_add_cash_movement':
            requests.append(args)
            if len(requests) == 1:
                return {'data': None, 'error': {'code': 'NETWORK', 'message': 'Lost reply after commit'}}
            if len(requests) == 2:
                return {'data': None, 'error': None}
            if len(requests) == 3:
                return {'data': 'other-command', 'error': None}
            return {'data': args['p_request_id'], 'error': None}
        if name == 'garage_cash_movements' and requests and args['p_month'][:7] == requests[0]['p_moved_on'][:7]:
            saved = requests[0]
            movement = {key: saved['p_' + key] for key in ('kind', 'method', 'order_id', 'custom', 'moved_on', 'amount_kopeks')}
            payout = {**movement, 'id': saved['p_request_id'], 'vehicle': order['vehicle'],
                      'order_available': True, 'payee': 'Анна', 'voided_at': None}
            if saved['p_kind'] == 'mechanic_unpaid':
                return {'data': [payout], 'error': None}
            voided = {**payout, 'id': 'cancelled', 'voided_at': '2026-01-03T11:00:00Z', 'void_reason': 'Исправлено'}
            return {'data': [payout, voided], 'error': None}
        replies = {'garage_cash_entry_orders': [order], 'garage_mechanic_accounts': roster,
                   'garage_owner_preferences': {}}
        return {'data': replies.get(name, []), 'error': None}

    context, page, errors, live = new_page(browser, {'legacyFinance': True, 'rpcDelays': {'garage_add_cash_movement': 550}})
    try:
        page.expose_function('__garageRpcFixture', owner_rpc)
        page.goto(base + '/index.html#orders')
        launcher = page.get_by_role('button', name='Поиск и действия', exact=True)
        dialog = page.locator('.workspace-menu')

        def cash_book():
            open_finance_shortcut(page)
            dialog.locator('[href="#cash-flow"]').click()
            expect(dialog).to_have_accessible_name('Движение денег')

        cash_book()
        page.get_by_role('button', name='Добавить движение').click()
        form = page.get_by_role('form', name='Добавить движение')
        form.get_by_label('Вид движения').select_option(label='Выплата механику')
        form.get_by_label('Дата движения').fill('2026-01-03')
        form.get_by_role('combobox', name='Заказ', exact=True).select_option(value='custom-visit')
        recipients = form.get_by_label('Учётная запись механика')
        expect(recipients.locator('option')).to_have_text([
            'Выберите получателя', 'Анна · anna@example.invalid', 'Борис', 'Анна · cccccccc'])
        expect(recipients).to_have_value('')
        expect(form.get_by_role('button', name='Сохранить движение')).to_be_disabled()
        recipients.select_option(label='Анна · anna@example.invalid')
        form.get_by_label('Сумма, BYN').fill('50,00')
        form.get_by_role('button', name='Сохранить движение').click()
        # Navigate away before the response, then after a lost reply. No new
        # operation may replace this one until we retry the original command.
        expect(form.get_by_label('Сумма, BYN')).to_be_disabled()
        dialog.get_by_role('button', name='Назад · Финансы').click()
        dialog.locator('[href="#cash-flow"]').click()
        for how in ('close', 'escape', 'back'):
            expect(form.get_by_text('Сохранение не подтверждено.', exact=False)).to_be_visible()
            expect(form.get_by_label('Сумма, BYN')).to_be_disabled()
            expect(form.get_by_label('Учётная запись механика')).to_have_value('a')
            expect(page.get_by_role('button', name='Добавить движение')).to_have_count(0)
            if how == 'close':
                dialog.get_by_role('button', name='Закрыть окно').click()
            elif how == 'escape':
                page.keyboard.press('Escape')
            else:
                page.go_back()
                expect(dialog).to_have_accessible_name('Финансы')
                page.go_back()
            expect(dialog).to_have_count(0)
            expect(page).to_have_url(base + '/index.html#orders')
            expect(launcher).to_be_focused()
            assert len(requests) == 1
            assert not page.evaluate('id => JSON.stringify([localStorage, sessionStorage, history.state]).includes(id)',
                                     requests[0]['p_request_id'])
            cash_book()
        expect(form.get_by_label('Сумма, BYN')).to_be_disabled()
        for count in (2, 3):
            form.get_by_role('button', name='Повторить сохранение').click()
            expect(form.get_by_role('button', name='Повторить сохранение')).to_be_enabled()
            expect(form.get_by_text('Сохранение не подтверждено.', exact=False)).to_be_visible()
            assert len(requests) == count
        form.get_by_role('button', name='Повторить сохранение').click()
        expect(page.get_by_label('Месяц движения')).to_have_value('2026-01')
        expect(page.get_by_text('Запись отменена. Исправлено')).to_be_visible()
        expect(page.locator('.cash-totals dd')).to_have_text([
            re.compile(r'^0,00\s+BYN$'), re.compile(r'^50,00\s+BYN$'), re.compile(r'^-50,00\s+BYN$')])
        assert len(requests) == 4 and all(ticket == requests[0] for ticket in requests)
        dialog.get_by_role('button', name='Закрыть окно').click()
        expect(dialog).to_have_count(0)
        page.goto(base + '/index.html#cash-flow')
        page.get_by_label('Месяц движения').fill('2026-01')
        page.get_by_role('button', name='Отменить запись').click()
        reason = page.get_by_label('Причина отмены')
        reason.fill('Проверить дату')
        page.get_by_role('navigation', name='Кабинет владельца').get_by_role('link', name='Настройки').click()
        dialog.get_by_role('button', name='Закрыть окно').click()
        expect(dialog).to_have_count(0)
        expect(reason).to_have_value('Проверить дату')
        expect(page.get_by_label('Месяц движения')).to_have_value('2026-01')
        saved = requests[0]
        assert saved['p_request_id'] and saved['p_kind'] == 'mechanic' and saved['p_mechanic_id'] == 'a'
        assert saved['p_order_id'] == order['id'] and saved['p_custom'] is True
        assert saved['p_amount_kopeks'] == 5000 and saved['p_moved_on'] == '2026-01-03' and saved['p_method'] == 'cash'

        # Start a separate request for the namesake. The marker has no cash amount.
        requests.clear()
        page.get_by_role('button', name='Добавить движение').click()
        form.get_by_label('Вид движения').select_option(label='Выплата ожидается')
        form.get_by_label('Дата отметки').fill('2025-12-29')
        form.get_by_role('combobox', name='Заказ', exact=True).select_option(value='custom-visit')
        recipients.select_option(label='Анна · cccccccc')
        expect(form.get_by_label('Сумма, BYN')).to_have_count(0)
        form.get_by_role('button', name='Сохранить отметку').click()
        expect(recipients).to_be_disabled()
        for count in (2, 3):
            form.get_by_role('button', name='Повторить сохранение').click()
            expect(form.get_by_role('button', name='Повторить сохранение')).to_be_enabled()
            expect(form.get_by_text('Сохранение не подтверждено.', exact=False)).to_be_visible()
            assert len(requests) == count
        form.get_by_role('button', name='Повторить сохранение').click()
        expect(page.get_by_text('Отметка сохранена.', exact=True)).to_have_count(1)
        expect(page.get_by_role('article', name='Выплата ожидается')).to_be_visible()
        expect(page.locator('.cash-totals dd')).to_have_text([re.compile(r'^0,00\s+BYN$')] * 3)
        assert len(requests) == 4 and all(ticket == requests[0] for ticket in requests)
        marker = requests[0]
        assert marker['p_request_id'] and marker['p_request_id'] != saved['p_request_id']
        assert marker['p_kind'] == 'mechanic_unpaid' and marker['p_mechanic_id'] == roster[-1]['id']
        assert marker['p_order_id'] == order['id'] and marker['p_custom'] is True
        assert marker['p_moved_on'] == '2025-12-29' and marker['p_method'] == 'none' and marker['p_amount_kopeks'] == 0
        assert not errors and not live, (errors, live)
    finally:
        context.close()

    # Only the recipient's projection crosses into the second browser session.
    visit = {'order_id': saved['p_order_id'], 'custom': saved['p_custom'], 'vehicle': order['vehicle'],
             'colour': 'Синий', 'vin_suffix': '8021', 'closed_on': '2025-12-30'}
    other = {**visit, 'custom': False, 'vehicle': 'Другой заказ'}
    statement = {
        'accruals': [{**visit, 'accrued_kopeks': 8650}, {**other, 'accrued_kopeks': None},
                     {**visit, 'order_id': 'zero', 'vehicle': 'Без отметки', 'accrued_kopeks': 0},
                     {**visit, 'order_id': 'legacy', 'closed_on': None, 'vehicle': 'Старый визит', 'accrued_kopeks': 4500},
                     {**visit, 'order_id': 'complete', 'vehicle': 'Полная выдача', 'accrued_kopeks': 5000}],
        'payouts': [{**visit, 'paid_on': saved['p_moved_on'], 'amount_kopeks': 3000},
                    {**visit, 'paid_on': '2026-01-04', 'amount_kopeks': 2000},
                    {**visit, 'order_id': 'complete', 'paid_on': '2025-12-30', 'amount_kopeks': 5000}],
        'unpaid': [{**visit, 'marked_on': '2025-12-29'}, {**other, 'marked_on': '2025-12-30'}],
    }

    reads = []
    release_previous = asyncio.Event()
    entered_previous = asyncio.Event()
    block_next = False
    next_account = False

    async def mechanic_rpc(name, args):
        nonlocal block_next, next_account
        reads.append((name, args))
        if name != 'garage_my_statement':
            return {'data': [], 'error': None}
        if block_next:
            block_next = False
            next_account = True
            entered_previous.set()
            await release_previous.wait()
            return {'data': statement, 'error': None}
        if next_account:
            return {'data': {'accruals': [], 'unpaid': [], 'payouts': []}, 'error': None}
        return {'data': statement, 'error': None}

    async def wait_for_previous():
        await asyncio.wait_for(entered_previous.wait(), timeout=3)

    profile = {'userId': 'a', 'profile': {'name': 'Анна', 'role': 'mechanic'}}
    context, page, errors, live = new_page(browser, profile, {'width': 320, 'height': 844})
    try:
        page.expose_function('__garageRpcFixture', mechanic_rpc)
        page.expose_function('__garagePreviousStatementEntered', wait_for_previous)
        page.goto(base + '/index.html#my-work')
        expect(page.get_by_text('Заказов пока нет.', exact=True)).to_be_visible()
        page.get_by_role('link', name='История', exact=True).focus()
        page.keyboard.press('Tab')
        expect(page.get_by_role('link', name='Мои выплаты')).to_be_focused()
        page.keyboard.press('Enter')
        expect(page).to_have_url(base + '/index.html#my-pay')
        expect(page.get_by_role('link', name='Мои выплаты')).to_have_attribute('aria-current', 'page')
        month = page.get_by_label('Месяц выплат')
        month.fill('2025-12')
        cards = page.get_by_role('article')
        paid = cards.filter(has_text=visit['vehicle'])
        expect(paid).to_contain_text('86,50')
        expect(paid).to_contain_text('50,00')
        expect(paid.locator('.statement-balance')).to_contain_text('36,50')
        expect(paid).to_contain_text('Частично')
        expect(paid).to_contain_text('VIN …8021')
        expect(paid).to_contain_text('30.12.2025')
        paid.locator('summary').click()
        expect(paid.get_by_role('listitem').first).to_contain_text('04.01.2026')
        expect(paid.get_by_role('listitem').first).to_contain_text('20,00')
        expect(paid.get_by_role('listitem').nth(1)).to_contain_text('03.01.2026')
        expect(paid.get_by_role('listitem').nth(1)).to_contain_text('30,00')
        pending = cards.filter(has_text=other['vehicle'])
        expect(pending).to_contain_text('Сумма уточняется')
        expect(pending).to_contain_text('Выплата ожидается')
        expect(pending).not_to_contain_text('Остаток')
        unmarked = cards.filter(has_text='Без отметки')
        expect(unmarked.locator('.statement-status')).to_have_text('Нет отметки')
        expect(unmarked).to_contain_text('0,00')
        expect(cards.filter(has_text='Полная выдача').locator('.statement-status')).to_have_text('Выплачено')
        expect(page.locator('.statement-totals')).to_contain_text('Уточняется')
        expect(page.get_by_role('button', name='Заказы 4', exact=True)).to_be_visible()
        expect(page.get_by_role('button', name='Выплаты 1', exact=True)).to_be_visible()
        page.get_by_text('Заказы без даты закрытия · 1', exact=True).click()
        expect(cards.filter(has_text='Старый визит')).to_be_visible()
        page.get_by_role('button', name='Скрыть суммы').click()
        expect(paid.get_by_role('listitem').first).not_to_contain_text('20,00')
        expect(page.locator('.statement-money').filter(has_text=re.compile(r'\d,\d{2}'))).to_have_count(0)
        page.get_by_role('button', name='Следующий месяц').click()
        expect(month).to_have_value('2026-01')
        expect(page.get_by_role('button', name='Заказы 0', exact=True)).to_be_visible()
        expect(page.get_by_role('button', name='Выплаты 2', exact=True)).to_be_visible()
        page.get_by_role('button', name='Выплаты 2', exact=True).click()
        payouts = page.locator('.statement-payout-list > li')
        expect(payouts).to_have_count(2)
        expect(payouts.first).to_contain_text('04.01.2026')
        expect(payouts.first).to_contain_text('30.12.2025')
        expect(payouts.first).not_to_contain_text('20,00')
        page.get_by_role('button', name='Показать суммы').click()
        expect(payouts.first).to_contain_text('20,00')
        expect(page.locator('.statement-totals')).to_contain_text('50,00')
        for width in (320, 390, 430):
            page.set_viewport_size({'width': width, 'height': 844})
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
        page.reload()
        month.fill('2026-01')
        page.get_by_role('button', name='Выплаты 2', exact=True).click()
        expect(payouts.first).to_contain_text('20,00')

        # Retain a previous account's response in flight during an SDK account switch.
        block_next = True
        page.get_by_role('button', name='Обновить выплаты').click()
        page.evaluate('() => __garagePreviousStatementEntered()')
        page.evaluate("""() => {
            __garageTest.switchDuringProfile = { id: 'b', profile: { name: 'Борис', role: 'mechanic' } };
            __garageAuth.refresh();
        }""")
        expect(page.locator('.account-menu > summary')).to_contain_text('Борис')
        release_previous.set()
        expect(page.get_by_role('button', name='Заказы 0', exact=True)).to_be_visible()
        expect(page.locator('.personal-statement')).not_to_contain_text(visit['vehicle'])
        expect(page.locator('.personal-statement')).not_to_contain_text('86,50')

        assert all((name in ('garage_list_orders', 'garage_my_statement') and not args)
                   or (name == 'garage_mechanic_week' and set(args) == {'p_start'}) for name, args in reads)
        assert not errors and not live, (errors, live)
    finally:
        release_previous.set()
        context.close()
