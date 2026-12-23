"""Exercise the actual calendar entry point and the shared mechanic work card."""
import asyncio
import re
from datetime import date, timedelta

from playwright.sync_api import expect

ME = '11111111-1111-4111-8111-111111111111'
MONDAY = date(2026, 12, 28)


def fixture():
    visits = []
    for day, size in enumerate([3, 8, 2, 4, 2, 5, 1]):
        for n in range(size):
            visits.append({
                'id': f'v{day}-{n}', 'day': (MONDAY + timedelta(days=day)).isoformat(),
                'vehicle': 'EX5' if n == 0 else ['X50', 'X70', 'Atlas'][n % 3],
                'vin_suffix': '0052' if not n else f'{day * 10 + n:04d}', 'place': 'Пост 2',
                'status': 'planned', 'custom': False, 'works': ['Капот', 'Двери'],
            })
    # A custom visit shares the native order id. The other standard visit has
    # the same VIN and model, but must never receive this one's marks.
    visits[0].update(status='returned', place='Альфорт')
    visits[1].update(status='review', vehicle='Geely Coolray')
    visits[2].update(custom=True, id='v1-0', vehicle='Кастомный', works=['Стекло'], status='completed')
    visits[4].update(status='cancelled', place='Парковка')
    for day in range(5):
        for n in range(3):
            visits.append({**visits[3], 'id': f'next-{day}-{n}', 'day': f'2027-01-0{day+4}',
                           'vehicle': 'Новая неделя' if not day and not n else 'EX5'})
    orders = [{
        'id': row['id'], 'vehicle': 'EX5', 'planned_date': row['day'], 'status': 'published',
        'source': 'manager', 'version': 1, 'vin': 'TEST0000000000052', 'colour': 'Синий',
        'tasks': [{'id': row['id'] + '-' + str(i), 'work_code': code, 'work_name': name,
                   'status': 'pending', 'version': 1, 'participants': []}
                  for i, (name, code) in enumerate([('Капот', 'W01'), ('Двери', 'W02')])],
    } for row in visits if row['id'] in ('v1-0', 'v4-0', 'v6-0') and not row['custom']]
    return {'userId': ME, 'profile': {'id': ME, 'name': 'Механик', 'role': 'mechanic'},
            'loseInlineResponseOnce': ['garage_comment_order'],
            'orders': orders, 'calendar': visits}


def exercise_calendar(browser, base, new_page):
    context, page, errors, live = new_page(browser, fixture(), {'width': 390, 'height': 844})
    try:
        # Monday by the workshop clock, Sunday in UTC.
        page.clock.set_fixed_time('2026-12-27T21:15:00Z')
        page.goto(base + '/index.html#calendar')
        grid = page.get_by_role('region', name='Расписание по дням')
        expect(grid).to_be_visible()
        expect(page.get_by_role('heading', name='Календарь', exact=True)).to_be_visible()
        expect(page.get_by_label('Выбрать дату', exact=True)).to_have_count(0)
        expect(page.get_by_role('button', name='Текущая неделя')).to_have_count(0)
        expect(page.locator('.mechanic-calendar-period')).to_contain_text(re.compile('2026.*2027'))
        expect(grid.locator('.mechanic-calendar-day')).to_have_count(5)
        expect(grid.locator('[aria-current=date] time')).to_have_attribute('datetime', '2026-12-28')
        expect(page.locator('.mc-heading .mb-list-count')).to_have_text('25')
        weekend = page.get_by_role('region', name=re.compile('Выходные'))
        expect(weekend.get_by_role('heading', name=re.compile('Выходные'))).to_contain_text('6 заказов')
        for state in ('Возвращён', 'На проверке', 'Выполнен', 'Отменён'):
            expect(grid.get_by_role('button', name=re.compile(state)).first).to_be_visible()
        rows = page.get_by_role('button', name='Строки', exact=True)
        columns = page.get_by_role('button', name='Столбцы', exact=True)
        expect(rows).to_have_attribute('aria-pressed', 'true')
        tue = grid.locator('.mechanic-calendar-day').nth(1)
        primary = page.locator('[data-calendar-visit="s-v1-0"]')
        repeat = page.locator('[data-calendar-visit="s-v4-0"]')
        expect(primary).to_contain_text('Пост 2')
        expect(primary).to_contain_text('VIN …0052')
        expect(primary).not_to_contain_text(re.compile(r'Капот|29 дек|2026|29\.12'))
        for widget in (rows, columns):
            widget.click()
            expect(widget).to_have_attribute('aria-pressed', 'true')
            expect(widget).to_be_enabled()
            expect(page.locator('.mechanic-calendar [aria-expanded],.mc-more')).to_have_count(0)
            expect(page.locator('.mechanic-calendar')).not_to_contain_text(re.compile(r'Ещё \d|Скрыть|\+\d'))
            assert page.locator('.mechanic-calendar .mc-visits').evaluate_all(
                "days=>days.map(d=>d.querySelectorAll('.mechanic-calendar-card').length)") == [3,8,2,4,2,5,1]
            for width, height in [(320, 568), (390, 844), (430, 932), (568, 320), (844, 390), (932, 430), (1280, 960)]:
                page.set_viewport_size({'width': width, 'height': height})
                assert page.evaluate('document.documentElement.scrollWidth <= innerWidth'), width
                assert grid.evaluate('el => el.scrollWidth === el.clientWidth')
                assert page.locator('.mechanic-calendar button').evaluate_all(
                    'els=>els.every(b=>b.offsetWidth>=44 && b.offsetHeight>=44)')
                expect(page.locator('[data-calendar-visit]:visible')).to_have_count(25)
                for key in ('s-v1-7', 's-v5-4', 's-v6-0'):
                    last = page.locator(f'[data-calendar-visit="{key}"]')
                    last.evaluate("el=>el.scrollIntoView({block:'center'})")
                    assert last.evaluate("""el => {
                      const r=el.getBoundingClientRect();
                      return r.top >= 0 && r.bottom <= innerHeight && el.contains(
                        document.elementFromPoint(r.left+r.width/2,r.top+r.height/2));
                    }"""), (key, width, height)
                page.evaluate('window.scrollTo(0,0)')
            page.set_viewport_size({'width': 390, 'height': 844})
            page.locator('[data-calendar-visit="s-v1-7"]').click()
            expect(page.get_by_role('dialog')).to_contain_text('0017')
            page.keyboard.press('Escape')
            expect(page.locator('[data-calendar-visit="s-v1-7"]')).to_be_focused()

        assert page.evaluate("__garageCalls.filter(c=>c.name==='garage_save_mechanic_calendar').length") == 1
        for key in ('c-v1-0', 's-v0-0'):
            limited = page.locator(f'[data-calendar-visit="{key}"]')
            limited.click()
            detail = page.get_by_role('dialog')
            expect(detail).to_contain_text('Только просмотр')
            expect(detail.get_by_role('button')).to_have_count(1)
            expect(detail.get_by_role('checkbox')).to_have_count(0)
            page.keyboard.press('Escape')
            expect(limited).to_be_focused()
        # Only the session preload may read the queue. Read-only calendar
        # visits must not open work, even with an identically keyed order.
        assert page.evaluate("__garageCalls.filter(c=>c.name==='garage_list_orders').length") == 1
        assert not page.evaluate("__garageCalls.some(c=>c.name==='garage_mechanic_week_order')")

        rows.click()
        expect(rows).to_be_enabled()
        expect(tue.locator('.mechanic-calendar-card')).to_have_count(8)
        expect(weekend.locator('.mechanic-calendar-card')).to_have_count(6)
        primary.click()
        card = page.locator('[data-vehicle-id="v1-0"]')
        expect(card).to_be_visible()
        assert page.evaluate("__garageCalls.filter(c=>c.name==='garage_mechanic_week_order').map(c=>c.args)") == [
            {'p_start': '2026-12-28', 'p_order_id': 'v1-0'}]
        assert page.evaluate("__garageCalls.filter(c=>c.name==='garage_list_orders').length") == 1
        expect(page.locator('[data-vehicle-id]')).to_have_count(1)
        expect(page.locator('.mechanic-back')).to_have_text('Календарь')
        expect(card.locator('.mb-photos')).to_be_visible()
        expect(card.locator('.mb-utilities')).to_contain_text('История')
        card.locator('.mb-comments summary').click()
        card.get_by_label('Комментарий владельцу').fill('Проверьте край плёнки')
        card.get_by_role('button', name='Отправить комментарий').click()
        retry = card.get_by_role('button', name='Проверить отправку')
        expect(retry).to_be_visible()
        page.go_back()
        expect(primary).to_be_focused()
        primary.click()
        retry.click()
        expect(card.get_by_text('Комментарий отправлен.')).to_be_visible()
        expect(card.locator('.mb-comment-list li')).to_have_count(1)
        writes = page.evaluate("__garageCalls.filter(c=>c.name==='garage_comment_order').map(c=>c.args)")
        assert len(writes) == 2 and writes[0] == writes[1]
        expect(card).not_to_have_class(re.compile('is-personal'))
        card.get_by_role('checkbox', name='Подготовка', exact=True).click()
        expect(card).to_have_class(re.compile('is-personal'))
        page.locator('.mechanic-back').click()
        expect(primary).to_be_focused()
        expect(primary).to_have_class(re.compile('is-personal'))
        expect(repeat).not_to_have_class(re.compile('is-personal'))
        expect(rows).to_have_attribute('aria-pressed', 'true')
        expect(tue.locator('.mechanic-calendar-card')).to_have_count(8)

        page.set_viewport_size({'width': 320, 'height': 640})
        sunday = page.locator('[data-calendar-visit="s-v6-0"]')
        sunday.scroll_into_view_if_needed()
        offset = page.evaluate('window.scrollY')
        assert offset > 100
        sunday.click()
        expect(page.locator('[data-vehicle-id="v6-0"]')).to_be_visible()
        page.get_by_role('checkbox', name='Двери', exact=True).click()
        expect(page.locator('.mb-open')).to_have_class(re.compile('is-personal'))
        page.go_back()
        expect(sunday).to_be_focused()
        expect(sunday).to_have_class(re.compile('is-personal'))
        assert abs(page.evaluate('window.scrollY') - offset) <= 2
        expect(weekend.locator('.mechanic-calendar-card')).to_have_count(6)
        expect(tue.locator('.mechanic-calendar-card')).to_have_count(8)

        page.get_by_role('button', name='Следующая неделя').click()
        expect(grid).to_contain_text('Новая неделя')
        expect(grid.locator('.mechanic-calendar-card')).to_have_count(15)
        expect(weekend).to_have_count(0)
        # With up to three visits a day all five weekdays still fit at once.
        for widget in (rows, columns):
            widget.click()
            expect(widget).to_be_enabled()
            for width, height in [(320, 568), (390, 844), (430, 932), (568, 320), (844, 390), (932, 430)]:
                page.set_viewport_size({'width': width, 'height': height})
                page.evaluate('window.scrollTo(0,0)')
                assert grid.evaluate('el => el.getBoundingClientRect().bottom <= '
                                     'document.querySelector(".workspace-nav").getBoundingClientRect().top + 1'), (width, height)
        page.set_viewport_size({'width': 320, 'height': 640})
        expect(grid).to_contain_text('Новая неделя')
        for _ in range(2):
            page.get_by_role('button', name='Следующая неделя').click()
        expect(page.get_by_text('На эту неделю заказов пока нет.')).to_be_visible()
        for _ in range(3):
            page.get_by_role('button', name='Предыдущая неделя').click()
        expect(primary).to_have_class(re.compile('is-personal'))
        expect(columns).to_have_attribute('aria-pressed', 'true')
        primary.click()
        prep = page.get_by_role('checkbox', name='Подготовка', exact=True)
        expect(prep).to_be_checked()
        prep.click()
        expect(card).not_to_have_class(re.compile('is-personal'))
        page.locator('.mechanic-back').click()
        expect(primary).not_to_have_class(re.compile('is-personal'))

        # A stale calendar card cannot open an unrelated job or legacy task.
        page.evaluate("""() => {
            const list = __garageOrderState.orders;
            list.splice(list.findIndex(order=>order.id==='v1-0'),1);
            list[0].tasks[0].id = 'v1-0';
        }""")
        primary.click()
        expect(page.get_by_text('Заказ недоступен для работы.')).to_be_visible()
        expect(page.locator('.mb-order')).to_have_count(0)
        page.locator('.mechanic-back').click()
        expect(grid).to_be_visible()
        page.evaluate("location.hash='#calendar/2026-12-28/v0-0'")
        expect(page.get_by_text('Заказ недоступен для работы.')).to_be_visible()
        expect(page.locator('.mb-order')).to_have_count(0)
        # A newly allowed visit can arrive while a direct link is visible.
        # Only the scoped server response can authorize its working card.
        page.evaluate("""() => {
            const order = structuredClone(__garageOrderState.orders[0]);
            order.id = 'v0-0';
            order.planned_date = '2026-12-28';
            __garageOrderState.orders.push(order);
            __garageBoardSignal({recipient_id: __garageTest.userId, revision: 12});
        }""")
        expect(page.locator('[data-vehicle-id="v0-0"].mb-open')).to_be_visible()
        assert page.evaluate("__garageCalls.some(c=>c.name==='garage_mechanic_week_order' && c.args.p_order_id==='v0-0')")
        assert not errors and not live, (errors, live)
    finally:
        context.close()

    exercise_calendar_conflicts(browser, base, new_page)


def exercise_calendar_conflicts(browser, base, new_page):
    """A late layout response cannot override a newer choice or unmount the active order."""
    data = fixture()
    visit = {**data['calendar'][3], 'can_work': True, 'personal': False}
    preference = {'version': 0, 'layout': 'rows'}
    changes = []
    pending = asyncio.Event()
    finished = asyncio.Event()
    reads = []

    async def transport(name, args):
        if name == 'garage_mechanic_week':
            reads.append(args['p_start'])
            return {'data': {**preference, 'visits': [visit]}, 'error': None}
        if name == 'garage_save_mechanic_calendar':
            changes.append(args)
            if len(changes) == 1:
                # Another device won two writes while this tab was idle.
                preference.update(version=2, layout='rows')
                return {'error': {'code': '40001', 'message': 'Stale preference'}}
            if len(changes) == 2:
                # A lost response after a successful commit is reconciled by reading.
                preference.update(version=3, layout='columns')
                return {'error': {'code': 'NETWORK', 'message': 'Lost response'}}
            await pending.wait()
            finished.set()
            return {'error': {'code': 'NETWORK', 'message': 'Unavailable'}}
        if name == 'garage_mechanic_week_order':
            return {'data': [data['orders'][0]], 'error': None}
        return {'data': [], 'error': None}

    ctx, page, errors, live = new_page(browser, data, {'width': 390, 'height': 844})
    try:
        page.clock.set_fixed_time('2026-12-29T11:00:00Z')
        page.expose_function('__garageRpcFixture', transport)
        page.goto(base + '/index.html#calendar')
        rows = page.get_by_role('button', name='Строки', exact=True)
        columns = page.get_by_role('button', name='Столбцы', exact=True)
        columns.click()
        expect(page.get_by_role('alert')).to_contain_text('другом устройстве')
        expect(rows).to_have_attribute('aria-pressed', 'true')
        page.wait_for_function("__garageCalls.filter(c=>c.name==='garage_mechanic_week').length>=2")
        columns.click()
        expect(page.get_by_role('alert')).to_contain_text('подтвердить сохранение')
        expect(columns).to_have_attribute('aria-pressed', 'true')
        expect(columns).to_be_enabled()
        rows.click()
        expect(columns).to_be_disabled()
        page.locator('[data-calendar-visit="s-v1-0"]').click()
        page.locator('.mb-comments summary').click()
        draft = page.get_by_label('Комментарий владельцу')
        draft.fill('Ещё не отправлено')
        count = len(reads)
        pending.set()
        page.wait_for_function("() => new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))")
        assert finished.is_set()
        expect(draft).to_have_value('Ещё не отправлено')
        assert len(reads) == count
        page.locator('.mechanic-back').click()
        expect(columns).to_have_attribute('aria-pressed', 'true')
        assert [change['p_expected_version'] for change in changes] == [0, 2, 3]
        assert not errors and not live, (errors, live)
    finally:
        pending.set()
        ctx.close()
