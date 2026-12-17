"""Exercise the daily workspace using real entry points and disposable Supabase fixtures."""
import argparse
from contextlib import contextmanager
import importlib.util
from pathlib import Path
import re

from playwright.sync_api import expect, sync_playwright
from order_browser_helpers import open_visit

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('garage_visits', ROOT / 'tests/browser-orders.py')
visits = importlib.util.module_from_spec(spec)
spec.loader.exec_module(visits)
smoke = visits.smoke
ROSTER = [
    {'id': visits.ME, 'name': 'Иван', 'color': '#135286', 'role': 'mechanic', 'active': True},
    {'id': visits.OTHER, 'name': 'Олег', 'color': '#884422', 'role': 'mechanic', 'active': True},
]


def fixture():
    lamp = visits.task(1, assigned=None, status='completed')
    lamp.update(work_name='Передние фары', work_code='W07', completed_at='2026-12-14T07:21:00Z',
                participants=[{'mechanic_id': visits.OTHER, 'name': 'Олег', 'status': 'confirmed'}])
    bumper = visits.task(2, 'W02', assigned=None)
    car = visits.order(1, 'manager', [lamp, bumper])
    car.update(vehicle='Geely Monjaro', order_number='GS-1839', vin='TEST0000000009235',
               colour='Чёрный', planned_date='2026-12-14', manager_label='Мария', instructions='')
    return car


def as_mechanic(car):
    return {'userId': visits.ME, 'profile': ROSTER[0], 'staff': ROSTER, 'orders': [car]}


def as_owner(car):
    rates = [{'task_id': task['id'], 'net_kopeks': price, 'effective_kopeks': price}
             for task, price in zip(car['tasks'], (8000, 21000))]
    return {'profile': {'name': 'Алексей', 'role': 'admin'}, 'staff': ROSTER, 'orders': [car],
            'reviewPrices': [{'order_id': car['id'], 'tasks': rates}]}


@contextmanager
def session(browser, base, data, route='', width=390, clock='2026-12-14T11:24:00Z'):
    ctx, page, errors, live = smoke.new_page(browser, data, {'width': width, 'height': 844 if width < 600 else 900})
    ctx.route('**/*', lambda r: r.fallback() if r.request.url.startswith(base + '/') else r.abort())
    try:
        page.clock.set_fixed_time(clock)
        page.goto(base + '/index.html' + route)
        smoke.ready(page, data['profile']['name'])
        yield page
        assert not errors and not live, (errors, live)
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
    finally:
        ctx.close()


def state(page):
    # The fake SDK is isolated per browser context. Pass only the operational record between roles.
    return page.evaluate('structuredClone(__garageOrderState.orders[0])')


def roundtrip(browser, base):
    car = fixture()
    with session(browser, base, as_mechanic(car)) as page:
        card = open_visit(page, car['id'])
        lamp = card.get_by_role('checkbox', name='Передние фары')
        expect(lamp).not_to_be_checked()
        expect(lamp).to_contain_text('Олег')
        lamp.press('Space')
        expect(lamp).to_be_checked()
        expect(lamp).to_be_enabled()
        expect(lamp.locator('[data-mechanic-id]')).to_have_count(2)
        expect(card.locator('.job-progress')).to_contain_text('1/2')
        send = card.get_by_role('button', name='Передать с остатком')
        expect(send).to_be_in_viewport(ratio=1)
        assert send.bounding_box()['y'] + send.bounding_box()['height'] <= page.locator('.workspace-nav').bounding_box()['y'] + 1
        send.click()
        form = card.get_by_role('form', name='Передача владельцу')
        expect(form).to_contain_text('Бампер')
        expect(form.locator('details')).to_contain_text('Иван')
        expect(form.locator('details')).to_contain_text('Олег')
        form.get_by_label('Комментарий владельцу').fill('Нужна плёнка.')
        page.context.set_offline(True)
        expect(form.get_by_text(re.compile('Нет сети'))).to_be_visible()
        expect(form.get_by_role('button', name='Передать с остатком')).to_be_disabled()
        page.context.set_offline(False)
        form.get_by_role('button', name='Передать с остатком').click()
        expect(page.locator('.mb-notice')).to_be_visible()
        visits.safe_mechanic(page)
        car = state(page)
        assert car['vehicle_workflow']['state'] == 'review'

    with session(browser, base, as_owner(car), '#shift', 1440, '2026-12-14T11:26:00Z') as page:
        partial = page.get_by_role('region', name='Требуют доработки')
        expect(partial).to_contain_text('Нужна плёнка.')
        expect(partial.locator('[data-mechanic-id]')).to_have_count(2)
        partial.locator('.owner-review-title').click()
        drawer = page.get_by_role('dialog', name='Карточка заказа')
        expect(drawer.get_by_role('button', name='Закрыть заказ', exact=True)).to_have_count(0)
        expect(drawer.get_by_role('region', name='Состав заказа')).to_contain_text('Бампер')
        drawer.get_by_role('button', name='Вернуть').click()
        drawer.get_by_label('Комментарий механику').fill('Плёнка на полке. Закончи бампер.')
        drawer.get_by_role('button', name='Вернуть в работу').click()
        expect(drawer).to_contain_text('Заказ возвращён в работу.')
        assert not visits.rpc_calls(page, 'garage_close_review')
        car = state(page)

    with session(browser, base, as_mechanic(car), clock='2026-12-14T11:27:00Z') as page:
        card = open_visit(page, car['id'])
        expect(card.get_by_role('region', name='Комментарий владельца')).to_contain_text('Закончи бампер.')
        expect(card.locator('[data-mechanic-id]')).to_have_count(2)
        bumper = card.get_by_role('checkbox', name='Бампер')
        bumper.click()
        expect(bumper).to_be_checked()
        expect(bumper).to_be_enabled()
        expect(card.locator('.job-progress')).to_contain_text('2/2')
        card.get_by_role('button', name='Передать владельцу').click()
        card.get_by_role('form').get_by_role('button', name='Передать владельцу').click()
        expect(page.locator('.mb-notice')).to_be_visible()
        visits.safe_mechanic(page)
        car = state(page)

    with session(browser, base, as_owner(car), '#shift', 1440, '2026-12-14T11:28:00Z') as page:
        page.get_by_role('link', name='Сверить', exact=True).click()
        panel = page.get_by_role('region', name='Сверка заказа')
        expect(panel.get_by_role('button', name='Закрыть заказ')).to_be_enabled()
        expect(panel).to_contain_text(re.compile(r'290,00\s+BYN'))
        for width in (320, 390, 768, 1024, 1440):
            page.set_viewport_size({'width': width, 'height': 850})
            amount = panel.locator('.financial-summary dd')
            expect(amount).to_contain_text(re.compile(r'290,00\s+BYN'))
            assert amount.evaluate('''el => {
                const range = document.createRange();
                range.selectNodeContents(el);
                return range.getClientRects().length === 1 && el.scrollWidth <= el.clientWidth + 1;
            }'''), width
        expect(panel.locator('[data-mechanic-id]')).to_have_count(3)
        assert not visits.rpc_calls(page, 'garage_close_review')


def restore_comment(browser, base):
    car = fixture()
    car['tasks'][0]['participants'].append(
        {'mechanic_id': visits.ME, 'name': 'Иван', 'status': 'confirmed'})
    key = 'garage:mechanic-handoff'
    with session(browser, base, as_mechanic(car), '#my-work/' + car['id'], 320) as page:
        send = page.locator('.mb-handoff')
        send.click()
        form = page.get_by_role('form', name='Передача владельцу')
        comment = form.get_by_label('Комментарий владельцу')
        comment.fill('Оставил материал на полке.')
        # Only the unsent note and its binding belong in this tab.
        saved = page.evaluate('key => JSON.parse(sessionStorage.getItem(key))', key)
        assert saved == {'profileId': visits.ME, 'notes': [
            {'orderId': car['id'], 'note': 'Оставил материал на полке.', 'version': car['version']}]}
        assert not page.evaluate('key => localStorage.getItem(key)', key)
        page.reload()
        expect(comment).to_have_value('Оставил материал на полке.')
        expect(form).to_contain_text('Черновик восстановлен')
        confirm = form.get_by_role('button', name='Передать с остатком')
        expect(confirm).to_be_disabled()
        assert not visits.rpc_calls(page, 'garage_submit_work')
        form.get_by_role('button', name='Я проверил изменения').click()
        expect(confirm).to_be_enabled()
        page.keyboard.press('Escape')
        expect(send).to_be_focused()
        assert page.evaluate('key => sessionStorage.getItem(key)', key) is None
        send.click()
        comment.fill('Только в текущей вкладке')
        page.evaluate('__garageAuth.signOut()')
        expect(page.get_by_role('button', name='Войти', exact=True)).to_be_visible()
        assert page.evaluate('key => sessionStorage.getItem(key)', key) is None
        assert 'Только в текущей вкладке' not in page.locator('body').inner_text()
        assert not visits.rpc_calls(page, 'garage_submit_work')


    # The transport may resolve without the server's receipt. Keep the note
    # and retry the original request, even if another order's UUID is returned.
    data = as_mechanic(car)
    data['invalidHandoffReplies'] = [None, {'order_id': 'other', 'version': 2, 'state': 'review'}]
    with session(browser, base, data, '#my-work/' + car['id'], 390) as page:
        page.locator('.mb-handoff').click()
        form = page.get_by_role('form', name='Передача владельцу')
        comment = form.get_by_label('Комментарий владельцу')
        comment.fill('Остался бампер.')
        form.get_by_role('button', name='Передать с остатком').click()
        for attempt in (1, 2):
            retry = form.get_by_role('button', name='Проверить отправку')
            expect(retry).to_be_enabled()
            expect(comment).to_have_value('Остался бампер.')
            expect(page.locator('.mb-notice')).to_have_count(0)
            assert page.evaluate('key => !!sessionStorage.getItem(key)', key)
            assert len(visits.rpc_calls(page, 'garage_submit_work')) == attempt
            retry.click()
        expect(page.locator('.mb-notice')).to_be_visible()
        requests = visits.rpc_calls(page, 'garage_submit_work')
        assert len(requests) == 3 and requests[0] == requests[1] == requests[2]
        assert page.evaluate('key => sessionStorage.getItem(key)', key) is None


def daily_overview(browser, base):
    current = fixture()
    plan = visits.order(2, 'manager', [visits.task(3, assigned=None)])
    plan.update(vehicle='Belgee X50', planned_date='2026-12-14')
    cancelled = {**visits.order(3), 'planned_date': '2026-12-14', 'status': 'cancelled'}
    data = {**as_owner(current), 'orders': [current, plan, cancelled]}
    with session(browser, base, data, width=1440) as page:
        active = page.get_by_role('region', name='В работе', exact=True)
        expect(active.locator('a.work-visit')).to_have_count(1)
        expect(active).to_contain_text('Geely Monjaro')
        expect(active).to_contain_text('Бампер')
        expect(active.locator('.job-progress')).to_contain_text('1/2')
        pending = page.get_by_role('region', name='План на сегодня')
        expect(pending).to_contain_text('Belgee X50')
        expect(page.locator('.today-week-days button[aria-current]')).to_contain_text('2')
        expect(page.locator('.today-week')).to_be_in_viewport()
        pending.get_by_role('link', name='Все визиты дня').click()
        expect(page.locator('.od-order')).to_have_count(2)
        expect(page.locator('.od-order').filter(has_text=cancelled['vehicle'])).to_have_count(0)
        page.go_back()
        active.get_by_role('link', name='В журнале').click()
        expect(page.locator('.od-order')).to_have_count(1)
        expect(page.locator('.od-order')).to_contain_text(current['vehicle'])
        expect(page.get_by_role('combobox', name='Статус заказа')).to_have_value('workshop')

    with session(browser, base, {**data, 'rpcErrors': {'garage_list_orders': {'times': 1, 'message': 'Test outage'}}},
                 width=390) as page:
        failure = page.get_by_role('alert').filter(has_text='заказов недоступна')
        expect(failure).to_be_visible()
        expect(page.locator('.today-week-days')).to_have_count(0)
        failure.get_by_role('button', name='Повторить').click()
        expect(page.locator('a.work-visit')).to_have_count(1)
    with session(browser, base, {**data, 'orders': []}, width=320) as page:
        expect(page.get_by_text('Сейчас нет машин в работе.')).to_be_visible()
        expect(page.get_by_text('Новых записей на сегодня нет.')).to_be_visible()
        expect(page.get_by_role('link', name='Новый заказ')).to_be_visible()


def menu_navigation(browser, base):
    car = fixture()
    for width in (320, 390, 768, 1024, 1440):
        with session(browser, base, as_owner(car), '#orders', width) as page:
            page.set_default_timeout(4500)
            nav = page.get_by_role('navigation', name='Кабинет владельца')
            field = page.get_by_role('searchbox', name='Поиск заказов')
            field.fill('1839')
            dialog = page.locator('.workspace-menu')
            for root, title, child, leaf in [
                ('finance', 'Финансы', 'pay', 'Распределение оплаты'),
                ('settings', 'Настройки', 'settings/views', 'Виды заказов'),
                ('settings', 'Настройки', 'sheets', 'Подключения таблиц'),
                ('settings', 'Настройки', 'mechanics', 'Механики'),
                ('settings', 'Настройки', 'settings/account', 'Учётная запись'),
            ]:
                mobile_settings = width < 981 and root == 'settings'
                opener = nav.get_by_role('link', name='Ещё' if mobile_settings else title, exact=True)
                opener.focus()
                opener.press('Enter')
                if mobile_settings:
                    dialog.get_by_role('link', name=title).click()
                expect(dialog).to_have_accessible_name(title)
                expect(dialog.locator('.panel-actions button')).to_have_count(2 if mobile_settings else 1)
                item = dialog.locator(f'a[href="#{child}"]')
                item.click()
                expect(page).to_have_url(base + '/index.html#' + child)
                expect(dialog).to_have_accessible_name(leaf)
                back = dialog.get_by_role('button', name='Назад · ' + title)
                close = dialog.get_by_role('button', name='Закрыть окно')
                expect(dialog.locator('.panel-actions button')).to_have_count(2)
                expect(dialog.locator('.workspace-menu-body').get_by_role('button', name='Назад · ' + title)).to_have_count(0)
                left, right = dialog.locator('.panel-actions button').evaluate_all(
                    'buttons => buttons.map(button => button.getBoundingClientRect().toJSON())')
                assert min(left['height'], left['width'], right['height'], right['width']) >= 44
                assert abs(left['y'] - right['y']) < 1 and 0 <= right['x'] - left['x'] - left['width'] <= 8, (width, child, left, right)
                assert dialog.evaluate('d => d.scrollWidth <= d.clientWidth + 1')
                if child == 'settings/account':
                    expect(dialog.get_by_label('Имя для входа')).to_be_visible()
                    expect(page).to_have_url(base + '/index.html#settings/account')
                    if width == 1440:
                        dialog.get_by_label('Имя для входа').fill('Никита')
                        dialog.get_by_role('button', name='Сохранить имя').click()
                        expect(dialog.get_by_text('Имя сохранено.')).to_be_visible()
                back.press('Enter')
                expect(dialog).to_have_accessible_name(title)
                expect(item).to_be_focused()
                item.click()
                expect(dialog).to_have_accessible_name(leaf)
                close.click()
                expect(dialog).to_have_count(0)
                expect(page).to_have_url(base + '/index.html#orders')
                expect(field).to_have_value('1839')
                expect(opener).to_be_focused()
            if width == 1440:
                expect(page.locator('.account-name')).to_have_text('Никита')
            nav.get_by_role('link', name='Финансы').click()
            dialog.locator('[href="#pay"]').click()
            expect(dialog).to_have_accessible_name('Распределение оплаты')
            page.go_back()
            expect(dialog).to_have_accessible_name('Финансы')
            page.go_forward()
            expect(dialog).to_have_accessible_name('Распределение оплаты')
            page.keyboard.press('Escape')
            expect(dialog).to_have_count(0)
            expect(field).to_have_value('1839')

    # Going back two entries from a tool opened on itself has identical
    # hashes. It still has to remove the modal and allow another navigation.
    for tool, title in [('mechanics', 'Настройки'), ('pay', 'Финансы'), ('cash-flow', 'Финансы')]:
        with session(browser, base, as_owner(car), '#' + tool, 1440) as page:
            menu = page.locator('.workspace-menu')
            opener = page.get_by_role('navigation', name='Кабинет владельца').get_by_role('link', name=title)
            for close in ('click', 'history'):
                opener.click()
                menu.locator(f'[href="#{tool}"]').click()
                expect(menu.get_by_role('button', name='Назад · ' + title)).to_be_visible()
                if close == 'click':
                    menu.get_by_role('button', name='Закрыть окно').click()
                else:
                    page.go_back()
                    expect(menu).to_have_accessible_name(title)
                    page.go_back()
                expect(menu).to_have_count(0)
                expect(page).to_have_url(base + '/index.html#' + tool)
                expect(page.locator('.workspace-page')).not_to_have_attribute('inert', '')
            page.go_forward()
            expect(menu).to_have_accessible_name(title)
            page.go_forward()
            expect(menu.get_by_role('button', name='Назад · ' + title)).to_be_visible()
            page.keyboard.press('Escape')
            expect(menu).to_have_count(0)

    with session(browser, base, as_owner(car), '#orders', 1440) as page:
        account = page.locator('.account-menu summary')
        account.click()
        page.get_by_role('link', name='Учётная запись', exact=True).click()
        expect(page.get_by_role('dialog', name='Учётная запись')).to_be_visible()
        page.keyboard.press('Escape')
        expect(account).to_be_focused()

    with session(browser, base, as_mechanic(car), '#finance') as page:
        for route in ['#finance', '#settings', '#settings/account', '#cash-flow', '#sheets', '#today']:
            page.goto(base + '/index.html' + route)
            expect(page.get_by_role('heading', name='Мои работы', level=1)).to_be_visible()
            expect(page.locator('.workspace-menu')).to_have_count(0)
        visits.safe_mechanic(page)


def direct_menu_links(browser, base):
    def today(page):
        expect(page).to_have_url(base + '/index.html#today')
        expect(page.locator('.workspace-menu')).to_have_count(0)
        expect(page.get_by_role('heading', name='Мастерская')).to_be_visible()

    data = as_owner(fixture())
    with session(browser, base, data, '#settings/views') as page:
        page.get_by_role('button', name='Назад · Настройки').click()
        expect(page.get_by_role('dialog', name='Настройки')).to_be_visible()
        page.get_by_role('button', name='Закрыть окно').click()
        today(page)

    # A direct menu has no earlier workspace page in browser history.
    for root, title, children in [('finance', 'Финансы', ['pay']), ('more', 'Ещё', ['settings', 'settings/account'])]:
        with session(browser, base, data, '#' + root) as page:
            menu = page.locator('.workspace-menu')
            close = menu.get_by_role('button', name='Закрыть окно')
            for child in children:
                menu.locator(f'a[href="#{child}"]').click()
                expect(page).to_have_url(base + '/index.html#' + child)
            if root == 'more':
                page.keyboard.press('Escape')
            else:
                close.click()
            today(page)

            # Browser Back revisits the recorded page. The menu arrow returns to its parent.
            page.go_forward()
            expect(page).to_have_url(base + '/index.html#' + children[0])
            page.go_back()
            today(page)
            page.go_forward()
            menu.get_by_role('button', name='Назад · ' + title).click()
            expect(page).to_have_url(base + '/index.html#' + root)
            expect(menu).to_have_accessible_name(title)
            expect(menu.locator(f'a[href="#{children[0]}"]')).to_be_focused()
            close.click()
            today(page)
            nav = page.get_by_role('navigation', name='Кабинет владельца')
            nav.get_by_role('link', name='Заказы', exact=True).click()
            expect(page.get_by_role('searchbox', name='Поиск заказов')).to_be_visible()


def change_order_type(browser, base):
    with session(browser, base, as_owner(fixture()), '#orders/new', 390) as page:
        page.set_default_timeout(5000)
        kind = page.get_by_role('combobox', name='Тип заказа', exact=True)
        page.get_by_role('combobox', name='Модель автомобиля').select_option('manual')
        page.get_by_label('Автомобиль', exact=True).fill('Проверка черновика')
        page.get_by_text('VIN, цвет и приоритет').click()
        page.get_by_label('Цвет (необязательно)').fill('Серый')
        kind.select_option('custom')
        message = page.get_by_role('dialog', name='Сменить тип заказа?')
        expect(message).to_be_visible()
        message.get_by_role('button', name='Продолжить заполнение').click()
        expect(kind).to_have_value('standard')
        expect(page.get_by_label('Цвет (необязательно)')).to_have_value('Серый')
        expect(page.get_by_label('Автомобиль', exact=True)).to_have_value('Проверка черновика')
        kind.select_option('custom')
        message.get_by_role('button', name='Сменить тип', exact=True).click()
        expect(page).to_have_url(base + '/index.html#orders/custom-new')
        page.get_by_label('Автомобиль', exact=True).fill('Вторая машина')
        kind.select_option('standard')
        expect(message).to_be_visible()
        page.keyboard.press('Escape')
        expect(kind).to_have_value('custom')
        expect(page.get_by_label('Автомобиль', exact=True)).to_have_value('Вторая машина')
        assert not visits.rpc_calls(page, 'garage_save_team_order')


def return_to_queue(browser, base):
    data = as_mechanic(fixture())
    data['orders'] = [visits.order(i) for i in range(1, 24)]
    with session(browser, base, data, '#my-work') as page:
        last = page.locator('.mb-order').last
        last.evaluate("row => row.scrollIntoView({block:'center'})")
        offset = page.evaluate('window.scrollY')
        assert offset > 1100
        last.click()
        expect(last).to_have_attribute('aria-expanded', 'true')
        page.wait_for_function('window.scrollY < 2')
        page.locator('.mechanic-back').click()
        expect(last).to_be_focused()
        expect(last).to_be_in_viewport()
        assert abs(page.evaluate('window.scrollY') - offset) <= 2


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--directory', type=Path, default=ROOT / 'dist')
    engine = parser.add_mutually_exclusive_group(required=True)
    engine.add_argument('--chromium', metavar='PATH')
    engine.add_argument('--webkit', action='store_true', help='Use the WebKit installed by Playwright.')
    args = parser.parse_args()
    server, base = smoke.serve(args.directory.resolve())
    try:
        with sync_playwright() as pw, (
            pw.webkit.launch() if args.webkit else pw.chromium.launch(executable_path=args.chromium)
        ) as browser:
            roundtrip(browser, base)
            restore_comment(browser, base)
            daily_overview(browser, base)
            menu_navigation(browser, base)
            direct_menu_links(browser, base)
            change_order_type(browser, base)
            return_to_queue(browser, base)
            print('Passed Settings and Finance menus, direct links, focus restoration, history and the mechanic route guard.')
            print('Passed partial handoff, owner return, joint work and a fresh full review.')
    finally:
        server.shutdown()
        server.server_close()
