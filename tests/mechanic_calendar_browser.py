"""Calendar through the mechanic workspace with no owner or board data."""
import re
from datetime import date, timedelta

from playwright.sync_api import expect


def exercise_calendar(browser, base, new_page):
    day = '2026-11-25'
    work = {'id': 'private-calendar-visit', 'custom': False, 'day': day, 'place': 'Пост 2',
            'vehicle': 'Учебный X70', 'vin_suffix': '8021', 'status': 'review', 'works': ['Передние стёкла']}
    review = {**work, 'id': 'shared-calendar-visit', 'status': 'returned', 'vehicle': 'Учебный Atlas'}
    planned = {**work, 'id': 'second-week-visit', 'status': 'planned', 'vehicle': 'Учебный Monjaro', 'day': '2026-12-02'}
    requests = []

    def fixture(name, args):
        if name != 'garage_mechanic_calendar':
            return {'data': [], 'error': None}
        start = date.fromisoformat(args['p_start'])
        requests.append(start)
        entries = [item for item in (work, review, planned)
                   if start <= date.fromisoformat(item['day']) <= start + timedelta(days=13)]
        return {'data': entries, 'error': None}

    context, page, errors, live = new_page(browser, {'profile': {'name': 'Механик', 'role': 'mechanic'}},
                                           {'width': 390, 'height': 844})
    try:
        page.expose_function('__garageRpcFixture', fixture)
        page.goto(base + '/index.html#my-work')
        page.get_by_role('link', name='Календарь', exact=True).click()
        expect(page.get_by_role('heading', name='Расписание заказов')).to_be_visible()
        expect(page.locator('.mechanic-calendar-day-heading[aria-current=date]')).to_have_count(1)
        page.get_by_label('Выбрать дату', exact=True).fill(day)
        grid = page.get_by_role('region', name='Расписание по дням')
        cards = grid.get_by_role('button')
        expect(grid.locator('.mechanic-calendar-week')).to_have_count(2)
        expect(grid.locator('.mechanic-calendar-day')).to_have_count(14)
        expect(cards).to_have_count(3)
        calendar_day = grid.locator('.mechanic-calendar-day').filter(has=page.locator('time[datetime="' + day + '"]'))
        expect(calendar_day.get_by_role('button')).to_have_count(2)
        private = cards.filter(has_text=work['vehicle'])
        expect(private).to_contain_text('Пост 2')
        expect(private).to_contain_text('VIN …8021')
        expect(private).to_contain_text('На проверке')
        expect(private.locator(':scope > *')).to_have_count(4)
        expect(private).not_to_contain_text('Передние стёкла')
        expect(private).not_to_contain_text(re.compile(r'25 ноя|2026|25\.11'))
        assert grid.evaluate('el => Math.abs(el.scrollWidth/el.clientWidth - 7/3) < 0.02')
        assert grid.evaluate('el => el.scrollLeft > 0')
        grid.evaluate('el => el.scrollLeft = el.scrollWidth')
        page.wait_for_function("document.querySelector('.mechanic-calendar-scroll').scrollLeft > 400")
        for width in (320, 390, 430):
            page.set_viewport_size({'width': width, 'height': 844})
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
        page.set_viewport_size({'width': 844, 'height': 390})
        assert grid.evaluate('el => el.scrollWidth === el.clientWidth')
        private.click()
        detail = page.get_by_role('dialog', name=work['vehicle'])
        expect(detail.get_by_text('Передние стёкла', exact=True)).to_be_visible()
        expect(detail.get_by_role('button')).to_have_count(1)
        expect(detail.get_by_role('link')).to_have_count(0)
        page.keyboard.press('Escape')
        expect(private).to_be_focused()
        page.get_by_role('button', name='Следующая неделя').click()
        expect(cards).to_have_count(1)
        expect(cards.first).to_contain_text(planned['vehicle'])
        page.get_by_role('button', name='Предыдущая неделя').click()
        expect(cards).to_have_count(3)
        page.get_by_role('button', name='Текущая неделя').click()
        expect(page.locator('.mechanic-calendar-day-heading[aria-current=date]')).to_have_count(1)
        assert date(2026, 11, 23) in requests and date(2026, 11, 30) in requests
        assert not errors and not live, (errors, live)
    finally:
        context.close()
