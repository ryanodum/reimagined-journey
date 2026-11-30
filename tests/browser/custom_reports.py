"""Exercise prompt, draft revision, publishing and explicit refresh in the signed-in reports workspace."""
import os
from uuid import uuid4
from urllib.parse import urlsplit
from playwright.sync_api import sync_playwright,expect
web=os.environ['FSM_WEB_ORIGIN'].rstrip('/')
assert urlsplit(web).hostname in ('127.0.0.1','localhost','::1')
expect.set_options(timeout=45000)
with sync_playwright() as pw:
    browser=pw.chromium.launch(executable_path=os.environ.get('FSM_CHROMIUM'))
    page=browser.new_page(viewport={'width':1200,'height':820})
    page.goto(web+'/login')
    page.get_by_label('Workspace ID',exact=True).fill(os.environ['FSM_TEST_TENANT'])
    page.get_by_label('Email',exact=True).fill(os.environ['FSM_TEST_EMAIL'])
    page.get_by_label('Password',exact=True).fill(os.environ.get('FSM_TEST_PASSWORD') or os.environ['FSM_DEMO_PASSWORD'])
    page.get_by_role('button',name='Sign in',exact=True).click()
    page.get_by_role('link',name='Reports',exact=True).first.click()
    page.get_by_role('link',name='Custom reports',exact=True).click()
    title='Active client groups '+uuid4().hex[:6]
    page.get_by_label('Report title',exact=True).fill(title)
    page.get_by_label('What should the report show?',exact=True).fill('Count clients by status as a bar chart.')
    page.get_by_role('button',name='Generate preview',exact=True).click()
    expect(page.get_by_role('heading',name='Draft preview',exact=True)).to_be_visible()
    expect(page.get_by_role('img',name='Report values by status')).to_be_visible()
    expect(page.get_by_role('columnheader',name='Clients count id')).to_be_visible()
    page.get_by_label('Who can view this report?').select_option('all_admins')
    page.get_by_role('button',name='Publish report',exact=True).click()
    expect(page.get_by_role('heading',name='Published report',exact=True)).to_be_visible()
    page.get_by_role('button',name='Refresh snapshot',exact=True).click()
    expect(page.get_by_text('Snapshot refreshed.',exact=True)).to_be_visible()
    page.get_by_role('button',name='Edit draft',exact=True).click()
    page.get_by_label('Describe your changes',exact=True).fill('Show the same comparison as a line chart.')
    page.get_by_role('button',name='Generate preview',exact=True).click()
    expect(page.get_by_role('img',name='Report trend by status')).to_be_visible()
    page.get_by_role('link',name='All custom reports',exact=True).click()
    expect(page.get_by_role('link',name=title)).to_be_visible()
    browser.close()
