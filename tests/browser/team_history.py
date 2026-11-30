"""Verify staff account activity, CSV preferences, and a request's own history."""
from staff_transport import staff_graph

import csv
import os
from uuid import uuid4
from urllib.parse import urlparse
from playwright.sync_api import expect,sync_playwright

web=os.environ['FSM_WEB_ORIGIN'].rstrip('/')
assert urlparse(web).hostname in ('localhost','127.0.0.1','::1')
with sync_playwright() as p:
    browser=p.chromium.launch(executable_path=os.getenv('FSM_CHROMIUM'))
    page=browser.new_page(accept_downloads=True)
    page.set_default_timeout(60000)
    expect.set_options(timeout=60000)
    page.goto(web+'/login',wait_until='domcontentloaded')
    page.get_by_label('Workspace ID').fill(os.environ['FSM_TEST_TENANT'])
    page.get_by_label('Email',exact=True).fill(os.environ['FSM_TEST_EMAIL'])
    page.get_by_label('Password').fill(os.environ['FSM_TEST_PASSWORD'])
    page.get_by_role('button',name='Sign in').click()
    page.wait_for_url('**/clients',timeout=120000)
    def graph(query,variables=None):
        return staff_graph(page,query,variables)
    customer=graph('{clientDirectory(search:"Avery Morgan",limit:5){id}}')['clientDirectory'][0]['id']
    label='Revisión Côte-du-Sud '+uuid4().hex[:8]
    record=graph('mutation($i:RecordInquiryInput!){recordInquiry(input:$i){id}}',{'i':{
        'commandId':str(uuid4()),'clientId':customer,'summary':label}})['recordInquiry']['id']
    page.goto(web+'/activity',wait_until='domcontentloaded')
    page.locator('select').select_option('request')
    link=page.get_by_role('link',name=label,exact=True).first
    expect(link).to_be_visible()
    with page.expect_download() as dl:
        page.get_by_role('button',name='Download CSV').click()
    with open(dl.value.path(), encoding='utf-8-sig',newline='') as f:
        assert any(label in row for row in csv.reader(f))
    page.get_by_text('Notification preferences',exact=True).click()
    preference=page.get_by_role('checkbox',name='Show request activity',exact=True)
    preference.click()
    expect(preference).not_to_be_checked()
    expect(link).to_have_count(0)
    preference.click()
    expect(preference).to_be_checked()
    link.click()
    page.wait_for_url('**/history/request/'+record)
    expect(page.get_by_role('heading',name='Record history')).to_be_visible()
    expect(page.get_by_text('request created',exact=True)).to_be_visible()
    expect(page.get_by_text(label,exact=True).first).to_be_visible()
    browser.close()
