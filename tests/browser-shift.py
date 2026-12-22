"""Check the unified mechanic board, inline work, scoped updates and handoff on a built release."""
import argparse
import base64
import copy
import importlib.util
from pathlib import Path
import re

from playwright.sync_api import expect, sync_playwright
from order_browser_helpers import check_decision_buttons, navigate_section, open_visit

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('garage_browser_smoke', ROOT / 'tests/browser-smoke.py')
smoke = importlib.util.module_from_spec(spec)
spec.loader.exec_module(smoke)
ME = '11111111-1111-4111-8111-111111111111'
PEER = '22222222-2222-4222-8222-222222222222'


def fixture():
    def task(key, name, assigned=None):
        return {'id': key, 'work_name': name, 'work_code': 'W01', 'version': 1, 'status': 'pending',
                'participants': [{'mechanic_id': assigned, 'status': 'assigned', 'name': 'Иван' if assigned == ME else 'Олег'}] if assigned else []}

    def order(key, source, jobs):
        return {'id': key, 'order_number': 'GS-' + key, 'vehicle': 'Повторный автомобиль', 'source': source,
                'priority': 'normal', 'status': 'published', 'version': 1, 'vin': 'TEST0000000000001',
                'created_at':'2026-11-18T08:00:00Z','tasks': jobs}

    return {'userId': ME, 'profile': {'id': ME, 'name': 'Иван', 'role': 'mechanic'},
            'staff': [{'id': ME, 'name': 'Иван', 'color': '#135286'}, {'id': PEER, 'name': 'Олег', 'color':'#884422'}],
            'orders': [order('011','owner',[task('assigned','Капот',ME),task('private','Чужое поручение',PEER)]),
                       order('012','owner',[task('other','Полностью закрытый заказ',PEER)]),
                       {**order('013','manager',[task('glass','Задняя полусфера'),task('doors','Двери')]),
                        'planned_date':'2026-11-23'},
                       {**order('014','manager',[task('check','Осмотр кромки')]), 'due_date':'2026-11-19'}]}


def calls(page, rpc):
    return page.evaluate("(rpc) => __garageCalls.filter(c => c.name === rpc).map(c => c.args)", rpc)


def check_card_layout(browser, base, output):
    data = fixture()
    order = data['orders'][2]
    order.update(vehicle='Belgee X50', manager_label='Тестовый автор заказа')
    order['tasks'][0].update(work_code='W19', options={'tint_percent': 15})
    long_name = 'Очистка и полировка верхней кромки рядом с задней дверью'
    order['tasks'].append({**order['tasks'][1], 'id': 'edge', 'work_name': long_name})
    context, page, errors, live = smoke.new_page(browser, data)
    try:
        for width in (320, 1440):
            page.set_viewport_size({'width': width, 'height': 900})
            page.goto(base + '/index.html#manager-orders')
            card = page.locator('[data-vehicle-id="013"]')
            summary = card.locator('.mb-summary')
            rows = summary.locator('.mb-summary-task')
            expect(rows).to_have_text(['Задняя полусфера · 15%', 'Двери', long_name])
            expect(summary.locator('.mb-summary-more')).to_have_count(0)
            expect(card).not_to_contain_text(order['manager_label'])
            expect(card).not_to_contain_text('Заказ менеджера')
            toggle = card.locator('.mb-order')
            date = toggle.locator('time')
            expect(date).to_have_attribute('datetime', '2026-11-23')
            assert date.evaluate("el => parseFloat(getComputedStyle(el).fontSize)") >= 14
            assert date.bounding_box()['y'] > toggle.locator('strong').bounding_box()['y']
            assert rows.evaluate_all('''items => items.every(item =>
              parseFloat(getComputedStyle(item).fontSize) >= 13 && item.scrollWidth <= item.clientWidth)''')
            assert toggle.evaluate('''btn => {
              const style = getComputedStyle(btn);
              return parseFloat(style.borderRadius) >= 10 && parseFloat(style.borderTopWidth) >= 1 &&
                style.backgroundColor !== getComputedStyle(btn.closest('.mechanic-space')).backgroundColor;
            }''')
            expect(toggle).not_to_contain_text('Запись')
            assert date.evaluate("el => getComputedStyle(el,'::before').content==='none'")
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
            if output:
                card.screenshot(path=output / f'mechanic-collapsed-{width}.png')
            rows.last.click()
            expect(toggle).to_have_attribute('aria-expanded', 'true')
            expect(summary).to_have_count(0)
            tasks = card.locator('.mb-work-main').get_by_role('checkbox')
            expect(tasks).to_have_count(3)
            assert all(box.bounding_box()['height'] >= 44 for box in tasks.all())
            if output:
                card.screenshot(path=output / f'mechanic-expanded-{width}.png')
            toggle.focus()
            toggle.press('Space')
            expect(summary).to_be_visible()
        assert not errors and not live, (errors, live)
    finally:
        context.close()


def check_long_preview(browser, base):
    data = fixture()
    order = data['orders'][2]
    original = order['tasks'][:]
    extra_names = ['Осмотр фар', 'Полировка порогов', 'Защита бампера', 'Ручки дверей',
                   'Контроль покрытия', 'Защита стоек', 'Тонировка боковых стёкол']
    order['tasks'].extend({**original[1], 'id': f'work-{index}', 'work_name': name}
                          for index, name in enumerate(extra_names))
    expected_names = [task['work_name'] for task in order['tasks']]
    context, page, errors, live = smoke.new_page(browser, data)
    try:
        for width in (320, 1440):
            page.set_viewport_size({'width': width, 'height': 900})
            page.goto(base + '/index.html#manager-orders')
            card = page.locator('[data-vehicle-id="013"]')
            toggle = card.locator('.mb-order')
            summary = card.locator('.mb-summary')
            names = summary.locator('.mb-summary-task')
            more = summary.locator('.mb-summary-more')
            expect(names).to_have_text(expected_names[:2])
            expect(more.locator('[aria-hidden]')).to_have_text('+7')
            expect(toggle).to_have_accessible_description(re.compile('Ещё 7 работ'))
            expect(card.get_by_text(expected_names[-1], exact=True)).to_have_count(0)
            more.click()
            expect(toggle).to_have_attribute('aria-expanded', 'true')

            expect(page.get_by_role('searchbox')).to_have_count(0)
            expect(page.get_by_role('combobox', name='Дата заказа')).to_have_count(0)
            expect(card.locator('.mb-work-name')).to_have_text(expected_names)
            checkbox = card.get_by_role('checkbox', name=expected_names[-1], exact=True)
            expect(checkbox).to_be_enabled()
            assert checkbox.bounding_box()['height'] >= 44
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')

            toggle.press('Enter')
            expect(names).to_have_text(expected_names[:2])
            expect(page.locator('[data-vehicle-id]')).to_have_count(3)
        assert not errors and not live, (errors, live)
    finally:
        context.close()


def check_updates(browser, base):
    for realtime_available in (True, False):
        data = fixture()
        data['realtimeUnavailable'] = not realtime_available
        context, page, errors, live = smoke.new_page(browser, data, {'width':390,'height':844})
        try:
            page.clock.install(time='2026-11-19T09:00:00Z')
            page.goto(base + '/index.html#manager-orders/013')
            card = open_visit(page, '013')
            row = card.locator('[data-task-id="glass"]')
            box = row.get_by_role('checkbox')
            expect(box).to_be_enabled()
            subscribed = page.evaluate("__garageCalls.find(c => c.method === 'channel.on' && c.options.table === 'garage_board_updates')")
            assert subscribed['options']['filter'] == 'recipient_id=eq.' + ME and subscribed['options']['schema'] == 'public'
            # Freeze foreground timers so a successful invalidation cannot be confused with a poll.
            page.clock.pause_at('2026-11-19T09:00:02Z')
            page.evaluate("""([peer]) => {
                const visit = __garageOrderState.orders.find(o => o.id === '013');
                const task = visit.tasks[0];
                task.status = 'completed'; task.completed_at = new Date().toISOString(); task.version++; visit.version++;
                task.participants = [{mechanic_id: peer, name:'Олег', status:'confirmed', color:'#884422', confirmed_at:task.completed_at}];
                __garageBoardSignal({recipient_id:peer, revision:1});
            }""", [PEER])
            marker = row.locator(f'[data-mechanic-id="{PEER}"]')
            page.clock.run_for(50)
            expect(marker).to_have_count(0)
            page.evaluate("(recipient_id) => __garageBoardSignal({recipient_id, revision:2})", ME)
            page.clock.run_for(150)
            if realtime_available:
                expect(marker).to_be_visible(timeout=1000)
            else:
                expect(marker).to_have_count(0)
                page.clock.run_for(3500)
                expect(marker).to_be_visible()
            expect(box).to_be_enabled()
            assert not errors and not live, (errors, live)
        finally:
            context.close()


def check_history_order(browser, base):
    data = fixture()
    older, recent = data['orders'][2:]

    def completed(task, at):
        return {**task, 'status': 'completed', 'completed_at': at,
                'participants': [{'mechanic_id': ME, 'name': 'Иван', 'status': 'confirmed', 'confirmed_at': at}]}

    old_tasks = [completed(older['tasks'][0], '2026-11-20T18:00:00Z'),
                 completed(older['tasks'][1], '2026-11-20T20:00:00Z')]
    older.update(status='closed', planned_date='2026-11-24', tasks=old_tasks)
    recent.update(status='closed', tasks=[completed(recent['tasks'][0], '2026-11-20T20:30:00Z')])
    handed = {**recent, 'id': '015', 'order_number': 'GS-015', 'tasks': [
        {**recent['tasks'][0], 'id': 'handed'}],
        'vehicle_workflow': {'state': 'closed', 'handed_by': ME, 'handed_at': '2026-11-20T21:30:00Z'}}
    undated = {**recent, 'id': '016', 'order_number': 'GS-016', 'due_date': None,
               'tasks': [completed({**recent['tasks'][0], 'id': 'undated'}, None)]}
    data['orders'] += [undated, handed]
    context, page, errors, live = smoke.new_page(browser, data, {'width': 390, 'height': 844})
    try:
        page.goto(base + '/index.html#history')
        visits = page.locator('[data-vehicle-id]')
        expect(visits).to_have_count(4)
        assert visits.evaluate_all("cards => cards.map(card => card.dataset.vehicleId)") == ['015', '014', '013', '016']
        expect(visits.nth(0).locator('time').first).to_have_attribute('datetime', '2026-11-21')
        expect(visits.nth(2).locator('time').first).to_have_attribute('datetime', '2026-11-20')
        expect(visits.nth(2)).to_contain_text('Ваша отметка')
        expect(visits.nth(3)).to_contain_text('Дата не указана')
        expect(page.locator('.mb-history-day')).to_have_text(['сб, 21.11.2026 1', 'пт, 20.11.2026 2', 'Дата не указана 1'])
        card = page.locator('[data-vehicle-id="013"]')
        expect(card.locator('.mb-summary-task .mb-work-name')).to_have_text(['Двери · Оклейка', 'Задняя полусфера · Оклейка'])
        expanded = open_visit(page, '013')
        expect(expanded.locator('.mb-history-work .mb-work-name')).to_have_text(['Двери · Оклейка', 'Задняя полусфера · Оклейка'])
        page.locator('.mechanic-back').click()
        search = page.get_by_role('searchbox', name='Поиск по автомобилю, VIN или работе')
        search.fill('Двери')
        expect(visits).to_have_count(1)
        expect(card.locator('.mb-history-match')).to_have_text('Совпавшая работа · Двери')
        page.get_by_role('combobox', name='Дата заказа').select_option('2026-11-20')
        open_visit(page, '013')
        page.locator('.mechanic-back').click()
        expect(search).to_have_value('Двери')
        expect(page.get_by_role('combobox', name='Дата заказа')).to_have_value('2026-11-20')
        assert not errors and not live, (errors, live)
    finally:
        context.close()


def check_handoff(browser, base, output=None):
    data = fixture()
    data['loseInlineResponseOnce'] = ['garage_check_work', 'garage_uncheck_work', 'garage_submit_work']
    data['orders'][2]['instructions'] = 'Сохранить общие указания к заказу.'
    context, page, errors, live = smoke.new_page(browser, data, {'width':390,'height':844})
    try:
        page.goto(base + '/index.html#assigned/assigned')
        expect(page.locator('[data-shift-target="011"]')).to_have_attribute('aria-expanded', 'true')
        page.goto(base + '/index.html#shift')
        expect(page.locator('[data-vehicle-id="011"]')).to_be_visible()
        expect(page.locator('[data-vehicle-id="012"]')).to_have_count(0)
        mine = open_visit(page, '011')
        expect(mine.get_by_text('Чужое поручение', exact=True)).to_have_count(0)
        expect(mine.locator('[data-task-id="assigned"]').get_by_role('checkbox')).to_be_enabled()
        navigate_section(page, 'Мои работы')
        visits = page.locator('[data-vehicle-id]')
        expect(visits).to_have_count(3)
        expect(visits.nth(0)).to_have_attribute('data-vehicle-id', '011')
        expect(visits.nth(1)).to_have_attribute('data-vehicle-id', '014')
        expect(visits.nth(1).locator('time')).to_have_attribute('datetime', '2026-11-19')
        expect(visits.nth(2).locator('time')).to_have_attribute('datetime', '2026-11-23')
        shared = page.locator('[data-vehicle-id="013"], [data-vehicle-id="014"]')
        assert shared.evaluate_all("""rows => rows.length === 2 && rows.every(row =>
          getComputedStyle(row.querySelector('time'), '::before').content === 'none' &&
          parseFloat(getComputedStyle(row.querySelector('time')).fontWeight) >= 650)""")
        expect(visits.nth(1).locator('time')).to_contain_text('Срок')
        expect(visits.nth(2).locator('time')).not_to_contain_text('Запись')
        card = open_visit(page, '013')
        row = card.locator('[data-task-id="glass"]')
        box = row.get_by_role('checkbox')
        context.set_offline(True)
        expect(box).to_be_disabled()
        context.set_offline(False)
        expect(box).to_be_enabled()
        box.focus()
        page.keyboard.press('Space')
        retry = page.get_by_role('button', name='Проверить отправку', exact=True)
        retry.click()
        expect(row.locator(f'[data-mechanic-id="{ME}"]')).to_be_visible()
        writes = calls(page, 'garage_check_work')
        assert len(writes) == 2 and writes[0] == writes[1] and writes[0]['p_task_id'] == 'glass', writes
        expect(box).to_be_checked()
        expect(box).to_be_enabled()
        give_back = card.get_by_role('button', name='Передать с остатком', exact=True)
        # A stale removal must leave the current participant in place until the mechanic reviews and tries again.
        page.evaluate("__garageOrderState.orders.find(o => o.id === '013').tasks[0].version++")
        box.click()
        expect(card.get_by_text('Заказ изменился. Проверьте обновлённые работы.', exact=False)).to_be_visible()
        expect(box).to_be_checked()
        expect(row.locator(f'[data-mechanic-id="{ME}"]')).to_be_visible()
        card.get_by_role('button', name='Закрыть', exact=True).click()
        page.evaluate("__garageTest.rpcDelays = {garage_uncheck_work: 250}")
        box.focus()
        page.keyboard.press('Space')
        expect(box).not_to_be_checked()
        expect(box).to_be_disabled()
        expect(box).to_have_attribute('aria-busy', 'true')
        retry.click()
        expect(box).not_to_be_checked()
        expect(box).to_be_enabled()
        expect(row.locator(f'[data-mechanic-id="{ME}"]')).to_have_count(0)
        expect(give_back).to_have_count(0)
        undos = calls(page, 'garage_uncheck_work')
        assert len(undos) == 3 and undos[0]['p_expected_version'] == 2 and undos[1]['p_expected_version'] == 3
        assert undos[1] == undos[2] and undos[1]['p_request_id'] != undos[0]['p_request_id']
        expect(box).to_be_focused()
        page.keyboard.press('Space')
        expect(box).to_be_checked()
        expect(box).to_be_focused()
        give_back.click()
        form = card.locator('form.vehicle-handoff')
        expect(form.get_by_role('heading', name='Передача владельцу')).to_be_focused()
        cancel = form.get_by_role('button', name='Отмена', exact=True)
        submit = form.get_by_role('button', name='Передать с остатком', exact=True)
        for width in (320, 1440):
            page.set_viewport_size({'width': width, 'height': 900})
            check_decision_buttons(page, cancel, submit)
            submit.focus()
            if output:
                card.screenshot(path=output / f'mechanic-handoff-{width}.png')
        page.set_viewport_size({'width': 390, 'height': 844})
        expect(card.locator('[data-task-id="glass"]')).to_be_hidden()
        expect(form.get_by_text('Двери', exact=True)).to_be_visible()
        completed = form.locator('details').filter(has_text='Задняя полусфера')
        expect(completed.locator('summary')).to_be_visible()
        expect(completed.get_by_text('Задняя полусфера', exact=True)).to_be_visible()
        expect(form.get_by_text('После передачи изменить отметки можно', exact=False)).to_be_visible()
        completed.locator('summary').click()
        expect(completed.get_by_text('Задняя полусфера', exact=True)).to_be_hidden()
        completed.locator('summary').click()
        expect(completed.get_by_text('Задняя полусфера', exact=True)).to_be_visible()
        for width, height in [(320, 568), (390, 844), (768, 900), (1024, 800), (1440, 900)]:
            page.set_viewport_size({'width': width, 'height': height})
            expect(submit).to_be_in_viewport(ratio=1)
            assert submit.evaluate('''button => {
              const rect = button.getBoundingClientRect();
              return button.contains(document.elementFromPoint(rect.x + rect.width/2, rect.y + rect.height/2));
            }''')
        page.set_viewport_size({'width': 390, 'height': 844})
        cancel.click()
        expect(give_back).to_be_focused()
        give_back.click()
        note = form.get_by_label('Комментарий владельцу')
        note.fill('Перепроверить кромку на дверях')
        context.set_offline(True)
        expect(submit).to_be_disabled()
        page.evaluate("__garageOrderState.orders.find(order => order.id === '013').version++")
        context.set_offline(False)
        verify = form.get_by_role('button', name=re.compile('проверил изменения', re.I))
        expect(verify).to_be_visible()
        expect(note).to_have_value('Перепроверить кромку на дверях')
        verify.click()
        submit.click()
        retry.click()
        writes = calls(page, 'garage_submit_work')
        assert len(writes) == 2 and writes[0] == writes[1] and writes[0]['p_note'] == 'Перепроверить кромку на дверях', writes
        assert not calls(page, 'garage_vehicle_action') and not calls(page, 'garage_team_action')
        assert not [name for name in ('garage_manager_intakes','garage_staff','garage_pay_worklist','garage_order_financials','garage_owner_review_prices') if calls(page,name)]
        assert not re.search(r'BYN|НДС|€', page.locator('body').inner_text())
        navigate_section(page, 'История')
        history = open_visit(page, '013')
        history.get_by_text('Комментарий при передаче', exact=True).click()
        expect(history.get_by_text('Перепроверить кромку на дверях', exact=True)).to_be_visible()
        expect(history.get_by_role('checkbox')).to_have_count(0)
        page.evaluate("""() => {
            const order = __garageOrderState.orders.find(item => item.id === '013');
            Object.assign(order.vehicle_workflow, {
                state: 'available', holder_id: null, return_note: 'Закончить работу на дверях.'
            });
            order.version++;
            document.dispatchEvent(new Event('visibilitychange'));
        }""")
        navigate_section(page, 'Мои работы')
        returned = open_visit(page, '013')
        expect(visits.first).to_have_attribute('data-vehicle-id', '013')
        expect(returned.get_by_text('Возвращён владельцем', exact=True)).to_be_visible()
        owner_note = returned.get_by_role('region', name='Комментарий владельца', exact=True)
        expect(owner_note.get_by_text('Закончить работу на дверях.', exact=True)).to_be_visible()
        instructions = returned.get_by_text('Сохранить общие указания к заказу.', exact=True)
        expect(instructions).to_be_hidden()
        returned.get_by_text('Указания и заметки', exact=True).click()
        expect(instructions).to_be_visible()
        expect(returned.get_by_text('Закончить работу на дверях.', exact=True)).to_have_count(1)
        expect(returned.get_by_role('checkbox', name='Двери', exact=True)).to_be_enabled()
        for width in (320,390,768,1440):
            page.set_viewport_size({'width':width,'height':844})
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth'), width
        assert not errors and not live, (errors, live)
    finally:
        context.close()


def check_private_handoff(browser, base):
    data = fixture()
    order = data['orders'][0]
    own_task, peer_task = order['tasks']
    peer_task['work_name'] = 'Недоступная работа другого механика'
    peer_task['instructions'] = 'Закрытое указание для коллеги'
    data['financials'] = {'tasks': [{'task_id': peer_task['id'], 'net_amount': 123.45,
                                   'private_comment': 'Финансовый комментарий владельца'}]}
    private_values = [peer_task['work_name'], peer_task['instructions'],
                      data['financials']['tasks'][0]['private_comment']]
    context, page, errors, live = smoke.new_page(browser, data, {'width': 320, 'height': 844})

    def read_order():
        return page.evaluate("""async id => {
            const { sb } = await import('./sdk.js');
            const { data, error } = await sb.rpc('garage_list_orders');
            if (error) throw Error(error.message);
            return data.find(order => order.id === id);
        }""", order['id'])

    try:
        page.goto(base + '/index.html#my-work')
        card = open_visit(page, order['id'])
        assert 'has_unfinished_work' not in read_order()['vehicle_workflow']
        own_checkbox = card.get_by_role('checkbox', name=own_task['work_name'], exact=True)
        own_checkbox.click()
        expect(own_checkbox).to_be_checked()
        record = read_order()
        assert [task['id'] for task in record['tasks']] == [own_task['id']]
        flow = record['vehicle_workflow']
        assert flow['can_submit'] and flow['has_unfinished_work'] is True
        assert flow['completed_count'] == 1 and flow['unfinished_count'] == 0
        expect(card.get_by_role('button', name='Передать владельцу', exact=True)).to_have_count(0)
        card.get_by_role('button', name='Передать с остатком', exact=True).click()
        form = card.locator('form.vehicle-handoff')
        expect(form.get_by_text(re.compile('остались работы', re.I))).to_be_visible()
        submit = form.get_by_role('button', name='Передать с остатком', exact=True)
        expect(submit).to_be_enabled()
        for value in private_values:
            expect(page.get_by_text(value, exact=True)).to_have_count(0)
            assert value not in str(record)
        assert not re.search(r'private_comment|net_amount|effective_kopeks|123\.45', str(record))
        assert not calls(page, 'garage_order_financials')
        assert not calls(page, 'garage_submit_work')
        assert not re.search(r'BYN|НДС|123,45', card.inner_text())
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
        submit.click()
        notice = page.get_by_role('status').filter(has_text='Автомобиль передан владельцу.')
        history = notice.get_by_role('link', name='Открыть в истории', exact=True)
        expect(history).to_have_attribute('href', f'#history/{order["id"]}')
        submitted, = calls(page, 'garage_submit_work')
        assert submitted['p_order_id'] == order['id']
        flow = read_order()['vehicle_workflow']
        assert flow['state'] == 'review' and 'has_unfinished_work' not in flow
        assert [task['id'] for task in flow['handoff_tasks']] == [own_task['id']]
        history.click()
        expect(card.get_by_role('checkbox')).to_have_count(0)
        for value in private_values:
            expect(page.get_by_text(value, exact=True)).to_have_count(0)
        assert not errors and not live, (errors, live)
    finally:
        context.close()


def photo_session(browser, data):
    context, page, errors, live = smoke.new_page(browser, data)
    context.route('**/garage_stock/sdk.js', lambda route: route.fulfill(content_type='text/javascript',
        body=smoke.fake_browser_module() + """
const photos = new Map();
sb.storage = { from(bucket) {
  if (bucket !== 'garage-order-photos') throw Error('Unexpected photo bucket');
  return {
    async upload(key, blob, opts) {
      if (opts.upsert || photos.has(key)) throw Error('Photo overwrite');
      photos.set(key, blob);
      return {data:{path:key}, error:null};
    },
    async list(folder) {
      return {data:[...photos.keys()].filter(key => key.startsWith(folder + '/')).map(key =>
        ({name:key.split('/')[1], created_at:'2026-11-26T08:00:00Z'})), error:null};
    },
    async download(key) { return {data:photos.get(key), error:null}; }
  };
}};
"""))
    return context, page, errors, live


def check_photo_protocol(browser, base):
    data = fixture()
    review = data['orders'][2]
    review['vehicle_workflow'] = {'state': 'review', 'handed_by': PEER, 'holder_id': PEER}
    # Opening a review visit is allowed even when this mechanic never checked a job.
    context, page, errors, live = photo_session(browser, data)
    try:
        page.goto(base + '/index.html#history')
        card = open_visit(page, review['id'])
        expect(card.get_by_text('На проверке', exact=True)).to_be_visible()
        expect(card.get_by_role('checkbox')).to_have_count(0)
        card.locator('.mb-photos summary').click()
        with page.expect_file_chooser() as selection:
            card.get_by_role('button', name='Прикрепить фото').click()
        png = base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aTQAAAABJRU5ErkJggg==')
        selection.value.set_files({'name':'visit.png','mimeType':'image/png','buffer':png})
        expect(card.get_by_text('Фото прикреплено.', exact=True)).to_be_visible()
        card.get_by_role('button',name=re.compile(r'^Фото 1')).click()
        expect(card.get_by_role('img',name='Фотография автомобиля по заказу')).to_be_visible()
        card.get_by_role('button',name='Закрыть фото').click()
        navigate_section(page, 'Мои работы')
        other = open_visit(page, '014')
        other.locator('.mb-photos summary').click()
        other.get_by_role('button',name='Показать фотографии').click()
        expect(other.get_by_text('Фотографий пока нет.', exact=True)).to_be_visible()

        page.evaluate("""() => {
          const visit = __garageOrderState.orders.find(o => o.id === '013');
          visit.status = 'closed';
          visit.tasks[0].participants = [{mechanic_id:__garageTest.userId,status:'assigned',name:'Иван'}];
          visit.vehicle_workflow.state = 'closed';
          document.dispatchEvent(new Event('visibilitychange'));
        }""")
        page.get_by_role('link',name='История',exact=True).click()
        card = open_visit(page, '013')
        card.locator('.mb-photos summary').click()
        expect(card.get_by_role('button',name='Прикрепить фото')).to_have_count(0)
        card.get_by_role('button',name='Показать фотографии').click()
        expect(card.get_by_role('button',name=re.compile(r'^Фото 1'))).to_be_visible()
        assert not errors and not live, (errors, live)
    finally:
        context.close()


def check_owner_photos(browser, base):
    data = fixture()
    data['profile']['role'] = 'admin'
    review, closed = data['orders'][2:]
    review['vehicle_workflow'] = {'state':'review', 'handed_by':PEER, 'holder_id':PEER}
    closed['status'] = 'closed'
    context, page, errors, live = photo_session(browser, data)
    try:
        page.goto(base + '/index.html#orders/' + review['id'])
        page.get_by_role('button', name='Фото к заказу', exact=True).click()
        photos = page.get_by_role('region', name='Фотопротокол')
        with page.expect_file_chooser() as chosen:
            photos.get_by_role('button',name='Добавить фото').click()
        png = base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aTQAAAABJRU5ErkJggg==')
        chosen.value.set_files({'name':'review.png','mimeType':'image/png','buffer':png})
        expect(photos.get_by_text('Фото прикреплено.', exact=True)).to_be_visible()
        with page.expect_file_chooser() as second:
            photos.get_by_role('button',name='Добавить фото').click()
        second.value.set_files({'name':'check.png','mimeType':'image/png','buffer':png})
        expect(photos.locator('.visit-photo-tile')).to_have_count(2)
        photos.get_by_role('button',name=re.compile(r'^Фото 1')).click()
        viewer = page.get_by_role('dialog', name='Фото 1', exact=True)
        expect(viewer.get_by_role('img')).to_be_visible()
        viewer.get_by_role('button', name='Следующее фото').click()
        viewer = page.get_by_role('dialog', name='Фото 2', exact=True)
        expect(viewer.get_by_role('img')).to_be_visible()
        viewer.get_by_role('button', name='Предыдущее фото').press('ArrowLeft')
        expect(page.get_by_role('dialog', name='Фото 1', exact=True).get_by_role('img')).to_be_visible()
        page.keyboard.press('Escape')
        expect(page.get_by_role('dialog', name='Фото 1', exact=True)).to_have_count(0)
        expect(photos.get_by_role('button',name=re.compile(r'^Фото 1'))).to_be_focused()
        page.goto(base + '/index.html#orders/' + closed['id'])
        page.get_by_role('button', name='Фото', exact=True).click()
        expect(photos.get_by_text('Фотографий пока нет.')).to_be_visible()
        expect(photos.get_by_role('button',name='Добавить фото')).to_have_count(0)
        assert not errors and not live, (errors, live)
    finally:
        context.close()


def check_immediate_handoff(browser, base):
    for outcome in ('saved', 'rejected', 'changed'):
        data = fixture()
        data['rpcDelays'] = {'garage_check_work': 2400}
        if outcome == 'rejected':
            data['rpcErrors'] = {'garage_check_work': {'code': '40001', 'message': 'Task changed.'}}
        context, page, errors, live = smoke.new_page(browser, data, {'width': 390, 'height': 820})
        try:
            page.goto(base + '/index.html#my-work/014')
            card = page.locator('[data-vehicle-id="014"]')
            checkbox = card.get_by_role('checkbox', name='Осмотр кромки', exact=True)
            expect(checkbox).to_be_enabled()
            checkbox.click()
            expect(checkbox).to_be_checked(timeout=800)
            expect(checkbox).to_have_attribute('aria-busy', 'true')
            card.get_by_role('button', name='Передать владельцу', exact=True).click(timeout=800)
            form = card.locator('form.vehicle-handoff')
            form.get_by_role('button', name='Передать владельцу', exact=True).click(timeout=800)
            expect(card.get_by_role('status').filter(has_text='Сохраняем отметки')).to_be_visible(timeout=800)
            assert calls(page, 'garage_submit_work') == []
            if outcome == 'changed':
                # The check succeeds, but a colleague has changed the work under the open draft.
                page.evaluate("""() => {
                    const order = __garageOrderState.orders.find(o => o.id === '014');
                    order.tasks[0].work_name = 'Уточнённая работа';
                    order.version++;
                }""")
                expect(form.get_by_text('Уточнённая работа', exact=True)).to_be_visible(timeout=6000)
                expect(form.get_by_role('button', name='Я проверил изменения')).to_be_enabled()
                expect(form.get_by_role('button', name='Передать владельцу', exact=True)).to_be_disabled()
                assert calls(page, 'garage_submit_work') == []
            elif outcome == 'rejected':
                expect(checkbox).not_to_be_checked(timeout=6000)
                expect(page.get_by_text('Работы не удалось подтвердить или список изменился.', exact=False)).to_be_visible()
                assert calls(page, 'garage_submit_work') == []
            else:
                expect(page.get_by_text('Автомобиль передан владельцу.', exact=False)).to_be_visible(timeout=6000)
                submitted = calls(page, 'garage_submit_work')
                assert len(submitted) == 1 and submitted[0]['p_expected_version'] == 2, submitted
            assert not errors and not live, (errors, live)
        finally:
            context.close()


def check_wrapping_and_comment(browser, base):
    data = fixture()
    data['loseInlineResponseOnce'] = ['garage_set_wrapping_stage', 'garage_comment_order']
    visit = data['orders'][2]
    visit.update(vehicle='Тестовый X50', colour='Синий', vin='TEST0000000000052', order_number='G-000034',
                 manager_comment='Оставить ключи у стойки')
    visit['alfort_source'] = {'profile': 'alfort_v1', 'completion': 'FALSE', 'location': 'Пост 2',
                             'handover': 'После обеда', 'wrapping_note': 'Уточнить оттенок плёнки'}
    other = data['orders'][3]
    other['alfort_source'] = {'profile': 'alfort_v1', 'completion': True}
    private = data['orders'][0]
    private['alfort_source'] = {'profile': 'alfort_v1', 'completion': ''}
    peer = {'mechanic_id': PEER, 'name': 'Олег', 'status': 'confirmed', 'confirmed_at': '2026-11-18T08:30:00Z'}
    first, second = visit['tasks']
    first.update(work_name='Капот', stages={'prep': {'participants': [peer]}, 'heat': {'participants': [peer]}})
    second.update(work_code='W02', work_name='Передний бампер')
    visit['tasks'] += [
        {**second, 'id': 'tint', 'work_code': 'W19', 'work_name': 'Тонировка'},
        {**second, 'id': 'legacy-prep', 'work_code': 'OPS_PREP', 'work_name': 'Служебная подготовка'},
    ]
    other['tasks'][0]['work_code'] = 'W19'
    context, page, errors, live = smoke.new_page(browser, data, {'width': 390, 'height': 844})
    try:
        page.goto(base + '/index.html#my-work')
        queue = page.get_by_role('region', name='Очередь заказов')
        for key in ('013', '011', '014'):
            expect(queue.locator(f'[data-vehicle-id="{key}"] .alfort-preview-item')).to_have_count(2)
        expect(queue).not_to_contain_text(re.compile(r'Готовность в таблице|Не отмечено|Моё участие|Запись'))
        expect(queue.locator('[data-vehicle-id="013"] .mb-vin')).to_have_text('VIN …0052')
        expect(queue.locator('[data-vehicle-id="013"] .mb-car-colour i')).to_be_visible()
        expect(queue.locator('[data-vehicle-id="013"] .alfort-preview')).to_contain_text('Пост 2')
        expect(queue).not_to_contain_text(re.compile(r'G-000034|TRUE|FALSE'))
        expect(page.get_by_role('region', name='В работе', exact=True)).to_have_count(0)
        card = open_visit(page, '013')
        expect(card).not_to_have_class(re.compile('is-personal'))
        expect(card.locator('[data-alfort-column="I"]')).to_have_count(0)
        expect(card.locator('[data-alfort-column="J"]')).to_contain_text('Пост 2')
        expect(card.locator('[data-alfort-column="K"]')).to_contain_text('После обеда')
        expect(card.get_by_role('region', name='Комментарий к Заказу')).to_contain_text(visit['manager_comment'])
        expect(card.get_by_role('region', name='Комментарий к Заказу')).not_to_contain_text('Уточнить оттенок')
        expect(card.locator('.mb-jobs-heading .job-progress')).to_contain_text('0/3')
        expect(card.locator('.mb-work-main .mb-work-name')).to_have_text(['Капот', 'Передний бампер', 'Тонировка'])
        expect(card.get_by_role('button', name='Этапы · Тонировка')).to_have_count(0)
        group = card.get_by_role('group', name='Общие этапы оклейки')
        prep = group.get_by_role('checkbox', name='Подготовка', exact=True)
        heat = group.get_by_role('checkbox', name='Загрев', exact=True)
        first_row = card.locator('[data-task-id="glass"]')
        first_row.get_by_role('button', name='Этапы · Капот').click()
        first_prep = first_row.get_by_role('checkbox', name='Подготовка', exact=True)
        expect(first_row.get_by_text('Олег', exact=True).first).to_be_visible()
        expect(prep).not_to_be_checked()
        first_prep.click()
        retry = card.get_by_role('button', name='Проверить отправку', exact=True)
        retry.click()
        sent = calls(page, 'garage_set_wrapping_stage')
        assert len(sent) == 2 and sent[0] == sent[1]
        expect(prep).to_have_attribute('aria-checked', 'mixed')
        expect(card).to_have_class(re.compile('is-personal'))
        expect(heat).not_to_be_checked()
        prep.click()
        expect(prep).to_be_checked()
        completed_prep = calls(page, 'garage_set_wrapping_stage')[-1]
        assert completed_prep['p_checked'] and completed_prep['p_task_id'] is None
        heat.click()
        expect(heat).to_be_checked()
        expect(card.locator('.mb-jobs-heading .job-progress')).to_contain_text('0/3')
        page.evaluate("""() => {
            const visit = __garageOrderState.orders.find(order => order.id === '013');
            visit.tasks[0].stages.prep.can_uncheck_work = false;
            __garageBoardSignal({recipient_id: __garageTest.userId, revision: 1});
        }""")
        expect(first_prep).to_have_count(0)
        prep.click()
        expect(prep).to_have_attribute('aria-checked', 'mixed')
        expect(heat).to_be_checked()
        page.evaluate("""([me, peer]) => {
            const [a,b,tint] = __garageOrderState.orders.find(o=>o.id==='013').tasks;
            if (a.stages.prep.participants.filter(p => p.mechanic_id===me).length !== 1 ||
                !a.stages.prep.participants.some(p => p.mechanic_id===peer) ||
                b.stages.prep.participants.some(p => p.mechanic_id===me) ||
                !b.stages.heat.participants.some(p => p.mechanic_id===me) || tint.stages)
              throw Error('wrapping mutations affected the wrong stages');
        }""", [ME, PEER])
        card.locator('.mb-comments summary').click()
        expect(card.locator('.mb-comments summary')).to_have_accessible_name('Отправить комментарий')
        comment = 'Перепроверить положение плёнки'
        form = card.locator('.mb-comments form')
        form.get_by_label('Комментарий владельцу').fill(comment)
        form.get_by_role('button', name='Отправить комментарий', exact=True).click()
        form.get_by_role('button', name='Проверить отправку').click()
        expect(form.get_by_role('status')).to_contain_text('Комментарий отправлен')
        submitted = calls(page, 'garage_comment_order')
        assert len(submitted) == 2 and submitted[0] == submitted[1]
        expect(card.locator('.mb-comments .mb-comment-list li')).to_have_count(1)
        expect(card.locator('.mb-comment-list li')).to_contain_text('Иван')
        expect(card.locator('.mb-comment-list li')).to_contain_text(comment)
        expect(card.locator('.mb-comment-list li time')).to_have_attribute('datetime', re.compile(r'^\d{4}-'))
        page.locator('.mechanic-back').click()
        active = page.get_by_role('region', name='В работе', exact=True)
        expect(active.locator('[data-active-visit]')).to_have_count(1)
        expect(active.locator('[data-active-visit]')).to_contain_text('0/3')
        expect(active.locator('[data-active-visit]')).to_have_class(re.compile('is-recent'))
        expect(queue.locator('[data-vehicle-id="013"]')).to_have_class(re.compile('is-personal'))
        expect(page.locator('.mb-now b')).to_have_text('1')
        page.get_by_role('link', name='Календарь', exact=True).click()
        expect(page.get_by_role('heading', name='Календарь', exact=True)).to_be_visible()
        navigate_section(page, 'Мои работы')
        expect(active.locator('[data-active-visit]')).to_have_count(1)
        other_card = open_visit(page, '014')
        expect(other_card.get_by_role('region', name='Комментарий к Заказу')).to_have_text('Комментарий к Заказу - Нет.')
        expect(other_card.get_by_role('checkbox', name='Подготовка', exact=True)).to_be_disabled()
        expect(other_card.get_by_role('checkbox', name='Загрев', exact=True)).to_be_disabled()
        page.locator('.mechanic-back').click()
        active.locator('[data-active-visit]').click()
        expect(card.locator('.mb-order')).to_have_attribute('aria-expanded', 'true')
        expect(card.locator('.mb-comments .mb-comment-list li')).to_have_count(1)
        page.locator('.mechanic-back').click()
        expect(active.locator('[data-active-visit]')).to_be_focused()
        active.locator('[data-active-visit]').click()
        expect(card.locator('.mb-order')).to_have_attribute('aria-expanded', 'true')
        for width in (320, 390, 430):
            page.set_viewport_size({'width': width, 'height': 844})
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth'), width
        card.get_by_role('checkbox', name='Передний бампер', exact=True).click()
        expect(card.locator('.mb-jobs-heading .job-progress')).to_contain_text('1/3')
        card.get_by_role('button', name='Передать с остатком', exact=True).click()
        card.locator('.mb-confirm').get_by_role('button', name='Передать с остатком', exact=True).click()
        expect(page.get_by_text('Автомобиль передан владельцу.', exact=False)).to_be_visible()
        expect(active).to_have_count(0)
        page.get_by_role('link', name='Открыть в истории').click()
        expect(card.get_by_text('На проверке', exact=True)).to_be_visible()
        card.get_by_text('Мои комментарии', exact=True).click()
        expect(card.get_by_text(comment, exact=True)).to_be_visible()
        assert not errors and not live, (errors, live)
    finally:
        context.close()


def check_history_visits_and_amounts(browser, base):
    data = fixture()
    first, second = data['orders'][2:]
    first['vehicle'] = second['vehicle'] = 'Тестовое купе'
    first['vin'] = second['vin'] = 'TEST0000000000347'
    first.update(status='published', order_number='G-000034', due_date='2026-11-21', related_visit_ids=[second['id']])
    second.update(status='closed', order_number='G-000099', due_date='2026-11-17', related_visit_ids=[first['id']])
    for visit in (first, second):
        visit['tasks'][0].update(status='completed', participants=[{'mechanic_id': ME, 'name': 'Иван', 'status': 'confirmed'},
                                                                    {'mechanic_id': PEER, 'name': 'Олег', 'status': 'confirmed'}])
    impostor = copy.deepcopy(second)
    impostor.update(id='same-suffix', related_visit_ids=[], vin='TEST0000000010347', vehicle='Другое авто')
    data['orders'].append(impostor)
    for index in range(10):
        old = copy.deepcopy(impostor)
        old.update(id=f'scroll-{index}', vin=f'TEST0000000002{index:03d}', due_date=f'2025-11-{20 + index:02d}')
        data['orders'].append(old)
    info = {'order_id': first['id'], 'vehicle': first['vehicle'], 'custom': False, 'closed_on': '2026-11-21'}
    data['statement'] = {
        'accruals': [{**info, 'accrued_kopeks': 8650}, {**info, 'custom': True, 'accrued_kopeks': 99000}],
        'payouts': [{**info, 'paid_on': '2026-11-22', 'amount_kopeks': 3000}, {**info, 'paid_on': '2026-11-29', 'amount_kopeks': 2000}],
        'unpaid': [],
    }
    context, page, errors, live = smoke.new_page(browser, data, {'width': 390, 'height': 844})
    try:
        # Another session closes the visit without a Realtime signal.
        # History and its fresh personal statement must use the same visit.
        page.goto(base + '/index.html#my-work')
        expect(page.get_by_role('region', name='Очередь заказов')).to_be_visible()
        expect(page.locator('[data-vehicle-id="013"]')).to_be_visible()
        page.evaluate("""() => {
            const visit = __garageOrderState.orders.find(o => o.id === '013');
            visit.status = 'closed';
            visit.vehicle_workflow.state = 'closed';
        }""")
        navigate_section(page, 'История')
        expect(page.locator('[data-vehicle-id="013"] .mb-history-status')).to_have_text('Закрыт')
        search = page.get_by_role('searchbox')
        search.fill('G-000034')
        expect(page.locator('[data-vehicle-id]')).to_have_count(0)
        search.fill('0347')
        expect(page.locator('[data-vehicle-id]')).to_have_count(3)
        visit = page.locator('[data-vehicle-id="013"]')
        expect(visit.locator('.mb-order .mb-personal-figures')).to_contain_text('86,50')
        expect(visit.locator('.mb-order .mb-personal-figures')).to_contain_text('50,00')
        expect(visit.locator('.mb-order')).to_contain_text('Вы и Олег')
        open_visit(page, '013')
        details = visit.locator('.mb-panel')
        expect(details.locator('.mb-personal-figures')).to_contain_text('36,50')
        expect(details.locator('.mb-personal-figures')).to_contain_text('29.11.2026')
        expect(details).not_to_contain_text('990')
        links = details.get_by_role('navigation', name='Другие визиты автомобиля').get_by_role('link')
        expect(links).to_have_count(1)
        expect(links.first).to_have_attribute('href', '#history/014')
        links.first.click()
        second_card = page.locator('[data-vehicle-id="014"]')
        expect(second_card.locator('.mb-panel .mb-personal-figures')).to_contain_text('Сумма уточняется')
        expect(second_card.locator('.mb-panel .mb-personal-figures')).to_contain_text('Нет отметки')
        page.locator('.mechanic-back').click()
        expect(search).to_have_value('0347')
        search.clear()
        later = page.locator('[data-vehicle-id="scroll-0"]')
        later.evaluate("el => el.scrollIntoView({block:'center'})")
        position = page.evaluate('scrollY')
        assert position > 0
        open_visit(page, 'scroll-0')
        assert page.evaluate('scrollY') < position
        page.locator('.mechanic-back').click()
        expect(later.locator('.mb-order')).to_have_attribute('aria-expanded', 'false')
        assert abs(page.evaluate('scrollY') - position) < 3
        assert not errors and not live, (errors, live)
    finally:
        context.close()


def run(directory, chromium, output=None):
    if output:
        output.mkdir(parents=True, exist_ok=True)
    server, base = smoke.serve(directory.resolve())
    try:
        with sync_playwright() as playwright:
            with playwright.chromium.launch(executable_path=chromium, args=['--no-sandbox']) as browser:
                check_card_layout(browser, base, output)
                check_long_preview(browser, base)
                check_photo_protocol(browser, base)
                check_owner_photos(browser, base)
                check_history_order(browser, base)
                check_updates(browser, base)
                check_handoff(browser, base, output)
                check_immediate_handoff(browser, base)
                check_private_handoff(browser, base)
                check_wrapping_and_comment(browser, base)
                check_history_visits_and_amounts(browser, base)
    finally:
        server.shutdown()
        server.server_close()
    print('Passed mechanic cards, legacy links, history filters, return priority, shared stages, realtime, offline drafts, receipt replay, independent comments, private handoff and visit-level totals.')


if __name__ == '__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--directory',type=Path,default=ROOT/'dist')
    parser.add_argument('--chromium',default='/usr/bin/chromium')
    parser.add_argument('--output', type=Path, help='Optional directory for mechanic card and handoff screenshots.')
    args=parser.parse_args()
    run(args.directory,args.chromium,args.output)
