"""Run the Sales Pipeline staff UI against the disposable workspace fixture."""
import json
import os
from urllib.parse import urlparse
from urllib.request import Request, urlopen
from uuid import uuid4
from playwright.sync_api import sync_playwright, expect

api = os.environ['FSM_API_ORIGIN'].rstrip('/')
web = os.environ['FSM_WEB_ORIGIN'].rstrip('/')
tenant = os.environ['FSM_TEST_TENANT']
email, password = os.environ['FSM_TEST_EMAIL'], os.environ['FSM_TEST_PASSWORD']
if any(urlparse(url).hostname not in ('127.0.0.1', 'localhost', '::1') for url in [api, web]):
    raise ValueError('These fixture operations require a loopback workspace.')
marker = uuid4().hex[:8]
title = 'Roof inspection ' + marker
stage = 'Call back ' + marker


def post(path, payload, token=None):
    headers = {'Content-Type': 'application/json'}
    if token:
        headers['Authorization'] = 'Bearer ' + token
    req = Request(api + path, json.dumps(payload).encode(), headers, method='POST')
    with urlopen(req, timeout=20) as response:
        return json.loads(response.read() or b'null')


def fixture():
    token = post('/v1/session/login', {'tenantId': tenant, 'email': email, 'password': password})['accessToken']
    def gql(doc, variables):
        result = post('/api/graphql/2026-11-01', {'query': doc, 'variables': variables}, token)
        assert not result.get('errors'), result.get('errors')
        return result['data']
    try:
        clients = gql('{clientDirectory(search:"Avery Morgan",limit:1){id displayName}}', {})['clientDirectory']
        customer = next(r for r in clients if r['displayName'] == 'Avery Morgan')
        gql('mutation($i:RecordInquiryInput!){recordInquiry(input:$i){id}}',
            {'i': {'commandId': str(uuid4()), 'clientId': customer['id'], 'summary': title}})
    finally:
        post('/v1/session/logout', {}, token)


def run():
    fixture()
    with sync_playwright() as runner:
        browser = runner.chromium.launch(executable_path=os.environ.get('FSM_CHROMIUM'))
        page = browser.new_page(viewport={'width': 2120, 'height': 1000})
        page.set_default_timeout(30000)
        errors = []
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.goto(web + '/login')
        page.get_by_label('Workspace ID').fill(tenant)
        page.get_by_label('Email', exact=True).fill(email)
        page.get_by_label('Password').fill(password)
        page.get_by_role('button', name='Sign in').click()
        page.locator('[data-office-tools]:visible').click();page.get_by_role('link', name='Sales pipeline', exact=True).first.click()
        page.get_by_role('link', name='Stages', exact=True).click()
        page.get_by_role('button', name='Add stage', exact=True).click()
        page.locator('.stage-edit input').last.fill(stage)
        page.get_by_role('button', name='Save stage order').click()
        expect(page.get_by_text('Changes saved.', exact=True)).to_be_visible()
        page.get_by_role('link', name='Board', exact=True).click()
        page.get_by_role('searchbox', name='Search').fill(title)
        page.get_by_role('button', name='Apply filters').click()
        card = page.get_by_role('button', name=title, exact=False)
        expect(card).to_be_visible()
        dest = page.locator('.stage-column').filter(has=page.get_by_role('heading', name=stage, exact=False))
        card.drag_to(dest.get_by_role('heading'))
        brief = page.get_by_role('region', name='Opportunity brief')
        expect(brief).to_be_visible()
        expect(brief.get_by_label('Move to stage').locator('option:checked')).to_have_text(stage)
        brief.get_by_role('button', name='Move opportunity').click()
        expect(dest.get_by_role('button', name=title, exact=False)).to_be_visible()
        brief.get_by_label('Opportunity owner').select_option(label='Local owner')
        brief.get_by_role('button', name='Assign owner').click()
        expect(dest.get_by_role('button', name=title, exact=False)).to_contain_text('Local owner')
        brief.get_by_label('Task title').fill('Confirm site inspection')
        brief.get_by_label('Due date').fill('2027-12-15')
        brief.get_by_role('button', name='Add task', exact=True).click()
        expect(brief.get_by_text('Confirm site inspection', exact=True)).to_be_visible()
        brief.get_by_role('button', name='Edit task', exact=True).click()
        brief.get_by_label('Completed', exact=True).check()
        brief.get_by_role('button', name='Save task', exact=True).click()
        expect(brief.locator('li').filter(has_text='Confirm site inspection')).to_contain_text('Completed')
        brief.get_by_label('Move to stage').select_option(label='Lost')
        brief.get_by_label('Loss reason').select_option('price')
        brief.get_by_role('button', name='Move opportunity').click()
        expect(page.locator('.stage-column').filter(has=page.get_by_role('heading', name='Lost')).get_by_role('button', name=title,exact=False)).to_be_visible()
        page.get_by_role('link', name='Outcomes', exact=True).click()
        page.get_by_role('searchbox', name='Search').fill(title)
        page.get_by_role('button', name='Apply filters').click()
        expect(page.get_by_text('price · 1')).to_be_visible()
        expect(page.locator('.outcome-counts p').filter(has_text='Lost')).to_have_text('1 Lost')
        page.set_viewport_size({'width': 390, 'height': 844})
        page.get_by_role('link', name='Board', exact=True).click()
        expect(page.get_by_role('heading',name='Sales pipeline',exact=True)).to_be_visible()
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
        assert not errors, errors
        browser.close()


if __name__ == '__main__':
    run()
