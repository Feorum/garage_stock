"""Warm tab transitions through real entry points with delayed synthetic RPCs."""
from playwright.sync_api import expect


def watch_loading(page):
    page.evaluate("""() => {
      window.__loadingScreens = [];
      new MutationObserver(records => {
        for (const record of records) for (const node of record.addedNodes) {
          const label = node.textContent?.match(/Загружаем[^…]{0,30}…|Загрузка закрытых записей журнала…|Обновляем журнал…/);
          if (label) __loadingScreens.push(label[0]);
        }
      }).observe(document.querySelector('main'), {subtree:true, childList:true});
    }""")


def exercise_preload(browser, base, new_page):
    ctx, page, errors, live = new_page(browser, {
        'profile': {'role': 'mechanic', 'name': 'Механик'},
    }, {'width': 390, 'height': 844})
    try:
        # Keep one response pending while switching away and back. The two
        # consumers of the statement must share that exact in-flight request.
        page.add_init_script("""
          window.__holdStatement = new Promise(resolve => { window.__finishStatement = resolve });
          window.__garageRpcFixture = async (name, args) => {
            if (name === 'garage_list_orders') return {data:[]};
            if (name === 'garage_mechanic_week') return {data:{version:0,layout:'rows',visits:[]}};
            if (name === 'garage_my_statement') {
              await __holdStatement;
              return {data:{accruals:[],payouts:[],unpaid:[]}};
            }
            throw new Error('Unexpected request: '+name);
          };
        """)
        page.goto(base + '/index.html#my-work')
        expect(page.get_by_text('Заказов пока нет.', exact=True)).to_be_visible()
        nav = page.get_by_role('navigation', name='Кабинет механика')
        names = ['garage_list_orders', 'garage_mechanic_week', 'garage_my_statement']
        page.wait_for_function('names=>names.every(n=>__garageCalls.some(c=>c.name===n))', arg=names)
        for label in ('Мои выплаты', 'Календарь', 'История', 'Мои выплаты'):
            nav.get_by_role('link', name=label, exact=True).click()
            expect(page.get_by_role('heading', name=label, level=1, exact=True)).to_be_visible()
        page.evaluate('__finishStatement()')
        expect(page.locator('.statement-totals')).to_be_visible()
        watch_loading(page)
        for label, selector in [('Мои работы', '.mb-queue .mb-empty'), ('История', '.mb-history .mb-empty'),
                                ('Календарь', '.mechanic-calendar-week'), ('Мои выплаты', '.statement-totals')] * 2:
            nav.get_by_role('link', name=label, exact=True).click()
            expect(page.locator(selector)).to_be_visible()
        calls = page.evaluate("__garageCalls.filter(c=>c.method==='rpc').map(c=>c.name)")
        assert sorted(calls) == sorted(names), calls
        assert not page.evaluate('__loadingScreens')
        assert not errors and not live, (errors, live)
    finally:
        ctx.close()

    ctx, page, errors, live = new_page(browser, {'profile': {'name': 'Owner', 'role': 'admin'}})
    try:
        # The server may finish a previous owner's read after the SDK has
        # changed accounts. Resolve it while the mechanic is already signed in.
        page.add_init_script("""
          window.__lateOwner = new Promise(resolve => { window.__finishOwner = resolve });
          window.__garageRpcFixture = async (name,args) => {
            if (name === 'garage_report_month') {
              await __lateOwner;
              const sums={received:'123456789',spent:'0',count:0};
              window.__returned = true;
              return {data:{month:args.p_month,snapshot:'owner-private-marker',as_of:args.p_month,
                totals:sums,selection:sums,rows:[],staff:[],results:[],acts:[],pending:[],expenses:[],next:null}};
            }
            if (name === 'garage_mechanic_week') return {data:{version:0,layout:'rows',visits:[]}};
            if (name === 'garage_my_statement') return {data:{accruals:[],payouts:[],unpaid:[]}};
            if (name === 'garage_owner_preferences') return {data:{}};
            return {data:[]};
          };
        """)
        page.goto(base + '/index.html#today')
        page.wait_for_function("globalThis.__garageCalls?.some(c=>c.name==='garage_report_month')")
        assert page.evaluate("__garageCalls.some(c=>c.name==='garage_alfort_mirror')")
        assert not page.evaluate("__garageCalls.some(c=>c.name==='garage_my_statement')")
        page.evaluate("__garageAuth.recover('other', {name:'Next',role:'mechanic'})")
        expect(page.get_by_role('navigation', name='Кабинет механика')).to_be_visible()
        page.evaluate('__finishOwner()')
        page.wait_for_function('!!window.__returned')
        page.get_by_role('link', name='Мои выплаты', exact=True).click()
        expect(page.locator('.statement-totals')).to_be_visible()
        expect(page.locator('.owner-journal, .jr-totals, .owner-space')).to_have_count(0)
        assert not page.evaluate(r"""() => [document.body.innerText,JSON.stringify(localStorage),
          JSON.stringify(sessionStorage),JSON.stringify(history.state)].some(t=>t?.includes('owner-private-marker') ||
          t?.replace(/\D/g,'').includes('123456789'))""")
        assert page.evaluate("__garageCalls.filter(c=>c.name==='garage_report_month').length") == 1
        assert not errors and not live, (errors, live)
    finally:
        ctx.close()

    exercise_journal_refresh(browser, base, new_page)


def exercise_journal_refresh(browser, base, new_page):
    """Revalidate a hot report in place and keep the chosen month on access recovery."""
    ctx, page, errors, live = new_page(browser, {'userId': 'owner', 'profile': {'name': 'Owner', 'role': 'admin'}})
    try:
        page.clock.install(time='2026-12-29T11:00:00Z')
        page.goto(base + '/index.html#reports')
        journal = page.locator('.owner-journal')
        expect(journal.locator('.jr-log')).to_be_visible()
        watch_loading(page)
        page.evaluate("""() => {
          __garageTest.rpcDelays = {garage_report_month: 220};
          dispatchEvent(new Event('focus'));
        }""")
        page.wait_for_function("__garageCalls.filter(c=>c.name==='garage_report_month').length===2")
        expect(journal.locator('.jr-log')).to_have_attribute('aria-busy', 'false')
        # Complete the delayed focus read before denying the November request.
        page.clock.run_for(300)
        assert not page.evaluate('__loadingScreens')

        page.evaluate("__garageTest.rpcErrors = {garage_report_month:{code:'42501',message:'Denied'}}")
        journal.get_by_role('button', name='Предыдущий месяц', exact=True).click()
        expect(journal.locator('[role=alert]')).to_contain_text('Доступ к записи закрыт')
        expect(journal.locator('.jr-totals, .jr-log')).to_have_count(0)
        journal.get_by_role('button', name='Повторить', exact=True).click()
        expect(journal.locator('.jr-log')).to_be_visible()
        expect(journal.get_by_label('Период журнала')).to_have_value('2026-11')
        assert page.evaluate("__garageCalls.filter(c=>c.name==='garage_report_month').at(-1).args.p_month") == '2026-11-01'
        # A recovery event on the same ID is still a new authenticated session.
        page.evaluate("__garageAuth.recover('owner', {name:'Recovered',role:'admin'})")
        expect(page.locator('.account-menu > summary')).to_have_text('Recovered')
        expect(journal.get_by_label('Период журнала')).to_have_value('2026-12')
        expect(journal.locator('.jr-log')).to_be_visible()
        assert not errors and not live, (errors, live)
    finally:
        ctx.close()

    ctx, page, errors, live = new_page(browser, {'rpcDelays': {'garage_report_month': 450}})
    try:
        page.goto(base + '/index.html#cash-flow')
        page.wait_for_function("globalThis.__garageCalls?.some(c=>c.name==='garage_report_month')")
        page.evaluate("dispatchEvent(new Event('focus'))")
        expect(page).to_have_url(base + '/index.html#reports')
        expect(page.locator('.jr-log')).to_be_visible()
        expect(page.locator('.workspace-tool [role=alert]')).to_have_count(0)
        assert not errors and not live, (errors, live)
    finally:
        ctx.close()
