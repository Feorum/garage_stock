#!/usr/bin/env python3
"""Check one December act and a retried January receipt through the owner UI."""
import argparse
import importlib.util
import re
from pathlib import Path

from playwright.sync_api import expect, sync_playwright
from order_results_browser import exercise_order_results
from finance_dialog_browser import exercise_parallel_drafts

root = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('garage_smoke', root / 'tests/browser-smoke.py')
smoke = importlib.util.module_from_spec(spec)
spec.loader.exec_module(smoke)

fixture = """
(() => {
  const act = {order_id:'order-fixture',number:'719999/12',vehicle:'Тестовый автомобиль',
    act_date:'2025-12-29',amount_kopeks:60000,channel:'bank_byn',status:'unpaid',version:1};
  const excluded = [
    {status:'paid'}, {amount_kopeks:null}, {amount_kopeks:0}, {channel:'cash'}, {channel:'other'},
  ].map((details, i) => ({...act, order_id:'excluded-' + i, number:(100 + i) + '/12', ...details}));
  const receipts = [];
  let firstRequest;
  globalThis.__garageRpcFixture = (name, args) => {
    const ok = data => ({data,error:null});
    if (name === 'garage_act_payments') return ok(globalThis.__garageLateSave ? [act] : [act, ...excluded]);
    if (name === 'garage_alfort_receipts') return ok(receipts);
    if (name === 'garage_cash_movements') return ok([]);
    if (name === 'garage_owner_preferences') return ok({});
    if (name === 'garage_save_alfort_receipt') {
      if (firstRequest) {
        if (JSON.stringify(args) !== JSON.stringify(firstRequest)) throw Error('Receipt retry changed its request.');
        return ok(firstRequest.p_request_id);
      }
      if (args.p_received_on !== '2026-01-04' || args.p_amount_kopeks !== 60000 ||
          args.p_confirm_alfort !== true || args.p_lines.length !== 1 ||
          args.p_lines[0].order_id !== act.order_id || args.p_lines[0].expected_version !== 1 ||
          args.p_lines[0].amount_kopeks !== 60000) throw Error('Unexpected receipt submitted by the UI.');
      firstRequest = structuredClone(args);
      receipts.push({id:args.p_request_id, received_on:args.p_received_on, amount_kopeks:args.p_amount_kopeks,
        cancelled:false, lines:[{order_id:act.order_id,number:act.number,vehicle:act.vehicle,amount_kopeks:act.amount_kopeks}]});
      act.status = 'paid'; act.version++;
      if (globalThis.__garageLateSave) return ok(firstRequest.p_request_id);
      return {data:null,error:{code:'NETWORK',message:'Simulated reply lost after commit'}};
    }
    return ok([]);
  };
})();
"""

if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--directory', type=Path, required=True)
    parser.add_argument('--chromium', required=True)
    args = parser.parse_args()
    server, base = smoke.serve(args.directory.resolve())
    try:
        with sync_playwright() as playwright, playwright.chromium.launch(executable_path=args.chromium) as browser:
            context, page, errors, live = smoke.new_page(browser, {})
            # Use only the local server; any unexpected external request fails the test.
            def local_only(route):
                if route.request.url.startswith(base + '/'):
                    route.fallback()
                else:
                    live.append(route.request.url)
                    route.abort()
            context.route('**/*', local_only)
            context.add_init_script(fixture)
            page.goto(base + '/index.html#cash-flow')
            month = page.get_by_label('Месяц движения')
            month.fill('2026-01')
            expect(page.locator('.cash-totals dd').first).to_have_text(re.compile(r'^0,00\s+BYN$'))
            page.get_by_role('navigation', name='Кабинет владельца').get_by_role('link', name='Финансы').click()
            dialog = page.locator('.workspace-menu')
            dialog.locator('[href="#act-payments"]').click()
            act = page.get_by_role('article', name='Акт № 719999/12')
            expect(act.get_by_text('Не оплачен')).to_be_visible()
            # A visit opened from a nested tool is one more layer. Return to
            # that exact tool, then keep working without reopening Finance.
            vehicle = act.get_by_role('link', name='Тестовый автомобиль')
            vehicle.click()
            drawer = page.get_by_role('dialog', name='Карточка заказа')
            back = drawer.get_by_role('button', name='Назад · Оплата актов')
            expect(back).to_be_visible()
            expect(drawer.locator('.panel-actions button')).to_have_count(2)
            back.click()
            expect(drawer).to_have_count(0)
            expect(vehicle).to_be_focused()
            expect(dialog).to_have_accessible_name('Оплата актов')
            expect(act.locator('time')).to_have_attribute('datetime', '2025-12-29')
            expect(act.get_by_text(re.compile(r'600,00\s+BYN'))).to_be_visible()

            page.get_by_role('button', name='Новое поступление ALFORT').click()
            form = page.get_by_role('form', name='Новое поступление ALFORT')
            received = form.get_by_label('Поступило по выписке, BYN')
            day = form.get_by_label('Дата поступления')
            confirm = form.get_by_role('button', name='Подтвердить поступление ALFORT')
            expect(form.get_by_role('checkbox')).to_have_count(1)
            form.get_by_role('checkbox').check()
            day.fill('2026-01-04')
            received.fill('599,99')
            expect(form).to_contain_text(re.compile(r'минус акты: -0,01\s+BYN'))
            expect(confirm).to_be_disabled()
            received.fill('600')
            day.fill('2999-12-31')
            expect(confirm).to_be_disabled()
            day.fill('2026-01-04')
            assert not page.evaluate("__garageCalls.some(c => c.name === 'garage_save_alfort_receipt')")
            confirm.click()
            expect(page.get_by_text('Запись не подтверждена.', exact=False)).to_be_visible()
            expect(received).to_be_disabled()
            expect(day).to_be_disabled()
            expect(confirm).to_be_disabled()
            page.get_by_role('button', name='Повторить отправку').click()
            expect(act.get_by_text('Б/н BYN · Оплачен', exact=True)).to_be_visible()
            expect(act.locator('time')).to_have_attribute('datetime', '2025-12-29')
            expect(act.get_by_text(re.compile(r'600,00\s+BYN'))).to_be_visible()
            calls = page.evaluate("__garageCalls.filter(c => c.name === 'garage_save_alfort_receipt')")
            assert len(calls) == 2 and calls[0]['args'] == calls[1]['args'], calls

            dialog.get_by_role('button', name='Закрыть окно').click()
            expect(page).to_have_url(base + '/index.html#cash-flow')
            expect(month).to_have_value('2026-01')
            expect(page.get_by_text('Поступление ALFORT', exact=True)).to_have_count(1)
            expect(page.locator('.cash-totals dd').first).to_have_text(re.compile(r'^600,00\s+BYN$'))
            month.fill('2025-12')
            expect(page.get_by_text('В этом месяце записей нет.')).to_be_visible()
            expect(page.locator('.cash-totals dd').first).to_have_text(re.compile(r'^0,00\s+BYN$'))
            month.fill('2026-01')
            expect(page.get_by_text('Поступление ALFORT', exact=True)).to_have_count(1)
            expect(page.locator('.cash-totals dd').first).to_have_text(re.compile(r'^600,00\s+BYN$'))
            assert not errors and not live, (errors, live)
            context.close()

            # Close the nested tool before commit. The first re-read can only
            # see the old period. Revalidate it again after late confirmation.
            for origin in ['cash-flow', 'act-payments']:
                context, page, errors, live = smoke.new_page(browser, {})
                context.route('**/*', local_only)
                context.add_init_script(fixture + """
                    globalThis.__garageLateSave = true;
                    const save = globalThis.__garageRpcFixture;
                    globalThis.__garageRpcFixture = (name, args) => {
                      if (name !== 'garage_save_alfort_receipt') return save(name,args);
                      return new Promise(resolve => { globalThis.__commitReceipt = () => resolve(save(name,args)); });
                    };
                """)
                page.goto(base + '/index.html#' + origin)
                if origin == 'cash-flow':
                    month = page.get_by_label('Месяц движения')
                    month.fill('2026-01')
                    expect(page.locator('.cash-totals dd').first).to_have_text(re.compile(r'^0,00\s+BYN$'))
                else:
                    channel = page.get_by_label('Способ оплаты')
                    channel.select_option('bank_byn')
                    expect(page.get_by_text('Б/н BYN · Не оплачен', exact=True)).to_be_visible()
                page.get_by_role('navigation', name='Кабинет владельца').get_by_role('link', name='Финансы').click()
                dialog = page.locator('.workspace-menu')
                dialog.locator('[href="#act-payments"]').click()
                dialog.get_by_role('button', name='Новое поступление ALFORT').click()
                dialog.get_by_label('Дата поступления').fill('2026-01-04')
                dialog.get_by_label('Поступило по выписке, BYN').fill('600')
                dialog.get_by_role('form', name='Новое поступление ALFORT').get_by_role('checkbox').check()
                dialog.get_by_role('button', name='Подтвердить поступление ALFORT').click()
                page.wait_for_function("typeof __commitReceipt === 'function'")
                dialog.get_by_role('button', name='Закрыть окно').click()
                expect(dialog).to_have_count(0)
                expect(page).to_have_url(base + '/index.html#' + origin)
                if origin == 'cash-flow':
                    expect(month).to_have_value('2026-01')
                    expect(page.locator('.cash-totals dd').first).to_have_text(re.compile(r'^0,00\s+BYN$'))
                else:
                    expect(channel).to_have_value('bank_byn')
                    expect(page.get_by_text('Б/н BYN · Не оплачен', exact=True)).to_be_visible()
                page.evaluate('__commitReceipt()')
                if origin == 'cash-flow':
                    expect(page.locator('.cash-totals dd').first).to_have_text(re.compile(r'^600,00\s+BYN$'))
                    expect(page.get_by_text('Поступление ALFORT', exact=True)).to_have_count(1)
                else:
                    expect(page.get_by_text('Б/н BYN · Оплачен', exact=True)).to_be_visible()
                    expect(channel).to_have_value('bank_byn')
                assert not errors and not live, (errors, live)
                context.close()

            # A committed receipt can lose both its reply and the immediately following report read.
            context, page, errors, live = smoke.new_page(browser, {})
            context.route('**/*', local_only)
            context.add_init_script(fixture + """
                const original = globalThis.__garageRpcFixture;
                let failNextRead = false;
                globalThis.__garageRpcFixture = (name, args) => {
                    if (name === 'garage_act_payments' && failNextRead) {
                        failNextRead = false;
                        return {data:null, error:{code:'NETWORK',message:'Read interrupted'}};
                    }
                    const response = original(name, args);
                    if (name === 'garage_save_alfort_receipt' && response.error) failNextRead = true;
                    return response;
                };
            """)
            page.goto(base + '/index.html#orders')
            finance = page.get_by_role('navigation', name='Кабинет владельца').get_by_role('link', name='Финансы')
            dialog = page.locator('.workspace-menu')
            finance.click()
            dialog.locator('[href="#act-payments"]').click()
            dialog.get_by_role('button', name='Новое поступление ALFORT').click()
            form = dialog.get_by_role('form', name='Новое поступление ALFORT')
            form.get_by_label('Дата поступления').fill('2026-01-04')
            form.get_by_label('Поступило по выписке, BYN').fill('600')
            form.get_by_role('checkbox').check()
            form.get_by_role('button', name='Подтвердить поступление ALFORT').click()
            expect(dialog.get_by_text('Не удалось загрузить оплаты.', exact=False)).to_be_visible()
            dialog.get_by_role('button', name='Закрыть окно').click()
            finance.click()
            dialog.locator('[href="#act-payments"]').click()
            retry = form.get_by_role('button', name='Повторить отправку')
            expect(retry).to_be_enabled()
            expect(form.get_by_label('Дата поступления')).to_have_value('2026-01-04')
            expect(form.get_by_label('Поступило по выписке, BYN')).to_be_disabled()
            dialog.get_by_role('button', name='Назад · Финансы').click()
            dialog.locator('[href="#act-payments"]').click()
            expect(retry).to_be_enabled()
            calls = page.evaluate("__garageCalls.filter(c => c.name === 'garage_save_alfort_receipt')")
            assert len(calls) == 1
            assert not page.evaluate('id => JSON.stringify([localStorage, sessionStorage, history.state]).includes(id)',
                                     calls[0]['args']['p_request_id'])
            retry.click()
            expect(dialog.get_by_text('Поступление ALFORT проведено.', exact=True)).to_be_visible()
            calls = page.evaluate("__garageCalls.filter(c => c.name === 'garage_save_alfort_receipt')")
            assert len(calls) == 2 and calls[0]['args'] == calls[1]['args']
            expect(dialog.locator('.alfort-receipt-history article')).to_have_count(1)
            assert not errors and not live, (errors, live)
            context.close()

            exercise_order_results(browser, base, smoke)
            exercise_parallel_drafts(browser, base, smoke, fixture)
    finally:
        server.shutdown()
        server.server_close()
    print('Passed December act, January receipt retry and order result with separate rate versions and missing expenses.')
