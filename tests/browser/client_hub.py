"""Exercise the seeded disposable Client Hub through its Next frontend and private test mailbox."""
import json
import os
import re
import subprocess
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
        page = browser.new_page(viewport={'width': 1340, 'height': 900}, timezone_id='America/New_York')
        page.set_default_timeout(30000)
        errors = []
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.goto(PORTAL + '/?tenant=' + TENANT)
        page.get_by_label('Email address').fill(EMAIL)
        page.get_by_role('button', name='Email my sign-in link').click()
        expect(page.get_by_text('If your email is on file, your sign-in link is on its way.')).to_be_visible()
        mail = subprocess.check_output(['bash', str(ROOT / 'tools/local-hub-mail.sh'),
                                        os.environ['FSM_TEST_MAIL_CONTAINER'], EMAIL], text=True)
        fragment = re.search(r'#verify=([^\s]+)', mail).group(1)
        page.goto(PORTAL + '/#verify=' + fragment)
        expect(page.get_by_role('heading', name='Hi Avery')).to_be_visible()
        assert '#verify' not in page.url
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
            page.get_by_role('button', name='Complete simulation').click()
            expect(page.get_by_text(message)).to_be_visible()
        expect(page.get_by_text('VISA ending in 4242').first).to_be_visible()
        page.get_by_role('button', name='Remove', exact=True).first.click()
        page.get_by_role('button', name='Confirm removal').click()
        expect(page.get_by_text('Your card was removed.')).to_be_visible()
        owner, preview, form_name = staff_preview()
        page.reload()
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
        page.get_by_role('button', name='Sign out', exact=True).click()
        expect(page.get_by_text('You are signed out.')).to_be_visible()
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
