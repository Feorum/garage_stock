#!/usr/bin/env python3
"""Run authentication, navigation and cache checks against a fake SDK.

Requires Python Playwright and Chromium. Build first:
  python3 scripts/build-pages.py
  python3 tests/browser-smoke.py
"""

import argparse
import functools
import http.server
import importlib.util
import json
from pathlib import Path
import re
import sys
import threading
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright, expect
from mechanic_access_browser import exercise_accounts
from owner_comments_browser import exercise_owner_comments
from session_preload_browser import exercise_preload


ROOT = Path(__file__).resolve().parents[1]
SDK = (ROOT / 'tests' / 'fake-supabase.js').read_text(encoding='utf-8')
CACHE_SPEC = importlib.util.spec_from_file_location('garage_cache_check', ROOT / 'tests/browser_cache.py')
CACHE_CHECK = importlib.util.module_from_spec(CACHE_SPEC)
CACHE_SPEC.loader.exec_module(CACHE_CHECK)


def fake_browser_module():
    return SDK + '\nexport const sb = createClient();\nexport const publicApiOrigin = sb.supabaseUrl;\n'


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def translate_path(self, path):
        # Match the production GitHub Pages subdirectory, not only a root host.
        self.directory = str(getattr(self.server, 'release_root', self.directory))
        if path.startswith('/garage_stock/'):
            return super().translate_path(path[len('/garage_stock'):])
        return str(Path(self.directory) / '__outside_test_mount__')

    def do_GET(self):
        # Worker fetches are not reliably intercepted by browser network routing.
        # Serve the same fake SDK locally for this one cache-lifecycle scenario.
        if getattr(self.server, 'stub_config', False) and urlsplit(self.path).path in (
                '/garage_stock/sdk.js', '/garage_stock/src/supabase.js'):
            data = fake_browser_module().encode()
            self.send_response(200)
            self.send_header('Content-Type', 'text/javascript')
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        # Simulated deployments may replace the worker twice within one second.
        if getattr(self.server, 'release_root', None) and 'If-Modified-Since' in self.headers:
            del self.headers['If-Modified-Since']
        return super().do_GET()


def serve(directory):
    handler = functools.partial(QuietHandler, directory=str(directory))
    server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, f'http://127.0.0.1:{server.server_port}/garage_stock'


def check_no_private_data(page, *, owner_home=False):
    calls = page.evaluate('globalThis.__garageCalls || []')
    reads = [entry['table'] for entry in calls if entry['method'] == 'from']
    assert set(reads) <= {'profiles'}, reads
    assert not any(entry['method'] in ('insert', 'delete', 'upsert') for entry in calls), calls
    role = page.evaluate("globalThis.__garageTest?.profile?.role || 'admin'")
    rpc_names = {entry['name'] for entry in calls if entry['method'] == 'rpc'}
    allowed = {'garage_list_orders', 'garage_mechanic_week', 'garage_my_statement'} if role == 'mechanic' else {
        'garage_list_orders', 'garage_staff', 'garage_manager_intakes', 'garage_owner_review_prices', 'garage_custom_orders',
        'garage_owner_preferences', 'garage_owner_gift_offer', 'garage_mechanic_rates', 'garage_pay_worklist',
        'garage_sheet_pull_sources', 'garage_ledger_imports', 'garage_alfort_mirror', 'garage_report_month',
    }
    assert rpc_names <= allowed, rpc_names
    body = page.locator('body').inner_text()
    assert not re.search(r'€|\bEUR\b|\bVAT\b', body), body
    if not owner_home:
        assert not re.search(r'\bBYN\b', body), body


def new_page(browser, fixture, viewport=None, service_workers='block'):
    context = browser.new_context(
        viewport=viewport or {'width': 1440, 'height': 1000},
        service_workers=service_workers,
    )
    context.add_init_script('globalThis.__garageTest = ' + json.dumps(fixture) + ';')
    errors = []
    live_requests = []
    context.route('**/garage_stock/sdk.js', lambda route: route.fulfill(
        content_type='text/javascript', body=fake_browser_module()))

    def reject_live(route):
        live_requests.append(route.request.url)
        route.abort()

    context.route(re.compile(r'https://[^/]*supabase\.(?:co|com)/'), reject_live)
    page = context.new_page()
    page.on('pageerror', lambda error: errors.append(str(error)))
    return context, page, errors, live_requests


def check_bundled_client(browser, base):
    # The remaining scenarios use a fixture. Exercise the actual published SDK
    # with empty browser storage and block every request outside the local origin.
    external = []
    with browser.new_context(service_workers='block') as context:
        def local_only(route):
            if urlsplit(route.request.url).netloc == urlsplit(base).netloc:
                route.continue_()
            else:
                external.append(urlsplit(route.request.url).netloc)
                route.abort()

        context.route('**/*', local_only)
        page = context.new_page()
        page.goto(base + '/index.html')
        expect(page.get_by_role('button', name='Войти', exact=True)).to_be_visible()
        assert page.evaluate("""async () => {
          const {sb, publicApiOrigin} = await import('./sdk.js');
          return new URL(publicApiOrigin).protocol === 'https:' &&
            (await sb.auth.getSession()).data.session === null;
        }""")
    assert not external, external


def ready(page, name):
    expect(page.locator('.account-menu > summary')).to_have_text(name)


def sign_out(page):
    page.locator('.account-menu > summary').click()
    page.get_by_role('button', name='Выйти', exact=True).click()


def run(args):
    built = args.directory.resolve()
    assert (built / 'index.html').exists(), 'Build the site first.'
    cache_name = json.loads((built / 'release.json').read_text())['cache']
    assert re.fullmatch(r'garage-log-(?:local-[0-9a-f]{16}|sha-[0-9a-f]{40})', cache_name), cache_name
    args.output.mkdir(parents=True, exist_ok=True)
    server, base = serve(built)
    passed = []
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=args.chromium, headless=True,
                                             args=['--no-sandbox'])
        try:
            # Both roles load only their own workspace navigation.
            for role, name, expected_links, forbidden in [
                ('admin', 'Test Owner', ['Сегодня', 'Заказы', 'Расписание', 'К закрытию', 'Отчёты', 'Механики', 'Настройки'], 'История'),
                ('mechanic', 'Test Mechanic', ['Мои работы', 'Календарь', 'История', 'Мои выплаты'], 'Отчёты'),
            ]:
                viewport = {'width': 320, 'height': 844} if role == 'mechanic' else None
                context, page, errors, live = new_page(browser, {'profile': {'name': name, 'role': role}}, viewport)
                page.goto(base + '/index.html')
                ready(page, name)
                nav = page.get_by_role('navigation', name='Кабинет владельца' if role == 'admin' else 'Кабинет механика')
                links = nav.get_by_role('link')
                expect(links).to_have_count(len(expected_links))
                for index, label in enumerate(expected_links):
                    expect(links.nth(index)).to_have_accessible_name(label)
                    expect(links.nth(index)).to_be_visible()
                expect(page.get_by_role('link', name=forbidden, exact=True)).to_have_count(0)
                page.evaluate("location.hash = '#reports'" if role == 'mechanic' else "location.hash = '#assigned'")
                expect(nav.get_by_role('link', name=expected_links[0], exact=True)).to_have_attribute('aria-current', 'page')
                check_no_private_data(page, owner_home=(role == 'admin'))
                assert not errors, errors
                assert not live, live
                if role == 'admin':
                    page.screenshot(path=str(args.output / 'owner-workspace.png'), full_page=True)
                    expect(page.get_by_role('link', name='Approved works', exact=True)).to_have_count(0)
                    page.evaluate("location.hash = '#catalogue'")
                    expect(page.get_by_role('heading', name='Мастерская', exact=True)).to_be_visible()
                    nav.get_by_role('link', name='Расписание', exact=True).click()
                    expect(page.get_by_role('heading', name='Расписание', exact=True)).to_be_visible()
                    page.get_by_role('link', name='Перейти к содержимому', exact=True).evaluate('link => link.click()')
                    expect(nav.get_by_role('link', name='Расписание', exact=True)).to_have_attribute('aria-current', 'page')
                    assert page.evaluate("document.activeElement.id === 'main-content'")
                    check_no_private_data(page, owner_home=True)
                else:
                    expect(page.get_by_role('button', name='Поиск и действия')).to_have_count(0)
                    page.screenshot(path=str(args.output / 'mechanic-workspace.png'), full_page=True)
                    assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
                sign_out(page)
                expect(page.get_by_role('button', name='Войти', exact=True)).to_be_visible()
                expect(page.get_by_role('navigation')).to_have_count(0)
                expect(page.get_by_text(name, exact=True)).to_have_count(0)
                passed.append(role + ' role, route guard, workspace/privacy and logout')
                context.close()

            exercise_owner_comments(browser, base, sys.modules[__name__])
            passed.append('Owner review of an active visit with a mechanic comment')
            context, page, errors, live = new_page(browser, {'profile': {'name': 'Test Manager', 'role': 'manager'}})
            page.goto(base + '/index.html#manager-orders')
            expect(page.get_by_role('heading', name='Не удалось открыть рабочее пространство')).to_be_visible()
            expect(page.get_by_role('navigation')).to_have_count(0)
            assert page.evaluate("__garageCalls.every(call => call.method !== 'rpc')")
            assert not errors and not live, (errors, live)
            context.close()
            passed.append('Manager profile cannot open an application workspace')

            # Sign-in uses a real form, prevents duplicate submits, and shows useful errors.
            context, page, errors, live = new_page(browser, {
                'signedIn': False, 'loginError': 'Invalid login credentials', 'loginDelay': 250,
            }, {'width': 390, 'height': 844})
            page.goto(base + '/index.html')
            page.get_by_label('Имя или электронная почта', exact=True).fill('test@example.invalid')
            page.get_by_label('Пароль', exact=True).fill('not-a-real-password')
            page.get_by_role('button', name='Войти', exact=True).click()
            button = page.locator('form button[type="submit"]')
            expect(button).to_be_disabled()
            expect(page.get_by_text('Неверный адрес электронной почты или пароль.', exact=True)).to_be_visible()
            assert page.evaluate("__garageCalls.filter(c => c.method === 'signInWithPassword').length") == 1
            expect(button).to_be_enabled()
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
            page.screenshot(path=str(args.output / 'sign-in-mobile.png'), full_page=True)
            assert not errors, errors
            assert not live, live
            passed.append('mobile sign-in, error handling and in-flight submit guard')
            context.close()

            for identifier, feedback, notification in [
                ('fixture@example.invalid', 'Неверный адрес электронной почты или пароль.', 'TOKEN_REFRESHED'),
                ('Тестовый механик', 'Неверное имя или пароль.', 'TOKEN_REFRESHED'),
                ('fixture@example.invalid', 'Неверный адрес электронной почты или пароль.', 'SIGNED_IN'),
                ('Тестовый механик', 'Неверное имя или пароль.', 'SIGNED_IN'),
            ]:
                context, page, errors, live = new_page(browser, {
                    'signedIn': False, 'loginError': 'Invalid login credentials', 'notificationDuringLogin': notification,
                })
                page.goto(base + '/index.html')
                page.get_by_label('Имя или электронная почта', exact=True).fill(identifier)
                page.get_by_label('Пароль', exact=True).fill('not-a-real-password')
                page.get_by_role('button', name='Войти', exact=True).click()
                expect(page.get_by_text(feedback, exact=True)).to_be_visible()
                expect(page.get_by_role('navigation')).to_have_count(0)
                assert not page.evaluate("__garageCalls.some(c => c.method === 'rpc' || c.method === 'from')")
                assert not errors and not live, (errors, live)
                context.close()
            passed.append('A passive session renewal cannot authorize rejected login by name or email')

            context, page, errors, live = new_page(browser, {
                'signedIn': False, 'profile': {'name': 'Test Mechanic', 'role': 'mechanic'},
            })
            page.goto(base + '/index.html')
            page.get_by_label('Имя или электронная почта', exact=True).fill('test@example.invalid')
            page.get_by_label('Пароль', exact=True).fill('not-a-real-password')
            page.get_by_role('button', name='Войти', exact=True).click()
            ready(page, 'Test Mechanic')
            expect(page.get_by_role('link', name='Мои работы', exact=True)).to_be_visible()
            expect(page.get_by_role('link', name='Отчёты', exact=True)).to_have_count(0)
            check_no_private_data(page)
            assert not errors, errors
            assert not live, live
            passed.append('successful sign-in opens the verified mechanic workspace')
            context.close()

            context, page, errors, live = new_page(browser, {'signedIn': False})
            page.goto(base + '/index.html')
            page.get_by_role('button', name='Восстановить пароль', exact=True).click()
            page.get_by_label('Электронная почта', exact=True).fill('mechanic@example.invalid')
            page.get_by_role('button', name='Получить ссылку', exact=True).click()
            expect(page.get_by_role('status')).to_contain_text('Если учётная запись существует')
            assert page.evaluate("__garageCalls.find(c => c.method === 'resetPasswordForEmail').redirectTo") == base + '/account.html'
            assert not errors and not live
            context.close()
            passed.append('Password reset targets the persistent account callback and hides account existence')

            # Missing, unsupported and inactive accounts cannot receive a workspace.
            for profile in (None, {'name': 'Unexpected User', 'role': 'manager'},
                            {'name': 'Inactive User', 'role': 'mechanic', 'active': False}):
                context, page, errors, live = new_page(browser, {'profile': profile})
                page.goto(base + '/index.html')
                expect(page.get_by_role('button', name='Выйти', exact=True)).to_be_visible()
                expect(page.get_by_role('navigation')).to_have_count(0)
                check_no_private_data(page)
                assert not errors, errors
                assert not live, live
                context.close()
            passed.append('missing profiles, unknown roles and inactive users denied')

            # Session expiry must win a race against a slow profile fetch.
            context, page, errors, live = new_page(browser, {'profileDelay': 600})
            page.goto(base + '/index.html')
            page.wait_for_function("(globalThis.__garageCalls || []).some(c => c.method === 'from')")
            page.evaluate('__garageAuth.signOut()')
            expect(page.get_by_role('button', name='Войти', exact=True)).to_be_visible()
            page.wait_for_timeout(750)
            expect(page.get_by_role('button', name='Войти', exact=True)).to_be_visible()
            expect(page.get_by_role('navigation')).to_have_count(0)
            assert not errors, errors
            assert not live, live
            passed.append('session expiry wins delayed-profile race')
            context.close()

            # The SDK can announce another account just before the old profile resolves.
            for existing_session in (True, False):
                context, page, errors, live = new_page(browser, {
                    'signedIn': existing_session,
                    'profile': {'name': 'Previous Owner', 'role': 'admin'},
                    'switchDuringProfile': {'id': 'second-account', 'profile': {'name': 'Next Mechanic', 'role': 'mechanic'}},
                })
                page.add_init_script("""(() => {
                    window.__displayedProfiles = [];
                    new MutationObserver(() => {
                        const name = document.querySelector('.account-menu > summary')?.textContent;
                        if (name) __displayedProfiles.push(name.trim());
                    }).observe(document, { childList: true, subtree: true, characterData: true });
                })()""")
                page.goto(base + '/index.html#orders')
                if not existing_session:
                    page.get_by_label('Имя или электронная почта', exact=True).fill('fixture@example.invalid')
                    page.get_by_label('Пароль', exact=True).fill('not-a-real-password')
                    page.get_by_role('button', name='Войти', exact=True).click()
                ready(page, 'Next Mechanic')
                assert 'Previous Owner' not in page.evaluate('__displayedProfiles')
                check_no_private_data(page)
                assert not errors and not live, (errors, live)
                context.close()
            passed.append('Switching accounts during startup or manual sign-in cannot mount a stale Owner profile')

            context, page, errors, live = new_page(browser, {})
            page.goto(base + '/index.html#cash-flow')
            ready(page, 'Test Owner')
            expect(page.get_by_label('Период журнала')).to_be_attached()
            expect(page).to_have_url(base + '/index.html#reports')
            page.evaluate("__garageAuth.recover('second-account', {name:'Next Mechanic',role:'mechanic'})")
            ready(page, 'Next Mechanic')
            expect(page.get_by_label('Период журнала')).to_have_count(0)
            expect(page.get_by_role('link', name='Мои работы', exact=True)).to_be_visible()
            assert not errors and not live, (errors, live)
            context.close()
            passed.append('A recovery session for another account replaces the open Owner cash register')

            exercise_preload(browser, base, new_page)
            passed.append('Shared parallel data on warm mechanic tabs and late owner report isolation')

            # The account callback remains verified, scrubbed and usable after configuration refactor.
            for flow in ('invite', 'recovery'):
                context, page, errors, live = new_page(browser, {})
                page.goto(base + '/account.html#access_token=fake-test-token&type=' + flow)
                expect(page.get_by_label('Имя для входа', exact=True)).to_have_count(0)
                expect(page.get_by_label('Новый пароль', exact=True)).to_be_visible()
                assert page.url == base + '/account.html', page.url
                page.get_by_label('Новый пароль', exact=True).fill('a-long-test-password')
                page.get_by_label('Повторите новый пароль', exact=True).fill('a-long-test-password')
                page.get_by_role('button', name='Сохранить пароль', exact=True).click()
                expect(page.get_by_role('heading', name='Пароль сохранён', exact=True)).to_be_visible()
                assert not errors, errors
                assert not live, live
                context.close()
            passed.append('invitation and recovery callback verification, URL cleanup and password form')

            for path, fixture in (
                ('/account.html?code=unsupported-test-code', {}),
                ('/account.html#error=access_denied', {}),
                ('/account.html', {'signedIn': False}),
            ):
                context, page, errors, live = new_page(browser, fixture)
                page.goto(base + path)
                expect(page.get_by_text('Ссылка отсутствует, недействительна или срок её действия истёк.', exact=True)).to_be_visible()
                expect(page.get_by_label('Новый пароль', exact=True)).not_to_be_visible()
                assert page.url == base + '/account.html', page.url
                assert not errors, errors
                context.close()
            passed.append('unsupported and failed account callbacks rejected and scrubbed')

            passed.extend(exercise_accounts(browser, base, new_page))

            # Real service-worker upgrade: install a minimal v5 worker on the same scope first.
            check_bundled_client(browser, base)
            passed.append('real bundled SDK starts with an empty session and no external requests')
            CACHE_CHECK.check_cache_upgrade(browser, server, base, new_page, cache_name)
            passed.append('production v8 upgrade and rollback, offline shell, sibling-cache preservation and account exclusions')
            CACHE_CHECK.check_section_reload(browser, server, base, new_page, cache_name)
            passed.append('offline section reload, protected calendar visits and profile revalidation on reconnect')
        finally:
            browser.close()
            server.shutdown()
            server.server_close()
    result = {'passed': passed, 'count': len(passed), 'live_database_requests': 0}
    (args.output / 'result.json').write_text(json.dumps(result, indent=2) + '\n')
    print(json.dumps(result, indent=2))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--directory', type=Path, default=ROOT / 'dist')
    parser.add_argument('--output', type=Path, default=Path('/workspace/scratch/skeleton-smoke'))
    parser.add_argument('--chromium', default='/usr/bin/chromium')
    run(parser.parse_args())
