#!/usr/bin/env python3
"""Owner interpretation, editing, compact ordering and price privacy with synthetic data."""
import argparse
import importlib.util
import json
from pathlib import Path
from playwright.sync_api import sync_playwright, expect
from order_browser_helpers import open_visit
from owner_review_browser import exercise_owner_review
from owner_act_browser import exercise_owner_act
from service_documents_browser import exercise_service_documents

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('garage_owner_editor_smoke', ROOT / 'tests/browser-smoke.py')
smoke = importlib.util.module_from_spec(spec)
spec.loader.exec_module(smoke)
ME = '11111111-1111-4111-8111-111111111111'
SOURCE = '33333333-3333-4333-8333-333333333333'
INTAKE = '44444444-4444-4444-8444-444444444444'

def task(code='W01', status='pending', number=1):
    return {'id': f'bbbbbbbb-bbbb-4bbb-8bbb-{number:012d}', 'work_code': code,
            'work_name': {'W01': 'капот полностью', 'W09': 'Зона над лобовым', 'W19': 'тонировка задней полусферы (5%,15%)'}[code],
            'options': {'tint_percent': 15} if code == 'W19' else {}, 'instructions': 'Keep recorded instruction',
            'status': status, 'assigned_to': None, 'assigned_name': None,
            'working_mechanic_id': ME if status != 'pending' else None, 'working_name': 'Test Mechanic' if status != 'pending' else None,
            'version': 1, 'completed_at': None, 'blocker_reason': ''}

def order(row, number=1, tasks=None, source=True):
    return {'id': f'aaaaaaaa-aaaa-4aaa-8aaa-{number:012d}', 'order_number': f'SYNTHETIC-{number:03d}',
            'vehicle': f'Synthetic vehicle {row}', 'vin': 'TEST0000000000001', 'colour': 'Grey',
            'vehicle_group_code': 'VG02', 'vehicle_group_name': 'e7 new / S50', 'source': 'manager',
            'source_id': SOURCE if source else None, 'source_name': 'Synthetic Manager table' if source else None,
            'source_row_number': row if source else None, 'manager_label': 'Synthetic manager',
            'planned_date': '2026-11-15', 'due_date': None, 'priority': 'normal', 'status': 'published',
            'instructions': 'Указания по работе', 'version': 1, 'created_at': '2026-11-15T10:00:00Z',
            'tasks': tasks or [task(number=number)]}

def intake(row=169):
    raw = {'date': '15.11.2026', 'manager_label': 'Synthetic manager', 'vehicle': 'S50',
           'vin': 'TEST0000000000009', 'colour': 'Grey', 'wrapping': 'Free-written custom request',
           'tint': '', 'completion': 'FALSE', 'notes': 'Private synthetic reference BYN 900'}
    return {'id': INTAKE, 'version': 1, 'source_id': SOURCE, 'source_name': 'Synthetic Manager table',
            'row_numbers': [row], 'source_key': 'synthetic-private-key', 'status': 'pending',
            'original': raw, 'latest': raw, 'suggested_order': {'vehicle': 'S50', 'vin': raw['vin'],
             'colour': 'Grey', 'vehicle_group_code': 'VG02', 'planned_date': '2026-11-15',
             'manager_label': 'Synthetic manager', 'instructions': ''}, 'suggested_tasks': [],
            'issues': ['NO_APPROVED_TASKS'], 'order_id': None, 'owner_managed': False, 'source_changed': False}

def calls(page, name):
    return page.evaluate('(name) => (__garageCalls || []).filter(c => c.name === name)', name)

def expand(page, selector):
    page.locator(selector).locator('a').click()
    panel = page.get_by_role('dialog', name='Карточка заказа').get_by_role('region', name='Подробности заказа', exact=True)
    expect(panel).to_be_visible()
    return panel

def add_work(page, code):
    page.get_by_role('button', name='Добавить', exact=True).click()
    page.locator(f'#owner-work-catalogue button[data-work-code="{code}"]').click()


def finish(context, errors, live):
    assert not errors, errors
    assert not live, live
    context.close()

def run(args):
    args.output.mkdir(parents=True, exist_ok=True)
    server, base = smoke.serve(args.directory.resolve())
    passed, layouts = [], []
    capture_script = args.capture_script.read_text(encoding='utf-8') if args.capture_script else None
    def capture(page, width, state):
        if not capture_script:
            return
        snapshot = page.evaluate(capture_script)
        snapshot['name'] = f'owner-orders-{width}-{state}'
        (args.output / f'spacing-{width}-{state}.json').write_text(json.dumps(snapshot,indent=2),encoding='utf-8')
        page.screenshot(path=str(args.output / f'owner-orders-{width}-{state}.png'),full_page=True)
        if width == 1440:
            (args.output / f'owner-orders-{state}.html').write_text(page.content(),encoding='utf-8')
        visible_copy = page.evaluate('''() => ({
          headings:[...document.querySelectorAll('h1,h2,h3,legend')].filter(n=>n.checkVisibility()).map(n=>n.innerText),
          actions:[...document.querySelectorAll('button,a,summary')].filter(n=>n.checkVisibility()).map(n=>n.innerText),
          body:document.body.innerText
        })''')
        (args.output / f'visible-copy-{width}-{state}.json').write_text(json.dumps(visible_copy,indent=2),encoding='utf-8')
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=args.chromium, headless=True, args=['--no-sandbox'])
        try:
            exercise_owner_act(browser, base, smoke, order, task)
            passed.append('Closed-order Word export, repeat issue, a zero-price gift, missing price and serial/month rollover')
            exercise_service_documents(browser, base, smoke, order, task)
            passed.append('Owner-only customer profiles, workshop edits and one-use contract fields across Office downloads')
            exercise_owner_review(browser, base, smoke, args.output)
            passed.append('Owner queue shows agreed prices, opens a review before closure and supports return on mobile and desktop')
            late = {**order(177, 2), 'planned_date': '2026-11-17'}
            early = {**order(0, 3, source=False), 'planned_date': '2026-11-14', 'source': 'owner'}
            fixture = {'orders': [late, early, order(168, 1)], 'managerIntakes': [intake()]}
            if args.before_directory:
                before_server, before_base = smoke.serve(args.before_directory.resolve())
                try:
                    for width in [390, 1440]:
                        context, page, errors, live = smoke.new_page(browser, fixture, {'width':width,'height':1000})
                        page.goto(before_base + '/index.html')
                        smoke.ready(page, 'Test Owner')
                        expect(page.locator('[data-order-id]')).to_have_count(3)
                        page.screenshot(path=str(args.output / f'before-orders-{width}.png'),full_page=True)
                        finish(context, errors, live)
                finally:
                    before_server.shutdown(); before_server.server_close()
            for width in [390, 1440, 1728]:
                context, page, errors, live = smoke.new_page(browser, fixture, {'width': width, 'height': 1000})
                page.goto(base + '/index.html#orders')
                smoke.ready(page, 'Test Owner')
                expect(page.locator('.od-order')).to_have_count(3)
                sequence = page.locator('.od-order').evaluate_all('(rows) => rows.map(row => row.dataset.intakeId || row.dataset.orderId)')
                assert sequence == [early['id'], fixture['orders'][2]['id'], late['id']], sequence
                first = page.locator('.od-order').first
                expect(first.locator('time')).to_have_attribute('datetime', '2026-11-14')
                expect(first.locator('.visit-status')).to_have_text('В плане')
                expect(first).not_to_contain_text(early['order_number'])
                expect(page.locator('.owner-order-pane')).to_have_count(0)
                expect(page.get_by_role('link', name='Утверждённые работы', exact=True)).to_have_count(0)
                measurement = page.locator('.od-row').first.evaluate('(node) => ({height:node.getBoundingClientRect().height,width:node.getBoundingClientRect().width,overflow:document.documentElement.scrollWidth>innerWidth})')
                assert measurement['height'] >= 32 and not measurement['overflow'], measurement
                layouts.append({'viewport': width, **measurement})
                page.screenshot(path=str(args.output / f'compact-orders-{width}.png'), full_page=True)
                capture(page,width,'closed')
                intake_row = page.locator(f'[data-manager-intake-id="{INTAKE}"] a')
                intake_row.focus()
                page.keyboard.press('Enter')
                expect(page).to_have_url(base + '/index.html#orders/intake-' + INTAKE + '/review')
                expect(page.locator('.owner-order-pane')).to_be_visible()
                capture(page,width,'expanded')
                page.evaluate('window.scrollTo(0,0)')
                capture(page,width,'editor')
                page.get_by_role('button',name='Закрыть форму',exact=True).click()
                expect(page).to_have_url(base + '/index.html#orders')
                expect(intake_row).to_be_focused()
                expect(page.get_by_role('link', name='Управление заказами')).to_have_count(0)
                finish(context, errors, live)
            passed.append('journal orders are chronological and pending intakes open the review form at 390,1440,1728')

            context, page, errors, live = smoke.new_page(browser, {'managerIntakes': [intake()]})
            page.goto(base + '/index.html#orders')
            smoke.ready(page, 'Test Owner')
            draft = expand(page, f'[data-manager-intake-id="{INTAKE}"]')
            form = draft.locator('.new-order-form')
            expect(page.get_by_label('Автомобиль', exact=True)).to_have_value('S50')
            expect(page.get_by_role('combobox', name='Группа автомобилей', exact=True)).to_have_value('VG02')
            expect(page.get_by_label('Указания (необязательно)', exact=True)).to_have_value('')
            form.get_by_text('Исходная заявка менеджера · только владельцу', exact=True).click()
            expect(form.get_by_text('Free-written custom request', exact=True)).to_be_visible()
            expect(form.get_by_text('Private synthetic reference BYN 900', exact=True)).to_be_visible()
            for code in ['W01', 'W09', 'W19']:
                page.locator(f'#new-work-{code}').check()
            page.get_by_role('combobox', name='Светопропускание', exact=True).select_option('15')
            expect(form.locator('[data-price-kind="effective"]').get_by_text('300,00 BYN', exact=True)).to_be_visible()
            expect(form.locator('.financial-summary')).not_to_contain_text('НДС')
            expect(form.locator('.financial-summary dd')).to_have_count(1)
            page.get_by_label('Указания (необязательно)', exact=True).fill('Only approved operational instructions')
            page.get_by_role('button', name='Опубликовать заказ', exact=True).click()
            expect(form).to_have_count(0)
            draft.get_by_role('button', name='Цены', exact=True).click()
            expect(draft.get_by_role('region', name='Прайс').locator('[data-task-id]')).to_have_count(3)
            expect(page.get_by_role('dialog', name='Карточка заказа').locator('.owner-order-index')).to_have_count(0)
            sent = calls(page, 'garage_save_team_order')
            assert len(sent) == 1 and sent[0]['args']['p_expected_version'] == 1
            assert [item['work_code'] for item in sent[0]['args']['p_tasks']] == ['W01', 'W09', 'W19']
            assert sent[0]['args']['p_order']['instructions'] == 'Only approved operational instructions'
            assert 'BYN' not in json.dumps(sent[0]['args'])
            assert all(not item['assigned_to'] for item in sent[0]['args']['p_tasks'])
            page.keyboard.press('Escape')
            expect(page).to_have_url(base + '/index.html#orders')
            expect(page.locator(f'[data-manager-intake-id="{INTAKE}"]')).to_have_count(0)
            passed.append('free-written Manager request is interpreted through the same multi-work form, with private server quote and explicit publication')
            finish(context, errors, live)

            protected = task('W19', 'in_progress', 7)
            # Active Manager work has a worker and no mandatory assignee.
            existing = order(172, 7, [protected, task(number=8)])
            linked = intake(172)
            linked.update({'order_id': existing['id'], 'status': 'owner_managed', 'owner_managed': True, 'source_changed': True})
            context, page, errors, live = smoke.new_page(browser, {'orders': [existing], 'managerIntakes': [linked],
                'rpcDelays': {'garage_save_team_order': 150}})
            page.goto(base + '/index.html#orders')
            smoke.ready(page, 'Test Owner')
            card = expand(page, '[data-order-id]')
            expect(card.get_by_text('Текст таблицы изменился после проверки владельцем. Выбранные работы сохранены.', exact=True)).to_be_visible()
            detail = card.locator('.owner-order-detail')
            expect(detail).not_to_contain_text(existing['order_number'])
            expect(detail.locator('.owner-visit-heading .visit-status')).to_have_text('В работе')
            expect(detail.get_by_text('Исходная заявка менеджера', exact=False)).to_have_count(0)
            expect(detail.get_by_role('button', name='К списку заказов', exact=True)).to_have_count(0)
            drawer = page.get_by_role('dialog', name='Карточка заказа')
            expect(drawer.get_by_role('button', name='К списку заказов', exact=True)).to_be_visible()
            detail.get_by_text('Другие действия', exact=True).click()
            cancel = detail.locator('footer').get_by_role('button', name='Отменить заказ', exact=True)
            expect(cancel).to_be_visible()
            expect(detail.get_by_role('button', name='Изменить стоимость', exact=True)).to_have_count(0)
            cancel.click()
            expect(detail.get_by_label('Причина', exact=True)).to_be_focused()
            detail.get_by_role('button', name='Оставить без изменений', exact=True).click()
            expect(cancel).to_be_focused()
            detail.get_by_role('button', name='Изменить заказ', exact=True).click()
            expect(page.locator('.new-order-form')).to_be_visible()
            expect(page.get_by_role('combobox', name='Группа автомобилей', exact=True)).to_be_disabled()
            protected_row = page.locator('.owner-edit-selected li').filter(has=page.locator('#new-work-W19'))
            expect(protected_row).to_be_visible()
            expect(protected_row.get_by_role('button', name='Убрать работу')).to_have_count(0)
            expect(page.get_by_role('combobox', name='Светопропускание', exact=True)).to_have_value('15')
            expect(page.get_by_role('combobox', name='Светопропускание', exact=True)).to_be_disabled()
            expect(page.locator('#owner-work-catalogue')).to_be_hidden()
            page.get_by_label('Цвет (необязательно)', exact=True).fill('Blue')
            add_work(page, 'W09')
            expect(page.get_by_label('Цвет (необязательно)', exact=True)).to_have_value('Blue')
            prompts = []
            def preserve_draft(dialog):
                prompts.append(dialog.message)
                dialog.dismiss()
            page.once('dialog', preserve_draft)
            page.get_by_role('button', name='Обзор', exact=True).click()
            assert len(prompts) == 1 and 'несохранённые изменения' in prompts[0], prompts
            expect(page.locator('#new-work-W09')).to_be_visible()
            expect(page.get_by_label('Цвет (необязательно)', exact=True)).to_have_value('Blue')
            page.get_by_role('button', name='Сохранить изменения', exact=True).click()
            expect(page.get_by_text('Заказ обновлён. Выбранные работы сохранятся при последующих изменениях таблицы.', exact=True)).to_be_visible()
            expect(page.locator('.new-order-form')).to_have_count(0)
            sent = calls(page, 'garage_save_team_order')[0]['args']
            kept = next(item for item in sent['p_tasks'] if item['work_code'] == 'W19')
            assert kept['id'] == protected['id'] and kept['options'] == {'tint_percent': 15}
            assert kept['instructions'] == protected['instructions']
            assert kept['assigned_to'] is None and kept['mechanic_ids'] == []
            assert any(item['work_code'] == 'W09' and 'id' not in item for item in sent['p_tasks'])
            assert calls(page, 'garage_quote_order')[-1]['args']['p_order_id'] == existing['id']
            assert page.evaluate('__garageOrderState.orders[0].colour') == 'Blue'
            passed.append('existing Owner edit preserves active task IDs/options/instructions and quotes against recorded order snapshots')
            finish(context, errors, live)

            context, page, errors, live = smoke.new_page(browser, {'orders': [order(180)]})
            page.goto(base + '/index.html#orders')
            smoke.ready(page, 'Test Owner')
            card = expand(page, '[data-order-id]')
            card.get_by_role('button', name='Изменить заказ', exact=True).click()
            page.get_by_label('Автомобиль', exact=True).fill('Keep my draft edits')
            page.evaluate('__garageOrderState.orders[0].version++; __garageOrderState.orders[0].colour = "External correction"')
            page.get_by_role('button', name='Сохранить изменения', exact=True).click()
            expect(page.get_by_role('button', name='Применить к актуальной версии', exact=True)).to_be_visible()
            expect(page.get_by_label('Автомобиль', exact=True)).to_have_value('Keep my draft edits')
            page.get_by_role('button', name='Применить к актуальной версии', exact=True).click()
            page.get_by_role('button', name='Сохранить изменения', exact=True).click()
            expect(page.locator('.new-order-form')).to_have_count(0)
            saved = page.evaluate('__garageOrderState.orders[0]')
            assert saved['vehicle'] == 'Keep my draft edits' and saved['colour'] == 'External correction'
            passed.append('stale Owner edit preserves draft and merges independent field edits against current version')
            finish(context, errors, live)

            check_custom_price_and_close(browser, base)
            passed.append('custom work and agreed prices persist, with accruals and separate payouts through close')
            check_alfort_source_reconciliation(browser, base)
            passed.append('ALFORT changes require explicit review and a missing or ambiguous import preserves the saved visit')
            check_running_edit_conflict(browser, base)
            passed.append('a conflict keeps work started during editing and lets the Owner choose a conflicting field')
            check_new_work_conflict(browser, base)
            passed.append('a concurrent work outside the selected vehicle group needs an explicit resolution')
            check_existing_gift_version(browser, base)
            passed.append('an existing gift sends the quoted price revision and retains its request ID after a lost response')
            check_gift_conflict(browser, base)
            passed.append('a conflict never converts a gift into a paid addition without an owner decision')

            context, page, errors, live = smoke.new_page(browser, {'rpcDelays': {'garage_quote_order': 500}})
            page.goto(base + '/index.html#orders')
            smoke.ready(page, 'Test Owner')
            page.get_by_role('link', name='Новый заказ', exact=True).click()
            page.get_by_role('combobox', name='Модель автомобиля', exact=True).select_option('manual')
            page.get_by_role('combobox', name='Группа автомобилей', exact=True).select_option('VG02')
            page.locator('#new-work-W01').check()
            page.locator('#new-work-W09').check()
            expect(page.locator('.order-price-preview [data-price-kind="effective"]').get_by_text('200,00 BYN', exact=True)).to_be_visible()
            page.locator('#new-work-W02').check()
            page.get_by_role('link', name='Сегодня', exact=True).click()
            page.get_by_role('link', name='Настройки', exact=True).click()
            page.get_by_role('link', name='Подключения таблиц').click()
            page.wait_for_timeout(650)
            expect(page.get_by_role('heading', name='Подключения таблиц', exact=True)).to_be_visible()
            expect(page.locator('.order-price-preview')).to_have_count(0)
            assert 'BYN' not in page.locator('body').inner_text()
            passed.append('quote updates keep the latest selection and cannot restore private amounts after navigation')
            finish(context, errors, live)

            context, page, errors, live = smoke.new_page(browser, {'rpcErrors': {'garage_quote_order': {'times':1,'message':'Temporary calculation failure'}}})
            page.goto(base + '/index.html#orders')
            smoke.ready(page, 'Test Owner')
            page.get_by_role('link', name='Новый заказ', exact=True).click()
            page.get_by_role('combobox', name='Модель автомобиля', exact=True).select_option('manual')
            page.get_by_label('Автомобиль', exact=True).fill('Keep choices after quote failure')
            page.get_by_role('combobox', name='Группа автомобилей', exact=True).select_option('VG02')
            page.locator('#new-work-W01').check()
            page.get_by_role('button', name='Повторить расчёт', exact=True).click()
            expect(page.locator('.order-price-preview [data-price-kind="effective"]').get_by_text('100,00 BYN', exact=True)).to_be_visible()
            expect(page.locator('#new-work-W01')).to_be_checked()
            expect(page.get_by_label('Автомобиль', exact=True)).to_have_value('Keep choices after quote failure')
            passed.append('failed server quote can retry without losing work choices or entered fields')
            finish(context, errors, live)

            duplicated = intake()
            duplicated['row_numbers'] = [169,170]
            duplicated['source_changed'] = True
            duplicated['original_observations'] = [{'row_number':169,'raw':{**duplicated['original'],'notes':'Original first occurrence'}},
                                                   {'row_number':170,'raw':{**duplicated['original'],'notes':'Original second occurrence'}}]
            duplicated['observations'] = [{'row_number':169,'raw':{**duplicated['original'],'notes':'Latest first occurrence'}},
                                         {'row_number':170,'raw':{**duplicated['original'],'notes':'Latest second occurrence'}}]
            context, page, errors, live = smoke.new_page(browser, {'managerIntakes':[duplicated]})
            page.goto(base + '/index.html#orders')
            smoke.ready(page, 'Test Owner')
            card = expand(page, f'[data-manager-intake-id="{INTAKE}"]')
            card.get_by_text('Исходная заявка менеджера · только владельцу',exact=True).click()
            for text in ['Original first occurrence','Original second occurrence','Latest first occurrence','Latest second occurrence']:
                expect(card.get_by_text(text,exact=True)).to_be_visible()
            expect(card.get_by_text('Не отмечено',exact=True)).to_have_count(4)
            passed.append('all duplicate source observations remain visible in the Owner-only original and latest reference')
            finish(context, errors, live)

            context, page, errors, live = smoke.new_page(browser, {'profile': {'name': 'Test Mechanic', 'role': 'mechanic'}, 'managerIntakes': [intake()], 'orders': [order(168)]}, {'width':390,'height':844})
            page.goto(base + '/index.html#manager-orders')
            smoke.ready(page, 'Test Mechanic')
            expect(page.locator('[data-vehicle-id]')).to_have_count(1)
            page.locator('[data-vehicle-id] [data-shift-target]').click()
            expect(page.locator('[data-task-id]')).to_have_count(1)
            assert not calls(page, 'garage_manager_intakes') and not calls(page, 'garage_quote_order')
            assert 'Free-written custom request' not in page.locator('body').inner_text()
            expect(page.get_by_role('button', name='Изменить заказ', exact=True)).to_have_count(0)
            passed.append('mechanics never fetch Manager intake text or Owner quote and cannot edit orders')
            finish(context, errors, live)

            # Correct an omission without reopening or replacing completed work.
            for lost_response in [False, True]:
                existing = order(168, tasks=[task(status='completed'), task('W19', status='completed', number=2)])
                existing['status'] = 'closed'
                original_tasks = json.loads(json.dumps(existing['tasks']))
                context, page, errors, live = smoke.new_page(browser, {'orders': [existing], 'loseCompletionResponseOnce': lost_response})
                page.goto(base + '/index.html#orders')
                smoke.ready(page, 'Test Owner')
                page.get_by_role('combobox', name='Статус заказа', exact=True).select_option('all')
                page.locator('.owner-archive summary').click()
                card = expand(page, f'[data-order-id="{existing["id"]}"]')
                composition = card.get_by_role('region', name='Состав заказа', exact=True)
                omission = composition.get_by_role('button', name='Добавить пропущенную выполненную работу', exact=True)
                omission.click()
                expect(page.locator('.completion-form')).to_be_visible()
                expect(page.locator('#completion-work option[value="W01"]')).to_have_js_property('disabled', True)
                expect(page.locator('#completion-work option[value="W19"]')).to_have_js_property('disabled', True)
                page.get_by_role('combobox', name='Пропущенная работа из каталога', exact=True).select_option('W10')
                page.get_by_role('combobox', name='Исполнитель', exact=True).select_option(ME)
                page.get_by_label('Дата и время выполнения', exact=True).fill('2026-11-12T13:45')
                page.get_by_label('Причина исправления', exact=True).fill('Owner confirmed omitted completed A-pillar work.')
                expect(page.locator('.completion-form [data-price-kind="effective"]').get_by_text('100,00 BYN', exact=True)).to_be_visible()
                if not lost_response:
                    page.screenshot(path=str(args.output / 'owner-omitted-completion-desktop.png'), full_page=True)
                    page.set_viewport_size({'width': 390, 'height': 844})
                    assert page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1')
                    page.screenshot(path=str(args.output / 'owner-omitted-completion-mobile.png'), full_page=True)
                save = page.get_by_role('button', name='Записать выполненную работу', exact=True)
                save.click()
                if lost_response:
                    expect(page.locator('.completion-form').get_by_role('alert')).to_be_visible()
                    save.click()
                expect(page.get_by_text('Пропущенная выполненная работа добавлена. История остальных работ сохранена.', exact=True)).to_be_visible()
                expect(page.locator('.completion-form')).to_have_count(0)
                submitted = calls(page, 'garage_record_team_omission')
                assert len(submitted) == (2 if lost_response else 1)
                assert submitted[0]['args']['p_work_code'] == 'W10'
                assert submitted[0]['args']['p_mechanic_ids'] == [ME]
                assert submitted[0]['args']['p_note'] == 'Owner confirmed omitted completed A-pillar work.'
                assert not any(key in submitted[0]['args'] for key in ['price', 'net_amount', 'gross_amount'])
                if lost_response:
                    assert submitted[0]['args']['p_request_id'] == submitted[1]['args']['p_request_id']
                saved = page.evaluate('__garageOrderState.orders[0]')
                assert saved['status'] == 'closed' and len(saved['tasks']) == 3
                assert saved['tasks'][:2] == original_tasks
                assert saved['tasks'][2]['status'] == 'completed'
                passed.append('omitted completion preserves closed order/history' + (' after an idempotent lost-response retry' if lost_response else ' with explicit mechanic, time and reason'))
                finish(context, errors, live)

            # Manager comments refresh separately from the Owner's instructions.
            for role in ['admin', 'mechanic']:
                current = order(168)
                current['manager_comment'] = 'Call the Manager before starting. <b>Plain text</b>'
                current['manager_comment_updated_at'] = '2026-11-15T12:00:00Z'
                context, page, errors, live = smoke.new_page(browser, {'orders': [current],
                    'profile': {'name': 'Test Owner' if role == 'admin' else 'Test Mechanic', 'role': role}}, {'width': 390, 'height': 844})
                page.goto(base + ('/index.html#orders' if role == 'admin' else '/index.html#manager-orders'))
                smoke.ready(page, 'Test Owner' if role == 'admin' else 'Test Mechanic')
                card = (expand(page, f'[data-order-id="{current["id"]}"]') if role == 'admin'
                        else open_visit(page, current['id']))
                manager_comment_label = 'Комментарий менеджера' if role == 'admin' else 'Комментарий к Заказу'
                expect(card.get_by_role('region', name=manager_comment_label)).to_contain_text(current['manager_comment'])
                assert card.locator('b').filter(has_text='Plain text').count() == 0
                page.evaluate("__garageOrderState.orders[0].manager_comment = 'New Manager detail after Owner review'; __garageOrderState.orders[0].manager_comment_updated_at = '2026-11-15T12:15:00Z'")
                page.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
                expect(card.get_by_text('New Manager detail after Owner review', exact=True)).to_be_visible()
                if role == 'mechanic':
                    card.get_by_text('Указания и заметки', exact=True).click()
                expect(card.get_by_text('Указания по работе' if role == 'admin' else 'Keep recorded instruction', exact=True)).to_be_visible()
                page.screenshot(path=str(args.output / f'{role}-manager-comment-mobile.png'), full_page=True)
                if role == 'mechanic':
                    assert not calls(page, 'garage_staff') and not calls(page, 'garage_quote_order')
                    assert 'BYN' not in page.locator('body').inner_text()
                    expect(page.get_by_role('button', name='Добавить пропущенную выполненную работу', exact=True)).to_have_count(0)
                assert page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1')
                passed.append(f'{role} sees refreshed plain-text Manager comments without replacing Owner instructions or leaking amounts')
                finish(context, errors, live)

            current = order(168)
            current.update({'instructions': 'Outdated automatic Manager text', 'instructions_from_manager': True,
                            'manager_comment': 'Current Manager text', 'manager_comment_updated_at': '2026-11-15T12:00:00Z'})
            context, page, errors, live = smoke.new_page(browser, {'orders': [current], 'profile': {'name': 'Test Mechanic', 'role': 'mechanic'}})
            page.goto(base + '/index.html#manager-orders')
            smoke.ready(page, 'Test Mechanic')
            card = open_visit(page, current['id'])
            expect(card.get_by_role('region', name='Комментарий к Заказу')).to_contain_text('Current Manager text')
            expect(card.get_by_text('Outdated automatic Manager text', exact=True)).to_have_count(0)
            page.evaluate("__garageOrderState.orders[0].manager_comment = ''; __garageOrderState.orders[0].manager_comment_updated_at = '2026-11-15T12:15:00Z'")
            page.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
            expect(card.get_by_role('region', name='Комментарий к Заказу')).to_have_text('Комментарий к Заказу - Нет.')
            expect(card.get_by_text('Outdated automatic Manager text', exact=True)).to_have_count(0)
            passed.append('replaced or deleted Manager comments do not resurrect earlier automatic instructions')
            finish(context, errors, live)
            check_incompatible_gift(browser, base)
            passed.append('offering a gift cannot silently remove an existing hood service')
        finally:
            browser.close(); server.shutdown(); server.server_close()
    result = {'passed':passed,'count':len(passed),'layouts':layouts,'live_database_requests':0}
    (args.output / 'owner-editing-result.json').write_text(json.dumps(result,indent=2)+'\n',encoding='utf-8')
    print(json.dumps(result,indent=2))

def check_alfort_source_reconciliation(browser, base):
    current = order(205)
    current['vin'] = 'SYNTHVINDEMO00064'
    linked = intake(205)
    original = {**linked['original'], 'profile': 'alfort_v1', 'vin': current['vin'], 'location': 'Пост 2'}
    linked.update(order_id=current['id'], status='owner_managed', owner_managed=True, original=original,
                  latest=original, observations=[{'row_number': 205, 'raw': original}])
    current['alfort_source'] = original
    context, page, errors, live = smoke.new_page(browser, {'orders': [current], 'managerIntakes': [linked]})
    try:
        page.goto(base + '/index.html#orders/' + current['id'])
        card = page.get_by_role('dialog', name='Карточка заказа')
        header = card.locator('.owner-visit-heading')
        expect(header).to_contain_text('VIN …0064')
        expect(header).to_contain_text('Пост 2')
        expect(header).not_to_contain_text(current['vin'])
        card.get_by_role('button', name='Изменить заказ', exact=True).click()
        car = card.get_by_label('Автомобиль', exact=True)
        car.fill('Draft vehicle saved after checking source')
        alerts = []
        def keep_editing(dialog):
            alerts.append(dialog.message)
            dialog.dismiss()
        page.once('dialog', keep_editing)
        page.keyboard.press('Escape')
        assert len(alerts) == 1 and 'несохранённые изменения' in alerts[0], alerts
        expect(car).to_have_value('Draft vehicle saved after checking source')
        page.evaluate("""() => {
            const row = __garageOrderState.managerIntakes[0];
            row.latest = {...row.latest, notes: 'Новый комментарий из GPT ALFORT'};
            row.observations = [{row_number:205,raw:row.latest}];
            row.source_changed = true;
            row.version++;
        }""")
        save = card.get_by_role('button', name='Сохранить изменения', exact=True)
        save.click()
        conflict = card.locator('.ledger-conflict')
        expect(conflict).to_contain_text('Заявка GPT ALFORT изменилась')
        expect(car).to_have_value('Draft vehicle saved after checking source')
        expect(save).to_be_disabled()
        assert not calls(page, 'garage_save_team_order')
        conflict.get_by_text('Данные GPT ALFORT', exact=True).click()
        expect(conflict.get_by_text('Новый комментарий из GPT ALFORT', exact=True)).to_be_visible()
        conflict.get_by_role('button', name='Применить к актуальной версии').click()
        save.click()
        expect(car).to_have_count(0)
        expect(card.get_by_role('heading', name='Draft vehicle saved after checking source')).to_be_visible()
        assert len(calls(page, 'garage_save_team_order')) == 1
        page.evaluate("""() => {
            const order = __garageOrderState.orders[0];
            const row = __garageOrderState.managerIntakes[0];
            order.source_missing = row.source_missing = true;
            order.alfort_source_ambiguous = true;
            order.source_changed = row.source_changed = true;
            row.row_numbers = [205, 206];
            document.dispatchEvent(new Event('visibilitychange'));
        }""")
        expect(card.get_by_text('Строки больше нет в подключённой таблице.', exact=False)).to_be_visible()
        expect(card.get_by_text('Для заказа найдено несколько строк GPT ALFORT.', exact=False)).to_be_visible()
        expect(header).to_contain_text('Место не указано')
        expect(card.get_by_role('region', name='Состав заказа')).to_contain_text(current['tasks'][0]['work_name'])
        assert not errors and not live, (errors, live)
    finally:
        context.close()


def check_custom_price_and_close(browser, base):
    order_id = 'aaaaaaaa-aaaa-4aaa-8aaa-000000000230'
    record = {'id': order_id, 'version': 1, 'vehicle': 'Synthetic custom visit', 'status': 'open',
              'visit_date': '2026-12-22', 'services': '', 'customer_price_mode': 'works', 'customer_kopeks': 35000,
              'payments': [{'name': 'Synthetic contractor', 'kopeks': 1500}], 'allocations': [],
              'works': [{'id': 'bbbbbbbb-bbbb-4bbb-8bbb-000000000231', 'name': 'Бампер', 'kind': 'work',
                         'wrapping': False, 'price_kopeks': 35000,
                         'payments': [{'mechanic_id': ME, 'name': 'Test Mechanic', 'kopeks': 4000}]}]}
    transactions = []

    def rpc(method, args):
        if method == 'garage_custom_orders':
            data = record if args.get('p_order_id') else [record]
        elif method == 'garage_save_custom_order':
            assert args['p_order_id'] == order_id and args['p_expected_version'] == record['version']
            assert args['p_request_id']
            transactions.append(args)
            record.update(args['p_order'], version=record['version'] + 1)
            data = record
        elif method == 'garage_owner_order_note':
            data = {'note': '', 'version': 0}
        elif method == 'garage_staff':
            data = [{'id': ME, 'name': 'Test Mechanic'}]
        else:
            data = [] if method != 'garage_owner_gift_offer' else None
        return {'data': data, 'error': None}

    context, page, errors, live = smoke.new_page(browser, {})
    try:
        page.expose_function('__garageRpcFixture', rpc)
        page.goto(base + '/index.html#orders/custom-' + order_id)
        card = page.get_by_role('dialog', name='Карточка заказа')
        card.get_by_role('button', name='Цены', exact=True).click()
        prices = card.get_by_role('complementary', name='Сводка стоимости')
        expect(prices.get_by_label('Способ расчёта')).to_have_value('works')
        card.get_by_label('Цена · Бампер').fill('365,12')
        expect(prices.locator('.visit-price-total')).to_contain_text('365,12')
        prices.get_by_label('Способ расчёта').select_option('manual')
        prices.get_by_label('Сумма для клиента, BYN').fill('430,25')
        card.get_by_role('button', name='Сохранить заказ', exact=True).click()
        expect(card.get_by_text('Кастомный заказ сохранён.', exact=True)).to_be_visible()
        assert record['customer_kopeks'] == 43025 and record['works'][0]['price_kopeks'] == 36512
        page.reload()
        card.get_by_role('button', name='Цены', exact=True).click()
        expect(prices.get_by_label('Способ расчёта')).to_have_value('manual')
        expect(prices.get_by_label('Сумма для клиента, BYN')).to_have_value('430,25')
        card.get_by_role('button', name='Оплата механиков', exact=True).click()
        expect(card.get_by_label('Сумма начисления, BYN')).to_have_value('40,00')
        expect(card.get_by_label('Имя исполнителя 1')).to_have_value('Synthetic contractor')
        card.get_by_role('button', name='Обзор', exact=True).click()
        card.get_by_role('button', name='Принять и закрыть заказ', exact=True).click()
        expect(card.locator('.owner-visit-heading .visit-status')).to_have_text('Закрыт')
        assert record['status'] == 'closed' and len(transactions) == 2
        assert record['payments'] == [{'name': 'Synthetic contractor', 'kopeks': 1500}]
        card.get_by_role('button', name='Оплата механиков', exact=True).click()
        expect(card.get_by_role('link', name='Открыть отчёт')).to_have_attribute('href', '#reports?visit=custom-' + order_id)
        assert not errors and not live, (errors, live)
    finally:
        context.close()


def check_running_edit_conflict(browser, base):
    existing = order(181)
    context, page, errors, live = smoke.new_page(browser, {'orders': [existing]})
    page.goto(base + '/index.html#orders')
    smoke.ready(page, 'Test Owner')
    expand(page, '[data-order-id]').get_by_role('button', name='Изменить заказ', exact=True).click()
    add_work(page, 'W09')
    add_work(page, 'W03')
    expect(page.locator('#new-work-W01')).to_have_count(0)
    page.get_by_label('Цвет (необязательно)', exact=True).fill('Local')
    page.evaluate("""() => {
        const order = __garageOrderState.orders[0];
        order.version++;
        order.colour = 'Remote';
        order.tasks[0].status = 'in_progress';
    }""")
    save = page.get_by_role('button', name='Сохранить изменения', exact=True)
    save.click()
    conflict = page.locator('.new-order-form .ledger-conflict')
    expect(conflict.locator('select')).to_have_count(1)
    expect(conflict.locator('select')).to_have_value('remote')
    conflict.locator('select').select_option('mine')
    conflict.get_by_role('button', name='Применить к актуальной версии').click()
    existing_hood = page.locator('.owner-edit-selected li').filter(has=page.locator('#new-work-W01'))
    expect(existing_hood).to_be_visible()
    expect(existing_hood.get_by_role('button', name='Убрать работу')).to_have_count(0)
    expect(page.locator('#new-work-W03')).to_have_count(0)
    expect(page.locator('#new-work-W09')).to_be_visible()
    save.click()
    expect(page.locator('.new-order-form')).to_have_count(0)
    first, retry = [call['args'] for call in calls(page, 'garage_save_team_order')]
    assert first['p_expected_version'] == 1 and retry['p_expected_version'] == 2
    assert retry['p_order']['colour'] == 'Local' and retry['p_request_id'] != first['p_request_id']
    assert {t['work_code'] for t in retry['p_tasks']} == {'W01', 'W09'}
    assert next(t for t in retry['p_tasks'] if t['work_code'] == 'W01')['id'] == existing['tasks'][0]['id']
    finish(context, errors, live)


def check_new_work_conflict(browser, base):
    existing = order(183)
    context, page, errors, live = smoke.new_page(browser, {'orders': [existing]})
    page.goto(base + '/index.html#orders')
    smoke.ready(page, 'Test Owner')
    expand(page, '[data-order-id]').get_by_role('button', name='Изменить заказ', exact=True).click()
    page.get_by_role('combobox', name='Группа автомобилей', exact=True).select_option('VG01')
    page.evaluate("""() => {
        const order = __garageOrderState.orders[0];
        order.version++;
        order.tasks.push({ ...order.tasks[0], id: 'bbbbbbbb-bbbb-4bbb-8bbb-000000000099',
                           work_code: 'W05', work_name: 'крылья целиком (2шт)' });
    }""")
    save = page.get_by_role('button', name='Сохранить изменения', exact=True)
    save.click()
    page.get_by_role('button', name='Применить к актуальной версии').click()
    added = page.locator('.owner-edit-selected li').filter(has=page.locator('#new-work-W05'))
    expect(added).to_be_visible()
    expect(added.get_by_role('button', name='Убрать работу')).to_be_enabled()
    save.click()
    expect(page.locator('.new-order-form [role=alert]')).to_contain_text('крылья целиком')
    assert len(calls(page, 'garage_save_team_order')) == 1
    added.get_by_role('button', name='Убрать работу').click()
    expect(added).to_have_count(0)
    save.click()
    expect(page.locator('.new-order-form')).to_have_count(0)
    retry = calls(page, 'garage_save_team_order')[-1]['args']
    assert retry['p_order']['vehicle_group_code'] == 'VG01'
    assert [work['work_code'] for work in retry['p_tasks']] == ['W01']
    finish(context, errors, live)


def check_existing_gift_version(browser, base):
    works = [task(), task('W19', number=2), task('W09', number=3)]
    quote = [{'task_id': work['id'], 'work_code': work['work_code'], 'private_version': version,
              'catalogue_kopeks': 10000} for work, version in zip(works, [2, 4, 7])]
    context, page, errors, live = smoke.new_page(browser, {
        'orders': [order(182, tasks=works)],
        'giftOffer': {'work_code': 'W09', 'qualifying_count': 2},
        'quote': {'status': 'priced', 'items': quote},
        'rpcErrors': {'garage_save_order_with_gift': {'message': 'Lost response', 'code': '08006', 'times': 2}},
    })
    page.goto(base + '/index.html#orders')
    smoke.ready(page, 'Test Owner')
    expand(page, '[data-order-id]').get_by_role('button', name='Изменить заказ', exact=True).click()
    page.get_by_role('button', name='Выбрать подарок', exact=True).click()
    page.get_by_role('button', name='Добавить подарок', exact=True).click()
    expect(page.locator('.order-price-preview [data-price-kind="effective"]')).to_contain_text('200,00 BYN')
    for _ in range(2):
        page.get_by_role('button', name='Сохранить изменения', exact=True).click()
        expect(page.locator('.new-order-form [role=alert]')).to_contain_text('Не удалось подтвердить')
    first, retry = [call['args'] for call in calls(page, 'garage_save_order_with_gift')]
    assert first == retry and first['p_request_id']
    assert first['p_gift_expected_version'] == 7 and first['p_expected_version'] == 1
    assert not calls(page, 'garage_save_team_order')
    finish(context, errors, live)


def check_gift_conflict(browser, base):
    for case in ('confirm', 'decline', 'already_saved', 'price_only', 'lost_offer'):
        tasks = [task(), task('W19', number=2)]
        gift_work = task('W09', number=3)
        if case == 'price_only':
            tasks.append(gift_work)
        context, page, errors, live = smoke.new_page(browser, {
            'orders': [order(184, tasks=tasks)], 'giftOffer': {'work_code': 'W09', 'qualifying_count': 2},
            'rpcErrors': {'garage_save_order_with_gift': {'message': 'Stale review', 'code': '40001'}},
        }, {'width': 320 if case == 'already_saved' else 1440, 'height': 850})
        page.goto(base + '/index.html#orders')
        smoke.ready(page, 'Test Owner')
        expand(page, '[data-order-id]').get_by_role('button', name='Изменить заказ', exact=True).click()
        page.get_by_role('button', name='Выбрать подарок', exact=True).click()
        page.get_by_role('button', name='Добавить подарок', exact=True).click()
        form = page.locator('.new-order-form')
        total = form.locator('.order-price-preview [data-price-kind="effective"]')
        expect(total).to_contain_text('200,00 BYN')
        page.evaluate("""([scenario, work]) => {
            const order = __garageOrderState.orders[0];
            if (scenario !== 'price_only') {
                order.version++;
                order.colour = 'Remote';
            }
            if (scenario === 'already_saved') order.tasks.push(work);
            if (scenario === 'lost_offer') order.tasks.pop();
            if (scenario === 'price_only') {
                __garageTest.quote = {status: 'priced', items: order.tasks.map(t => ({
                    task_id: t.id, work_code: t.work_code, private_version: t.id === work.id ? 8 : 0,
                    catalogue_kopeks: t.id === work.id ? 3456 : 10000
                }))};
            }
        }""", [case, gift_work])
        save = form.get_by_role('button', name='Сохранить изменения', exact=True)
        save.click()
        form.get_by_role('button', name='Применить к актуальной версии').click()
        if case == 'lost_offer':
            expect(page.locator('#new-work-W09')).to_have_count(0)
        else:
            expect(save).to_be_disabled()
            form.evaluate('(element) => element.requestSubmit()')
            assert not calls(page, 'garage_save_team_order')
            assert len(calls(page, 'garage_save_order_with_gift')) == 1
            expect(total).to_contain_text('234,56 BYN' if case == 'price_only' else '300,00 BYN')
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1')
            if case in ('confirm', 'price_only'):
                form.get_by_role('button', name='Подтвердить подарок', exact=True).click()
                expect(total).to_contain_text('200,00 BYN')
                page.evaluate("""() => {
                    __garageTest.rpcErrors.garage_save_order_with_gift =
                        {message: 'Lost response', code: '08006', times: 2};
                }""")
                save.click()
                expect(form.get_by_role('alert')).to_contain_text('Не удалось подтвердить')
                first, retry = [c['args'] for c in calls(page, 'garage_save_order_with_gift')]
                assert retry['p_request_id'] != first['p_request_id']
                assert retry['p_gift_expected_version'] == (8 if case == 'price_only' else 0)
                assert retry['p_expected_version'] == (1 if case == 'price_only' else 2)
                assert not calls(page, 'garage_save_team_order')
                finish(context, errors, live)
                continue
            decline = 'Оставить работу по текущей цене' if case == 'already_saved' else 'Убрать работу'
            form.get_by_role('button', name=decline, exact=True).click()
        save.click()
        expect(form).to_have_count(0)
        [request] = calls(page, 'garage_save_team_order')
        kept = [work for work in request['args']['p_tasks'] if work['work_code'] == 'W09']
        assert [work['id'] for work in kept] == ([gift_work['id']] if case == 'already_saved' else [])
        assert request['args']['p_order']['colour'] == 'Remote'
        finish(context, errors, live)


def check_incompatible_gift(browser, base):
    existing = order(185, tasks=[task(), task('W19', number=2)])
    context, page, errors, live = smoke.new_page(browser, {
        'orders': [existing], 'giftOffer': {'work_code': 'W03', 'qualifying_count': 2},
    })
    page.goto(base + '/index.html#orders')
    smoke.ready(page, 'Test Owner')
    expand(page, '[data-order-id]').get_by_role('button', name='Изменить заказ', exact=True).click()
    form = page.locator('.new-order-form')
    # Accept the suggested action if offered, then verify the original pending work cannot disappear.
    offer = form.get_by_role('button', name='Выбрать подарок', exact=True)
    expect(form.locator('.order-price-preview [data-price-kind="effective"]')).to_contain_text('200,00 BYN')
    if offer.is_visible():
        offer.click()
        page.get_by_role('button', name='Добавить подарок', exact=True).click()
    expect(page.locator('#new-work-W01')).to_be_visible()
    expect(offer).to_have_count(0)
    add_work(page, 'W09')
    expect(offer).to_have_count(0)
    form.get_by_role('button', name='Сохранить изменения', exact=True).click()
    expect(form).to_have_count(0)
    [request] = calls(page, 'garage_save_team_order')
    assert {work['work_code'] for work in request['args']['p_tasks']} == {'W01', 'W19', 'W09'}
    assert not calls(page, 'garage_save_order_with_gift')
    finish(context, errors, live)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--directory',type=Path,default=ROOT/'dist')
    parser.add_argument('--output',type=Path,required=True)
    parser.add_argument('--chromium',required=True)
    parser.add_argument('--before-directory',type=Path)
    parser.add_argument('--capture-script',type=Path)
    run(parser.parse_args())
