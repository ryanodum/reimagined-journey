"""Exercise the seeded disposable Client Hub through its Next frontend and private test mailbox."""
import json
import os
import re
import subprocess
from contextlib import ExitStack
from time import monotonic
from datetime import date, timedelta
from pathlib import Path
from urllib.request import Request, urlopen
from uuid import uuid4

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[2]
PORTAL = os.environ['FSM_PORTAL_ORIGIN'].rstrip('/')
API = os.environ['FSM_API_ORIGIN'].rstrip('/')
TENANT = os.environ['FSM_TEST_TENANT']
EMAIL = 'avery@example.test'
SUMMARY = 'Garden visit ' + uuid4().hex[:8]


def post(path, payload, token=None):
    headers = {'Content-Type': 'application/json'}
    if token:
        headers['Authorization'] = 'Bearer ' + token
    request = Request(API + path, json.dumps(payload).encode(), headers=headers, method='POST')
    with urlopen(request, timeout=15) as response:
        return json.loads(response.read() or 'null')


def staff_preview():
    owner = post('/v1/session/login', {'email': os.environ['FSM_TEST_EMAIL'], 'password': os.environ['FSM_TEST_PASSWORD'],
                                       'tenantId': TENANT})['accessToken']
    def gql(query, variables):
        result = post('/api/graphql/2026-11-01', {'query': query, 'variables': variables}, owner)
        assert not result.get('errors'), result.get('errors')
        return result['data']
    try:
        clients = gql('{clientDirectory(search:"Avery Morgan",limit:1){id displayName}}', {})['clientDirectory']
        client_id = next(client['id'] for client in clients if client['displayName'] == 'Avery Morgan')
        contact = gql('query($id:ID!){clientDetail(clientId:$id){contacts{id methods{value}}}}',
                      {'id': client_id})['clientDetail']['contacts']
        contact_id = next(c['id'] for c in contact if any(m['value'] == EMAIL for m in c['methods']))
        result = gql('mutation($input:HubContactInput!){startHubPreview(input:$input){sessionToken}}',
                     {'input': {'clientId': client_id, 'contactId': contact_id}})
        name = 'Property access ' + uuid4().hex[:8]
        gql('mutation($input:PublishBookingFormInput!){publishBookingForm(input:$input){formId}}', {
            'input': {'name': name, 'slug': name.lower().replace(' ', '-'), 'commandId': str(uuid4()),
                      'bookingType': 'request', 'visibleInHub': True, 'timezone': 'America/New_York',
                      'pages': [
                          {'heading': 'Access', 'questions': [
                              {'id': str(uuid4()), 'kind': 'text', 'label': 'Gate location', 'required': True}]},
                          {'heading': 'Arrival', 'questions': [
                              {'id': str(uuid4()), 'kind': 'single', 'label': 'Parking', 'required': True,
                               'choices': ['Driveway', 'Street']}]}
                      ]}})
        return owner, result['startHubPreview']['sessionToken'], name
    except Exception:
        post('/v1/session/logout', {}, owner)
        raise


def browser_flow():
    with sync_playwright() as runner:
        browser = runner.chromium.launch(executable_path=os.environ.get('FSM_CHROMIUM'))
        account_context = browser.new_context(viewport={'width': 1340, 'height': 900}, timezone_id='America/New_York')
        page = account_context.new_page()
        page.set_default_timeout(30000)
        errors = []
        page.on('pageerror', lambda error: errors.append(str(error)))
        # Visitors can see the signed-out page and type before the application downloads.
        without_js = browser.new_page(java_script_enabled=False)
        without_js.goto(PORTAL + '/?tenant=' + TENANT)
        expect(without_js.get_by_label('Email address')).to_be_visible()
        assert 'Enable JavaScript to request a sign-in link and open your Client Hub.' in without_js.locator('body').inner_text()
        without_js.close()
        no_session = page.request.get(PORTAL + '/api/hub/overview')
        assert no_session.status == 401 and no_session.json()['error']['code'] == 'UNAUTHORIZED'
        # Independently delay hydration and the initial real anonymous overview.
        chunks,overview,invitations=[],[],[]
        pause_chunks=True
        def intercept_script(route):
            if pause_chunks: chunks.append(route)
            else: route.continue_()
        page.route('**/_next/static/**/*.js',intercept_script)
        page.route('**/api/hub/overview?*',lambda route:overview.append(route),times=1)
        page.on('request',lambda r:invitations.append(r.post_data_json) if r.url.endswith('/api/hub/invite') else None)
        page.goto(PORTAL + '/?tenant=' + TENANT,wait_until='commit')
        address=page.get_by_label('Email address')
        send=page.get_by_role('button',name='Email my sign-in link')
        expect(address).to_be_visible()
        expect(send).to_be_disabled()
        address.fill(EMAIL)
        address.press('Enter')
        assert len(invitations)==0 and '?tenant='+TENANT in page.url
        pause_chunks=False
        for chunk in chunks: chunk.continue_()
        expect(send).to_be_enabled()
        expect(address).to_have_value(EMAIL)
        assert overview, 'The initial session check should be waiting on its actual response'
        anonymous=overview[0].fetch()
        assert anonymous.status==401
        with page.expect_response(lambda r:'/api/hub/overview?' in r.url) as initial:
            overview[0].fulfill(response=anonymous)
        assert initial.value.json()['error']['code']=='UNAUTHORIZED'
        page.evaluate('new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)))')
        expect(address).to_have_value(EMAIL)
        send.click()
        expect(page.get_by_text('If your email is on file, your sign-in link is on its way.')).to_be_visible()
        assert invitations==[{'tenantId':TENANT,'email':EMAIL}]
        mail = subprocess.check_output(['bash', str(ROOT / 'tools/local-hub-mail.sh'),
                                        os.environ['FSM_TEST_MAIL_CONTAINER'], EMAIL], text=True)
        assert '?tenant='+TENANT in mail
        fragment = re.search(r'#verify=([^\s]+)', mail).group(1)
        page.goto(PORTAL + '/#verify=' + fragment)
        expect(page.get_by_role('heading', name='Hi Avery')).to_be_visible()
        assert '#verify' not in page.url
        other=browser.new_context()
        legacy=other.new_page();legacy.goto(PORTAL+'/#verify='+fragment)
        expect(legacy.get_by_text('This sign-in link or session is unavailable')).to_be_visible()
        expect(legacy.get_by_label('Email address')).to_be_visible()
        assert 'tenant='+TENANT in legacy.url and '#verify' not in legacy.url
        legacy.get_by_label('Email address').fill(EMAIL)
        legacy.get_by_role('button',name='Email my sign-in link').click()
        expect(legacy.get_by_text('If your email is on file, your sign-in link is on its way.')).to_be_visible()
        other.close()
        # Existing signed-in browsers may have only the original path-scoped session.
        cookies = page.context.cookies()
        assert any(c['name'] == 'fsm_client_hub' and c['path'] == '/api/hub' and c['httpOnly'] for c in cookies)
        assert any(c['name'] == 'fsm_hub_present' and c['value'] == '1' for c in cookies)
        page.context.clear_cookies(name='fsm_hub_present')
        page.reload()
        expect(page.get_by_role('heading', name='Hi Avery')).to_be_visible()
        assert any(c['name'] == 'fsm_hub_present' for c in page.context.cookies())
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
        if page.get_by_label('Referral link').count():
            assert '/refer/' in page.get_by_label('Referral link').input_value()
        page.get_by_role('button', name='Request service', exact=True).click()
        if page.get_by_label('Request type').count():
            page.get_by_label('Request type').select_option(label='Book a service')
        page.get_by_label(re.compile('Lawn care')).check()
        page.get_by_label('What work do you need?').fill(SUMMARY)
        page.get_by_label('Week starting').fill((date.today() + timedelta(days=2)).isoformat())
        page.get_by_role('button', name='Find times').click()
        times = page.get_by_label('Available times')
        expect(times).to_be_visible()
        times.select_option(index=1)
        page.get_by_role('button', name='Send request').click()
        expect(page.get_by_text('Your request was sent.')).to_be_visible()
        expect(page.get_by_text(SUMMARY, exact=True)).to_be_visible()
        page.get_by_role('button', name='Appointments', exact=True).click()
        page.reload()
        expect(page.get_by_role('heading',name='Appointments',exact=True)).to_be_visible()
        page.get_by_role('button',name='Requests',exact=True).click()
        expect(page.get_by_role('heading',name='Requests',exact=True)).to_be_visible()
        page.go_back()
        expect(page.get_by_role('heading',name='Appointments',exact=True)).to_be_visible()
        page.go_forward()
        expect(page.get_by_role('heading',name='Requests',exact=True)).to_be_visible()
        page.go_back()
        confirm = page.get_by_role('button', name='Confirm appointment', exact=True).first
        expect(confirm).to_be_enabled()
        confirm.click()
        expect(page.get_by_text('Your appointment is confirmed.')).to_be_visible()
        expect(page.get_by_role('heading', name='Past appointments')).to_be_visible()
        page.get_by_role('button', name='Wallet', exact=True).click()
        for outcome, message in [('decline', 'The simulated card was declined.'), ('visa', 'Your card was saved.')]:
            page.get_by_role('button', name='Add a card', exact=True).click()
            page.get_by_label('I agree to save a card for future payments.').check()
            page.get_by_role('button', name='Continue to card setup').click()
            page.get_by_label('Simulation result').select_option(outcome)
            # The success message follows provider authorization, tokenized card persistence,
            # and a fresh wallet read. Check each real response before inspecting rendered state.
            endpoints = ['walletSimulate'] if outcome == 'decline' else ['walletSimulate', 'walletComplete', 'wallet']
            responses = {}
            started = monotonic()
            with ExitStack() as waiters:
                for endpoint in endpoints:
                    responses[endpoint] = waiters.enter_context(
                        page.expect_response(PORTAL + '/api/hub/' + endpoint, timeout=30000)
                    )
                page.get_by_role('button', name='Complete simulation').click()
            for endpoint, observed in responses.items():
                assert observed.value.ok, f'{endpoint} returned HTTP {observed.value.status}'
            if outcome == 'visa':
                saved_id = responses['walletComplete'].value.json()['methodId']
                methods = responses['wallet'].value.json()['methods']
                assert any(card['id'] == saved_id and card['lastFour'] == '4242' for card in methods)
            expect(page.get_by_text(message)).to_be_visible()
            elapsed = monotonic() - started
            print(f'Wallet {outcome} verified HTTP success and the visible result in {elapsed:.2f}s.')
        expect(page.get_by_text('VISA ending in 4242').first).to_be_visible()
        page.get_by_role('button', name='Remove', exact=True).first.click()
        page.get_by_role('button', name='Confirm removal').click()
        expect(page.get_by_text('Your card was removed.')).to_be_visible()
        owner, preview, form_name = staff_preview()
        page.reload()
        expect(page.get_by_role('heading',name='Wallet',exact=True)).to_be_visible()
        page.get_by_role('button',name='Overview',exact=True).click()
        page.get_by_role('button', name='Request service', exact=True).click()
        page.get_by_label('Request type').select_option(label=form_name)
        page.get_by_role('button', name='Next page').click()
        expect(page.get_by_label('Gate location')).to_be_visible()
        page.get_by_label('Gate location').fill('Side entrance')
        page.get_by_role('button', name='Next page').click()
        expect(page.get_by_label('Parking')).to_be_visible()
        page.get_by_role('button', name='Previous page').click()
        expect(page.get_by_label('Gate location')).to_have_value('Side entrance')
        page.get_by_role('button', name='Next page').click()
        page.get_by_label('Parking').select_option('Driveway')
        page.get_by_label('What work do you need?').fill('Include access details in appointment')
        page.get_by_role('button', name='Send request').click()
        expect(page.get_by_text('Your request was sent.')).to_be_visible()
        stale=account_context.new_page()
        stale.goto(PORTAL+'/?tenant='+TENANT)
        expect(stale.get_by_role('heading',name='Hi Avery')).to_be_visible()
        stale.get_by_role('button',name='Appointments',exact=True).click()
        stale.get_by_role('button',name='Requests',exact=True).click()
        page.get_by_role('button', name='Sign out', exact=True).click()
        expect(page.get_by_text('You are signed out.')).to_be_visible()
        with stale.expect_response(lambda r:'/api/hub/overview' in r.url) as after_logout:
            stale.go_back()
        assert after_logout.value.status==401
        expect(stale.get_by_role('heading',name='Welcome to your client hub.')).to_be_visible()
        expect(stale.get_by_role('heading',name='Past appointments')).to_have_count(0)
        expect(stale.get_by_text(SUMMARY,exact=True)).to_have_count(0)
        stale.close()
        assert not any(c['name'] in ('fsm_client_hub', 'fsm_hub_present') for c in page.context.cookies())
        page.context.add_cookies([{'name':'fsm_hub_present','value':'1','url':PORTAL}])
        response = page.request.get(PORTAL + '/api/hub/overview')
        assert response.status == 401 and response.json()['error']['code'] == 'UNAUTHORIZED'
        assert not any(c['name'] == 'fsm_hub_present' for c in page.context.cookies())
        try:
            mobile = browser.new_page(viewport={'width': 390, 'height': 844}, is_mobile=True)
            mobile.on('pageerror', lambda error: errors.append(str(error)))
            mobile.goto(PORTAL + '/#preview=' + preview)
            expect(mobile.get_by_text('Read-only preview')).to_be_visible()
            expect(mobile.get_by_role('button', name='Request service', exact=True)).to_be_disabled()
            menu=mobile.get_by_role('button',name='Account menu')
            expect(menu).to_have_attribute('aria-expanded','false')
            menu.click()
            expect(menu).to_have_attribute('aria-expanded','true')
            expect(mobile.get_by_role('button', name='Wallet', exact=True)).to_have_count(0)
            mobile.get_by_role('button',name='Appointments',exact=True).click()
            expect(mobile.get_by_role('heading',name='Past appointments')).to_be_visible()
            expect(menu).to_have_attribute('aria-expanded','false')
            assert mobile.evaluate('document.documentElement.scrollWidth <= innerWidth')
            assert '#preview' not in mobile.url
        finally:
            post('/v1/session/logout', {}, owner)
        assert not errors, errors
        browser.close()


if __name__ == '__main__':
    browser_flow()
