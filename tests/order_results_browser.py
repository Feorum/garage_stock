"""Owner result editor and month report with a synthetic lost reply."""
from playwright.sync_api import expect


def exercise_order_results(browser, base, smoke):
    custom = {'order_id': 'visit', 'custom': True, 'vehicle': 'Тестовое купе', 'order_number': None, 'archived': False}
    terms = {'version': 4, 'tint_payee': 'Мастер', 'tint_kopeks': 1250,
             'geely_film_kopeks': 1000, 'custom_film_kopeks': 125}
    reference = {'work_date': '2026-03-31', 'revenue_kopeks': 10000, 'issued_act': False, 'film_kopeks': None,
                 'labor_kopeks': 900, 'separate_custom_amounts': True}
    requests = []
    saved = None

    def rpc(name, args):
        nonlocal saved
        if name == 'garage_order_result_choices':
            data = [custom]
        elif name == 'garage_order_result_terms':
            data = terms
        elif name == 'garage_save_order_result_terms':
            assert args['p_expected_version'] == terms['version']
            terms.update(**args['p_terms'], version=terms['version'] + 1)
            data = terms
        elif name == 'garage_order_result':
            data = {'saved': saved, 'reference': reference}
        elif name == 'garage_save_order_result':
            requests.append(args)
            data = saved = {**args['p_result'], 'version': 1, 'tint_payee': 'Мастер', 'tint_kopeks': 1250,
                            'total_labor_kopeks': 1250, 'after_consumables_kopeks': 9850, 'result_kopeks': None}
            if len(requests) == 1:
                return {'data': None, 'error': {'code': 'NETWORK', 'message': 'Lost response after commit'}}
        elif name == 'garage_order_results' and args['p_month'] == '2026-03-01' and saved:
            data = [{**custom, **saved}]
        elif name == 'garage_owner_preferences':
            data = {}
        else:
            data = []
        return {'data': data, 'error': None}

    context, page, errors, live = smoke.new_page(browser, {'legacyFinance': True}, viewport={'width': 390, 'height': 850})
    try:
        page.expose_function('__garageRpcFixture', rpc)
        page.goto(base + '/index.html#order-results')
        smoke.ready(page, 'Test Owner')
        page.get_by_label('Месяц работ').fill('2026-03')
        page.get_by_role('combobox', name='Заказ', exact=True).select_option('custom/visit')
        form = page.get_by_role('form', name='Расчёт по заказу')
        expect(form.get_by_label('Выручка, BYN')).to_have_value('100,00')
        expect(form.get_by_label('Начисления за работу, BYN')).to_have_value('')
        form.get_by_role('button', name='Подставить плёнку для нестандартного заказа').click()
        expect(form.get_by_label('Расходники, BYN')).to_have_value('1,25')
        # Change a rate while keeping the result draft open. Do not mix the two revisions.
        page.get_by_role('button', name='Изменить ставки', exact=True).click()
        page.get_by_label('Плёнка для нестандартного заказа, BYN').fill('1,50')
        page.get_by_role('button', name='Сохранить ставки', exact=True).click()
        expect(page.get_by_text('Ставки сохранены.', exact=True)).to_be_visible()
        form.get_by_role('checkbox').check()
        form.get_by_label('Прочие начисления за работу, BYN').fill('0')
        rent = form.get_by_label('Аренда, BYN')
        save = form.get_by_role('button', name='Сохранить результат')
        save.click()
        expect(page.get_by_text('выбраны по разным версиям ставок', exact=False)).to_be_visible()
        assert not requests
        form.get_by_role('button', name='Подставить плёнку для нестандартного заказа').click()
        expect(form.get_by_label('Расходники, BYN')).to_have_value('1,50')
        rent.fill('0,001')
        save.click()
        expect(page.get_by_text('Проверьте дату и суммы.', exact=False)).to_be_visible()
        assert not requests
        rent.clear()
        save.click()
        expect(page.get_by_text('Сохранение не подтверждено.', exact=False)).to_be_visible()
        save.click()
        expect(page.get_by_text('Результат сохранён.', exact=True)).to_be_visible()
        assert len(requests) == 2 and requests[0] == requests[1] and requests[0]['p_request_id']
        assert requests[0]['p_expected_version'] == 0 and requests[0]['p_expected_terms_version'] == 5
        assert requests[0]['p_custom'] and requests[0]['p_order_id'] == 'visit'
        assert requests[0]['p_result'] == {
            'work_date': '2026-03-31', 'revenue_kopeks': 10000, 'consumables_kopeks': 150,
            'labor_kopeks': 0, 'tint_assigned': True, 'rent_kopeks': None, 'other_kopeks': None,
        }
        totals = page.locator('.order-result-totals')
        expect(totals).to_contain_text('98,50 BYN')
        expect(totals).to_contain_text('Неизвестно')
        # A newer suggestion cannot replace the saved customer amount or the previously assigned rate.
        reference['revenue_kopeks'] = 99999
        terms.update(version=6, tint_kopeks=3750)
        page.reload()
        page.get_by_role('combobox', name='Заказ', exact=True).select_option('custom/visit')
        expect(form.get_by_label('Выручка, BYN')).to_have_value('100,00')
        expect(form.get_by_role('checkbox')).to_be_checked()
        expect(form.get_by_role('checkbox').locator('..')).to_contain_text('12,50 BYN')
        expect(form.get_by_label('Прочие начисления за работу, BYN')).to_have_value('0,00')
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1')
        assert not errors and not live, (errors, live)
    finally:
        context.close()
