"""Exercise the staff schedule and public read-only iCal URL on a disposable local workspace."""
import json
import os
from urllib.parse import urlparse
from urllib.request import Request, urlopen
from uuid import uuid4
from datetime import datetime
from zoneinfo import ZoneInfo

from playwright.sync_api import sync_playwright, expect

expect.set_options(timeout=15000)
api, web = (os.environ[k].rstrip('/') for k in ('FSM_API_ORIGIN', 'FSM_WEB_ORIGIN'))
tenant, email, password = (os.environ[k] for k in ('FSM_TEST_TENANT', 'FSM_TEST_EMAIL', 'FSM_TEST_PASSWORD'))
assert all(urlparse(url).hostname in ('localhost', '127.0.0.1', '::1') for url in (api, web))


def post(path, payload, token=None):
    headers = {'Content-Type': 'application/json'}
    if token:
        headers['Authorization'] = 'Bearer ' + token
    with urlopen(Request(api + path, json.dumps(payload).encode(), headers), timeout=25) as res:
        return json.load(res)


def run():
    token = post('/v1/session/login', {'tenantId': tenant, 'email': email, 'password': password})['accessToken']
    def gql(query, variables=None):
        result = post('/api/graphql/2026-11-01', {'query': query, 'variables': variables or {}}, token)
        assert not result.get('errors'), result.get('errors')
        return result['data']
    setup = gql('{dispatchResources{members{id name}} regionalSettings{timezone}}')
    member = setup['dispatchResources']['members'][0]
    zone = setup['regionalSettings']['timezone']
    day = datetime.now(ZoneInfo(zone)).date().isoformat()
    work, hidden = ('Inspect basin ' + uuid4().hex[:6], 'Team meeting ' + uuid4().hex[:6])
    for title, kind in [(work, 'task'), (hidden, 'event')]:
        gql('mutation($i:DispatchCreateInput!){createCalendarItem(input:$i){id}}', {
            'i': {'commandId': str(uuid4()), 'kind': kind, 'title': title, 'day': day,
                  'durationMinutes': 30, 'timezone': zone, 'memberIds': [member['id']]}})
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=os.getenv('FSM_CHROMIUM'))
        page = browser.new_page(viewport={'width': 1280, 'height': 900})
        page.goto(web + '/login')
        page.get_by_label('Workspace ID').fill(tenant)
        page.get_by_label('Email', exact=True).fill(email)
        page.get_by_label('Password').fill(password)
        page.get_by_role('button', name='Sign in').click()
        page.wait_for_url('**/clients')
        page.goto(web + '/schedule/preferences')
        expect(page.get_by_role('heading', name='Calendar preferences')).to_be_visible()
        page.get_by_label('Default layout').select_option('day')
        group = page.get_by_role('group', name='Visible work types')
        for item in ['Visit', 'Assessment', 'Event', 'Reminder']:
            group.get_by_label(item, exact=True).uncheck()
        team = page.get_by_role('group', name='Team filter', exact=False)
        team.get_by_label(member['name'], exact=True).check()
        page.get_by_label('Color rule', exact=True).select_option('task')
        page.get_by_label('Calendar color', exact=True).evaluate("""input => {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '#284a8b');
            input.dispatchEvent(new Event('input', {bubbles:true}));input.dispatchEvent(new Event('change', {bubbles:true}));
        }""")
        page.get_by_role('button', name='Save preferences').click()
        expect(page.get_by_text('Calendar preferences saved.')).to_be_visible()
        page.reload()
        expect(page.get_by_label('Default layout')).to_have_value('day')
        expect(page.get_by_role('button', name='Day', exact=True)).to_have_attribute('aria-pressed', 'true')
        expect(page.get_by_text(work, exact=True).first).to_be_visible()
        assert page.get_by_text(hidden, exact=True).count() == 0
        card = page.locator('.dc-item').filter(has_text=work).first
        assert card.evaluate("el => getComputedStyle(el).getPropertyValue('--item-color').trim()").lower() == '#284a8b'
        page.goto(web + '/schedule/calendar-feeds')
        page.get_by_label('Calendar app').select_option('google')
        expect(page.get_by_text('Google typically refreshes', exact=False)).to_be_visible()
        page.get_by_label('Appointments to publish').select_option('permitted')
        published = page.get_by_role('group', name='Published appointment types')
        published.get_by_label('Visit', exact=True).uncheck()
        published.get_by_label('Assessment', exact=True).uncheck()
        published.get_by_label('Task', exact=True).check()
        page.get_by_role('button', name='Create subscription link').click()
        link = page.get_by_label('Subscription URL')
        expect(link).to_be_visible()
        public = browser.new_context()
        url = link.input_value()
        feed = public.request.get(url)
        assert feed.status == 200 and work in feed.text() and hidden not in feed.text()
        page.get_by_role('button', name='Revoke link').first.click()
        expect(page.get_by_text('Subscription revoked.')).to_be_visible()
        assert public.request.get(url).status == 404
        page.set_viewport_size({'width': 390, 'height': 844})
        page.goto(web + '/schedule/day-sheet')
        expect(page.get_by_label('Sheet date')).to_have_value(day)
        page.get_by_label('Sheet team member').select_option(member['id'])
        pdf_url = web + page.get_by_role('link', name='Open day sheet PDF').get_attribute('href')
        with page.context.expect_event('response', predicate=lambda response: response.url == pdf_url) as loaded:
            page.get_by_role('link', name='Open day sheet PDF').click()
        sheet = loaded.value
        assert sheet.status == 200 and sheet.headers['content-type'] == 'application/pdf', (sheet.status, sheet.url)
        magic = page.evaluate('''async url => {
            const response = await fetch(url);const bytes=new Uint8Array(await response.arrayBuffer());
            return [response.status,String.fromCharCode(...bytes.slice(0,4))];
        }''', pdf_url)
        assert magic == [200, '%PDF'], magic
        assert public.request.get(pdf_url).status == 401
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
        browser.close()
    print('Verified persisted calendar preferences, scoped subscription and staff PDF at desktop and mobile widths.')


if __name__ == '__main__':
    run()
