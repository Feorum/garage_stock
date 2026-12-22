"""A submission in a Finance dialog must not clear an unsubmitted form below it."""
from playwright.sync_api import expect


def open_finance_shortcut(page):
    opener = page.get_by_role('button', name='Поиск и действия', exact=True)
    opener.press('Enter')
    quick = page.get_by_role('dialog', name='Поиск и действия', exact=True)
    quick.get_by_role('button', name='Все действия', exact=True).press('Enter')
    quick.get_by_role('link', name='Финансовые инструменты', exact=True).press('Enter')
    expect(quick).to_have_count(0)
    return opener


def report_tools_link(page):
    return page.get_by_role('navigation', name='Раздел отчётов', exact=True).get_by_role(
        'link', name='Инструменты отчётов', exact=True)


def exercise_parallel_drafts(browser, base, smoke, fixture):
    for tool, reject in [('act-payments', False), ('act-payments', True), ('cash-flow', False)]:
        context, page, errors, live = smoke.new_page(browser, {'legacyFinance': True})
        try:
            page.set_default_timeout(6000)
            page.route('**/*', lambda route: route.fallback() if route.request.url.startswith(base + '/') else route.abort())
            context.add_init_script(fixture + """
                globalThis.__garageLateSave = true;
                const initial = globalThis.__garageRpcFixture;
                const other = { order_id:'draft',number:'812/12',vehicle:'Машина из черновика',
                    act_date:'2025-12-30',amount_kopeks:1234,channel:'bank_byn',status:'unpaid',version:2 };
                globalThis.__garageRpcFixture = (name, args) => {
                    if (name === 'garage_act_payments') return {data:[...initial(name, args).data, other], error:null};
                    if (!['garage_add_cash_movement', 'garage_save_alfort_receipt'].includes(name)) return initial(name, args);
                    return new Promise(resolve => {
                        globalThis.__finishNested = reject => resolve(reject ? {data:null,error:{code:'40001'}}
                            : name === 'garage_add_cash_movement' ? {data:args.p_request_id,error:null} : initial(name,args));
                    });
                };
            """)
            page.goto(base + '/index.html#' + tool)
            smoke.ready(page, 'Test Owner')
            bank = tool == 'act-payments'
            action = 'Новое поступление ALFORT' if bank else 'Добавить движение'
            date = 'Дата поступления' if bank else 'Дата движения'
            amount = 'Поступило по выписке, BYN' if bank else 'Сумма, BYN'
            page.get_by_role('button', name=action, exact=True).click()
            draft = page.get_by_role('form', name=action)
            if bank:
                draft.get_by_role('checkbox', name='Акт № 812/12', exact=False).check()
            else:
                draft.get_by_label('Вид движения').select_option('materials')
                draft.get_by_label('Комментарий').fill('Незавершённый ввод')
            draft.get_by_label(date).fill('2026-01-03')
            draft.get_by_label(amount).fill('12,34')
            opener = report_tools_link(page)
            opener.press('Enter')
            dialog = page.locator('.workspace-menu')
            dialog.locator(f'[href="#{tool}"]').click()
            dialog.get_by_role('button', name=action, exact=True).click()
            nested = dialog.get_by_role('form', name=action)
            if bank:
                nested.get_by_role('checkbox', name='Акт № 719999/12', exact=False).check()
            else:
                nested.get_by_label('Вид движения').select_option('rent')
            nested.get_by_label(date).fill('2026-01-04')
            nested.get_by_label(amount).fill('600')
            nested.get_by_role('button', name='Подтвердить поступление ALFORT' if bank else 'Сохранить движение').click()
            page.wait_for_function("typeof __finishNested === 'function'")
            dialog.get_by_role('button', name='Закрыть окно').click()
            expect(dialog).to_have_count(0)
            expect(opener).to_be_focused()
            expect(page).to_have_url(base + '/index.html#' + tool)
            page.evaluate("reject => __finishNested(reject)", reject)
            expected = ('Сумма или отметка по акту изменилась.' if reject else
                        'Поступление ALFORT проведено.' if bank else 'Движение сохранено.')
            expect(page.get_by_text(expected, exact=False)).to_be_visible()
            expect(draft.get_by_label(date)).to_have_value('2026-01-03')
            expect(draft.get_by_label(amount)).to_have_value('12,34')
            if bank:
                expect(draft.get_by_role('checkbox', name='Акт № 812/12', exact=False)).to_be_checked()
            else:
                expect(draft.get_by_label('Вид движения')).to_have_value('materials')
                expect(draft.get_by_label('Комментарий')).to_have_value('Незавершённый ввод')
            assert page.evaluate("""__garageCalls.filter(c =>
                ['garage_add_cash_movement','garage_save_alfort_receipt'].includes(c.name)).length""") == 1
            assert not errors and not live, (errors, live)
        finally:
            context.close()
