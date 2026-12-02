"""Exercise Today refresh in three signed-in displays sharing the location's real API budget."""
from contextlib import ExitStack
from datetime import datetime, timedelta, timezone

from playwright.sync_api import expect


def is_today(request):
    return request.url.endswith('/api/staff/graphql') and 'query OfficeToday' in (request.post_data or '')


def verify_today_refresh(signed_in_context, origin):
    context = signed_in_context.browser.new_context(storage_state=signed_in_context.storage_state(), locale='en-US')
    start = datetime.now(timezone.utc)
    context.clock.install(time=start)
    context.clock.pause_at(start + timedelta(seconds=1))
    displays = []
    try:
        for _ in range(3):
            page = context.new_page()
            responses = []
            page.on("response", lambda reply, seen=responses: seen.append(reply.status) if is_today(reply.request) else None)
            page.goto(origin + '/today?view=work', wait_until='domcontentloaded')
            expect(page.get_by_role('heading', name='Crew right now')).to_be_visible()
            assert responses == [200], responses
            displays.append((page, responses))
        with ExitStack() as pending:
            for page, _ in displays:
                pending.enter_context(page.expect_response(lambda reply: is_today(reply.request)))
            context.clock.fast_forward(60000)
        for page, responses in displays:
            expect(page.get_by_role('heading', name='Crew right now')).to_be_visible()
            assert responses == [200, 200], responses
            page.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
            page.wait_for_timeout(25)
            assert len(responses) == 2, responses

        for page, _ in displays[1:]:
            page.close()
        page, responses = displays[0]
        # A network request notification can arrive before its interception callback is dispatched.
        # Signal from that callback itself. Count fetch starts in the document to catch duplicates
        # even while another request is held and no second network response has completed.
        page.evaluate("""() => {
            window.todayFetchStarts = 0;
            const fetch = window.fetch;
            window.fetch = function(input, options) {
                if (typeof options?.body === 'string' && options.body.includes('query OfficeToday'))
                    window.todayFetchStarts++;
                return fetch.call(this, input, options);
            };
        }""")
        held = []
        def hold(route):
            if is_today(route.request) and not held:
                held.append(route)
                page.evaluate("console.debug('Today refresh intercepted by test')")
            else:
                route.continue_()
        page.route('**/api/staff/graphql', hold)
        with page.expect_console_message(predicate=lambda event: event.text == 'Today refresh intercepted by test'):
            page.clock.fast_forward(60000)
        assert len(held) == 1
        page.evaluate("for(let n=0;n<4;n++) document.dispatchEvent(new Event('visibilitychange'))")
        page.clock.fast_forward(60000)
        assert page.evaluate('window.todayFetchStarts') == 1
        assert len(responses) == 2, responses
        with page.expect_response(lambda reply: is_today(reply.request)):
            held[0].fulfill(status=429, headers={'content-type': 'application/json','retry-after':'8'},
                            json={'error':{'message':'Rate limit reached'}})
        stale = page.get_by_text('Showing the last update. Refresh will retry automatically.')
        expect(stale).to_be_visible()
        expect(page.get_by_role('heading', name='Crew right now')).to_be_visible()
        page.evaluate("document.dispatchEvent(new Event('visibilitychange'))")
        page.clock.fast_forward(7000)
        assert page.evaluate('window.todayFetchStarts') == 1
        assert responses == [200, 200, 429], responses
        with page.expect_response(lambda reply: is_today(reply.request)):
            page.clock.fast_forward(1001)
        expect(stale).to_have_count(0)
        assert responses == [200, 200, 429, 200], responses

        page.evaluate("""Object.defineProperty(document,'hidden',{configurable:true,value:true});
                     document.dispatchEvent(new Event('visibilitychange'))""")
        page.clock.fast_forward(180000)
        assert page.evaluate('window.todayFetchStarts') == 2
        assert len(responses) == 4, responses
        with page.expect_response(lambda reply: is_today(reply.request)):
            page.evaluate("""delete document.hidden; document.dispatchEvent(new Event('visibilitychange'))""")
        assert responses == [200, 200, 429, 200, 200], responses
        return [len(seen) for _, seen in displays]
    finally:
        context.close()
