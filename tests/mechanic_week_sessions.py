"""Cross-device profile and authorized calendar handoff through isolated PostgreSQL."""
import re
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
from uuid import uuid4

from playwright.sync_api import expect, sync_playwright


def exercise_week_sessions(db, directory, chromium, owner, first, peer):
    spec = spec_from_file_location('week_smoke', Path(__file__).with_name('browser-smoke.py'))
    smoke = module_from_spec(spec)
    spec.loader.exec_module(smoke)
    visit = db.rpc(owner, 'garage_create_order', p_vehicle='Учебный S50', p_vehicle_group_code='VG02',
                   p_source='manager', p_planned_date='2031-02-04', p_colour='Синий', p_vin='TEST0000000000052',
                   p_tasks=[{'work_code': 'W01'}, {'work_code': 'W02'}], p_request_id=str(uuid4()))['order_id']
    server, base = smoke.serve(directory.resolve())
    sessions = []
    identities = {}
    card = f'[data-calendar-visit="s-{visit}"]'

    def device(browser, subject, width):
        context, page, errors, live = smoke.new_page(browser, {
            'userId': subject,
            'profile': {'id': subject, 'role': 'mechanic', 'active': True, 'name': 'Механик'},
        }, {'width': width, 'height': 844})
        sessions.append((context, errors, live))
        identities[page] = subject
        page.expose_function('__garageRpcFixture', lambda name, args: db.transport(identities[page], name, args))
        page.clock.set_fixed_time('2031-02-04T10:00:00Z')
        page.goto(base + '/index.html#calendar')
        expect(page.locator(card)).to_be_visible()
        return page

    def choice(page, label):
        return page.get_by_role('button', name=label, exact=True)

    def verify_view(page, label):
        expect(choice(page, label)).to_have_attribute('aria-pressed', 'true')
        expect(choice(page, label)).to_be_enabled()

    try:
        with sync_playwright() as pw:
            browser = pw.chromium.launch(executable_path=chromium, headless=True)
            try:
                phone = device(browser, first, 320)
                verify_view(phone, 'Строки')
                choice(phone, 'Столбцы').click()
                verify_view(phone, 'Столбцы')
                second = device(browser, first, 390)
                verify_view(second, 'Столбцы')
                other = device(browser, peer, 430)
                verify_view(other, 'Строки')
                choice(other, 'Столбцы').click()
                verify_view(other, 'Столбцы')
                choice(other, 'Строки').click()
                verify_view(other, 'Строки')
                phone.reload()
                verify_view(phone, 'Столбцы')
                phone.wait_for_function("__garageCalls.some(c=>c.name==='garage_list_orders')")
                assert not phone.evaluate("__garageCalls.some(c=>c.name==='garage_mechanic_week_order')")

                phone.locator(card).click()
                opened = phone.locator('.mb-open')
                expect(opened).to_contain_text('0052')
                assert phone.evaluate("__garageCalls.filter(c=>c.name==='garage_mechanic_week_order').map(c=>c.args)") == [
                    {'p_start': '2031-02-03', 'p_order_id': visit}]
                assert phone.evaluate("__garageCalls.filter(c=>c.name==='garage_list_orders').length") == 1
                opened.locator('.mb-comments summary').click()
                opened.get_by_label('Комментарий владельцу').fill('Нужна проверка кромки')
                opened.locator('.mb-comments form button').click()
                expect(opened.get_by_text('Комментарий отправлен.')).to_be_visible()
                current = next(o for o in db.rpc(owner, 'garage_list_orders') if o['id'] == visit)
                assert current['mechanic_comments'][0]['note'] == 'Нужна проверка кромки'
                assert current['vehicle_workflow']['state'] != 'review'
                expect(opened).not_to_have_class(re.compile('is-personal'))
                opened.get_by_role('checkbox', name='Подготовка', exact=True).click()
                expect(opened).to_have_class(re.compile('is-personal'))
                phone.locator('.mechanic-back').click()
                expect(phone.locator(card)).to_be_focused()
                expect(phone.locator(card)).to_have_class(re.compile('is-personal'))
                verify_view(phone, 'Столбцы')
                second.reload()
                expect(second.locator(card)).to_have_class(re.compile('is-personal'))
                other.reload()
                expect(other.locator(card)).to_have_class(re.compile('tone-work'))
                expect(other.locator(card)).not_to_have_class(re.compile('is-personal'))
                # The same phone switches profiles without clearing its browser storage.
                for actor, preferred in [(peer, 'Строки'), (first, 'Столбцы')]:
                    identities[phone] = actor
                    phone.evaluate('id=>__garageAuth.switchMechanic(id)', actor)
                    verify_view(phone, preferred)
                    expect(phone.locator(card)).to_be_visible()
                    assert phone.locator(card).evaluate("el=>el.classList.contains('is-personal')") == (actor == first)
                other.locator(card).click()
                heat = other.get_by_role('checkbox', name='Загрев', exact=True)
                heat.click()
                expect(other.locator('.mb-open')).to_have_class(re.compile('is-personal'))
                other.go_back()
                expect(other.locator(card)).to_have_class(re.compile('is-personal'))
                other.locator(card).click()
                expect(heat).to_be_checked()
                heat.click()
                expect(other.locator('.mb-open')).not_to_have_class(re.compile('is-personal'))
                other.go_back()
                expect(other.locator(card)).not_to_have_class(re.compile('is-personal'))
                expect(other.locator(card)).to_have_class(re.compile('tone-work'))

                second.locator(card).click()
                second.locator('.mb-work-main .mb-check').first.click()
                expect(second.locator('.mb-jobs-heading')).to_contain_text('1/2')
                second.locator('[data-submit-vehicle]').click()
                second.locator('form.vehicle-handoff').get_by_role('button', name='Передать с остатком').click()
                expect(second.get_by_text('Автомобиль передан владельцу.', exact=False)).to_be_visible()
                expect(second.locator(card)).to_have_class(re.compile('tone-review'))
                expect(second.locator(card)).not_to_have_class(re.compile('is-personal'))
                second.locator(card).click()
                expect(second.get_by_role('dialog')).to_contain_text('Только просмотр')
                expect(second.locator('.mb-work')).to_have_count(0)
                for _, errors, live in sessions:
                    assert not errors and not live, (errors, live)
            finally:
                for context, _, _ in sessions:
                    context.close()
                browser.close()
    finally:
        server.shutdown()
        server.server_close()
    print('Passed two-device calendar preferences, distinct personal highlights, comment, return and handoff.')
