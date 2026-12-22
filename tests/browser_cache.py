"""Exercise a tab across a real upgrade and rollback, on the loopback test server."""
from contextlib import contextmanager
import json
import os
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile

from playwright.sync_api import expect

BASELINE = '5b89aa5ece5dc3ff65e262c194338cf326ac5ed5'
ROOT = Path(__file__).resolve().parents[1]


@contextmanager
def legacy_build():
    with tempfile.TemporaryDirectory(prefix='garage-legacy-pages-') as directory:
        checkout = Path(directory)
        paths = ['scripts/build-pages.py', 'index.html', 'account.html', 'account.js', 'app.js',
                 'src', 'icons', 'styles.css', 'ledger.css', 'sw.js', 'manifest.webmanifest']
        archive = checkout / 'baseline.tar'
        subprocess.run(['git', 'archive', '--format=tar', '--output', str(archive), BASELINE, '--', *paths],
                       cwd=ROOT, check=True)
        with tarfile.open(archive) as files:
            files.extractall(checkout, filter='data')
        env = {**os.environ, 'SUPABASE_URL': 'https://baseline.invalid',
               'SUPABASE_PUBLISHABLE_KEY': 'sb_publishable_legacy_fixture'}
        env.pop('GARAGE_RELEASE_SHA', None)
        subprocess.run([sys.executable, str(checkout / 'scripts/build-pages.py')], cwd=checkout, env=env,
                       check=True, stdout=subprocess.DEVNULL)
        yield checkout / 'dist'


def check_cache_upgrade(browser, server, base, new_page, cache_name):
    current = Path(server.RequestHandlerClass.keywords['directory'])
    with legacy_build() as legacy:
        old_cache = json.loads((legacy / 'release.json').read_text())['cache']
        context = None
        try:
            server.release_root = legacy
            server.stub_config = True
            context, tab, errors, live = new_page(browser, {'signedIn': False}, service_workers='allow')
            tab.goto(base + '/index.html')
            expect(tab.get_by_role('button', name='Войти', exact=True)).to_be_visible()
            tab.evaluate('navigator.serviceWorker.ready')
            tab.reload()
            tab.wait_for_function('navigator.serviceWorker.controller !== null')
            observer = context.new_page()
            # Outside the worker's scope, so its open page never blocks activation.
            observer.goto(base.rsplit('/', 1)[0] + '/')
            observer.evaluate("caches.open('another-app-v1').then(cache => cache.put('/sibling', new Response('keep')))")
            registration = observer.evaluate_handle('scope => navigator.serviceWorker.getRegistration(scope)', base + '/')
            for directory, retiring, incoming in [(current, old_cache, cache_name), (legacy, cache_name, old_cache)]:
                server.release_root = directory
                tab.evaluate("navigator.serviceWorker.getRegistration().then(reg => reg.update())")
                observer.wait_for_function("reg => reg.waiting?.state === 'installed'", arg=registration)
                replacement = registration.evaluate_handle('reg => reg.waiting')
                # The old tab still owns its complete version while the replacement waits.
                assert tab.evaluate('name => caches.has(name)', retiring)
                expect(tab.get_by_role('button', name='Войти', exact=True)).to_be_visible()
                tab.close()
                observer.wait_for_function("worker => worker.state === 'activated'", arg=replacement)
                replacement.dispose()
                assert observer.evaluate("""async ([current, previous]) =>
                    await caches.has(current) && !await caches.has(previous)""", [incoming, retiring])
                tab = context.new_page()
                tab.on('pageerror', lambda error: errors.append(str(error)))
                tab.goto(base + '/index.html')
                expect(tab.get_by_role('button', name='Войти', exact=True)).to_be_visible()
                tab.wait_for_function('navigator.serviceWorker.controller !== null')
                if incoming == cache_name:
                    urls = tab.evaluate("name => caches.open(name).then(c => c.keys()).then(keys => keys.map(r => new URL(r.url).pathname))", incoming)
                    assert any('/assets/' in path and path.endswith('.css') for path in urls), urls
                    assert '/garage_stock/sdk.js' in urls
                    assert not any('account' in path or 'release.json' in path for path in urls), urls
                    tab.evaluate("""async () => { await fetch('./account.html?code=synthetic');
                        await fetch('./release.json'); await fetch('./index.html?token_hash=synthetic'); }""")
                    assert not tab.evaluate("name => caches.open(name).then(c => c.keys()).then(keys => keys.some(r => r.url.includes('?') || r.url.endsWith('/release.json')))", incoming)
                    context.set_offline(True)
                    try:
                        tab.reload()
                        expect(tab.get_by_role('heading', name='Нет подключения к интернету')).to_be_visible()
                        assert tab.evaluate("""async () => {
                          const results = await Promise.allSettled([
                            fetch('./account.html?code=synthetic', {cache: 'no-store'}),
                            fetch('./index.html', {headers: {Authorization: 'Bearer synthetic'}, cache: 'no-store'})
                          ]);
                          return results.every(result => result.status === 'rejected');
                        }"""), 'Private or authorization-bearing requests must bypass the offline shell'
                    finally:
                        context.set_offline(False)
                    expect(tab.get_by_role('button', name='Войти', exact=True)).to_be_visible()
            assert observer.evaluate("caches.has('another-app-v1')")
            assert not errors, errors
            assert not live, live
        finally:
            if context:
                context.close()
            server.stub_config = False
            server.release_root = current


def check_section_reload(browser, server, base, new_page, cache_name):
    """Reload a real controlled navigation offline, then revalidate the session."""
    from mechanic_calendar_browser import fixture

    server.stub_config = True
    context, page, errors, live = new_page(browser, fixture(), {'width': 390, 'height': 844}, service_workers='allow')
    try:
        page.clock.set_fixed_time('2026-12-29T11:00:00Z')
        page.goto(base + '/index.html#calendar')
        expect(page.locator('.mechanic-calendar-week')).to_be_visible()
        page.evaluate('navigator.serviceWorker.ready')
        page.reload()
        page.wait_for_function('!!navigator.serviceWorker.controller')
        expect(page.locator('.mechanic-calendar-week')).to_be_visible()
        initial = page.evaluate('name => caches.open(name).then(c => c.keys()).then(list => list.map(r => r.url).sort())', cache_name)

        def offline_reload():
            url = page.url
            context.set_offline(True)
            response = page.reload()
            assert response.status == 200 and response.from_service_worker
            expect(page.get_by_role('heading', name='Нет подключения к интернету')).to_be_visible()
            expect(page).to_have_url(url)
            expect(page.locator('.workspace')).to_have_count(0)
            assert not page.evaluate('globalThis.__garageCalls?.length')
            assert page.evaluate('name => caches.open(name).then(c => c.keys()).then(list => list.map(r => r.url).sort())',
                                 cache_name) == initial

        for path, target in [
            ('/', '.mb-order-list'),
            ('/index.html', '.mb-order-list'),
            ('/index.html#calendar', '.mechanic-calendar-week'),
            ('/#my-work', '.mb-order-list'),
            ('/index.html#calendar/2026-12-28/v1-0', '[data-vehicle-id="v1-0"].mb-open'),
            ('/#calendar/2026-12-28/v6-0', '[data-vehicle-id="v6-0"].mb-open'),
            ('/index.html#history', '.mb-history'),
            ('/index.html#my-pay', 'h1[data-route-heading]'),
        ]:
            page.goto(base + path)
            expect(page.locator(target).first).to_be_visible()
            offline_reload()
            if path == '/index.html#calendar':
                with page.expect_navigation() as retry:
                    page.get_by_role('button', name='Повторить', exact=True).click()
                assert retry.value.from_service_worker
                expect(page.get_by_role('heading', name='Нет подключения к интернету')).to_be_visible()
            context.set_offline(False)
            expect(page.locator(target).first).to_be_visible()
            expect(page).to_have_url(base + path)
            assert page.evaluate("__garageCalls.some(c=>c.method==='from' && c.table==='profiles')")
            if '#calendar/' in path:
                page.locator('.mechanic-back').click()
                visit = page.locator('[data-calendar-visit="s-' + path.split('/')[-1] + '"]')
                expect(visit).to_be_focused()
                expect(visit).to_be_in_viewport(ratio=1)

        page.goto(base + '/#calendar')
        expect(page.locator('.mechanic-calendar-week')).to_be_visible()
        # A connection lost during startup should not leave a failed check
        # on screen or authorize the workspace with the old response.
        offline_reload()
        page.evaluate('__garageTest.userDelay = 2000')
        context.set_offline(False)
        page.wait_for_function("globalThis.__garageCalls?.some(c=>c.method==='getUser')")
        context.set_offline(True)
        expect(page.get_by_role('heading', name='Нет подключения к интернету')).to_be_visible()
        page.evaluate('__garageTest.userDelay = 0')
        context.set_offline(False)
        expect(page.locator('.mechanic-calendar-week')).to_be_visible()
        assert page.evaluate("__garageCalls.filter(c=>c.method==='getUser').length") == 2

        # A previous successful session cannot authorize a disabled profile.
        offline_reload()
        page.evaluate('__garageTest.profile.active = false')
        context.set_offline(False)
        expect(page.get_by_text('Доступ отключён.', exact=False)).to_be_visible()
        expect(page.locator('.workspace')).to_have_count(0)
        assert not page.evaluate("__garageCalls.some(c=>c.method==='rpc')")
        assert not errors and not live, (errors, live)

        # A separate owner browser must also return to the selected week.
        context.close()
        context, page, errors, live = new_page(browser, {'profile': {'name': 'Owner', 'role': 'admin'}},
                                                service_workers='allow')
        page.goto(base + '/index.html')
        owner = page.get_by_role('navigation', name='Кабинет владельца')
        expect(owner.get_by_role('link', name='Сегодня', exact=True)).to_have_attribute('aria-current', 'page')
        page.evaluate('navigator.serviceWorker.ready')
        page.reload()
        page.wait_for_function('!!navigator.serviceWorker.controller')
        for path, name in [('/index.html', 'Сегодня'), ('/#home?week=2026-12-28', 'Расписание')]:
            page.goto(base + path)
            current = owner.get_by_role('link', name=name, exact=True)
            expect(current).to_have_attribute('aria-current', 'page')
            offline_reload()
            context.set_offline(False)
            expect(current).to_have_attribute('aria-current', 'page')
            expect(page).to_have_url(base + path)
        for path, title in [('/index.html#reports?panel=acts', 'Акты и поступления'),
                            ('/#reports?panel=results', 'Результаты по заказам')]:
            page.goto(base + path)
            panel = page.get_by_role('dialog', name=title, exact=True)
            expect(panel).to_be_visible()
            offline_reload()
            context.set_offline(False)
            expect(panel).to_be_visible()
            expect(page).to_have_url(base + path)
            page.keyboard.press('Escape')
            expect(panel).to_have_count(0)
        assert not errors and not live, (errors, live)
    finally:
        context.close()
        server.stub_config = False
