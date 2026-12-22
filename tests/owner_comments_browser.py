"""Check the Owner's real review and order detail entry points for comment-only visits."""
from playwright.sync_api import expect


def exercise_owner_comments(browser, base, smoke):
    visit = '8a000000-0000-4000-8000-000000000001'
    task = '8a000000-0000-4000-8000-000000000002'
    timestamp = '2026-12-14T08:21:00Z'
    note = 'Нужно уточнить край перед оклейкой.'
    manager_note = 'Ключи у менеджера.'
    reference = 'G-000034'
    fixture_order = {
        'id': visit, 'vehicle': 'Тестовый автомобиль для проверки',
        'order_number': reference, 'source': 'manager', 'vehicle_group_code': 'VG02',
        'status': 'published', 'version': 1, 'planned_date': '2026-12-14',
        'manager_comment': manager_note, 'mechanic_comments': [{
            'id': '8a000000-0000-4000-8000-000000000003', 'author': 'Синтетический механик',
            'created_at': timestamp, 'note': note,
        }],
        'tasks': [{'id': task, 'work_code': 'W01', 'work_name': 'Капот', 'status': 'pending',
                   'version': 1, 'participants': []}],
        'vehicle_workflow': {'state': 'active', 'can_return': True, 'can_close': True,
                             'completed_count': 0, 'unfinished_count': 1},
    }
    for width in (320, 1024, 1440):
        context, page, errors, live = smoke.new_page(browser, {'orders': [fixture_order]},
                                                     {'width': width, 'height': 850})
        try:
            page.clock.set_fixed_time('2026-12-14T10:00:00Z')
            page.goto(base + '/index.html#today')
            smoke.ready(page, 'Test Owner')
            active = page.get_by_role('region', name='В работе', exact=True)
            expect(active).to_contain_text(fixture_order['vehicle'])
            review = page.get_by_role('region', name='На проверке', exact=True)
            expect(review).not_to_contain_text(fixture_order['vehicle'])
            attention = page.get_by_role('region', name='Требует внимания', exact=True)
            expect(attention).to_contain_text(note)
            expect(attention).to_contain_text('Синтетический механик')
            attention.get_by_role('link', name='Комментарии механиков').click()
            card = page.locator(f'article[data-order-id="{visit}"]')
            expect(card).to_contain_text(note)
            expect(card).to_contain_text('Синтетический механик')
            time = card.locator(f'time[datetime="{timestamp}"]')
            expect(time).to_contain_text('14 дек.')
            expect(time).to_contain_text('11:21')
            for selector in ('Вернуть', 'Закрыть заказ', 'Сверить'):
                expect(card.get_by_role('button', name=selector, exact=True)).to_have_count(0)
                expect(card.get_by_role('link', name=selector, exact=True)).to_have_count(0)
            card.get_by_role('link').click()
            detail = page.get_by_role('dialog', name='Карточка заказа')
            expect(detail.get_by_role('region', name='Комментарий менеджера')).to_contain_text(manager_note)
            expect(detail.get_by_role('region', name='Комментарии механиков')).to_contain_text(note)
            expect(detail.get_by_role('region', name='Состав заказа')).to_contain_text('Капот')
            for label in ('Вернуть', 'Закрыть заказ'):
                expect(detail.get_by_role('button', name=label, exact=True)).to_have_count(0)
            assert reference not in page.locator('body').inner_text()
            assert reference not in detail.aria_snapshot()
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
            assert not errors and not live, (errors, live)
        finally:
            context.close()
