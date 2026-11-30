"""Install an integration, deliver a partner callback and open the resulting service request."""
import os
from uuid import uuid4
from urllib.parse import urlsplit
from playwright.sync_api import sync_playwright,expect

origin=os.environ['FSM_WEB_ORIGIN'].rstrip('/')
assert urlsplit(origin).hostname in ('127.0.0.1','localhost','::1')
expect.set_options(timeout=60000)
with sync_playwright() as pw:
    browser=pw.chromium.launch(executable_path=os.environ.get('FSM_CHROMIUM'))
    page=browser.new_page(viewport={'width':1180,'height':830})
    page.goto(origin+'/login')
    page.get_by_label('Workspace ID').fill(os.environ['FSM_TEST_TENANT'])
    page.get_by_label('Email').fill(os.environ['FSM_TEST_EMAIL'])
    page.get_by_label('Password').fill(os.environ['FSM_TEST_PASSWORD'])
    page.get_by_role('button',name='Sign in',exact=True).click()
    page.wait_for_url('**/clients')
    page.goto(origin+'/marketplace')
    page.get_by_label('Find an integration').fill('Angi')
    card=page.locator('a[href="/integrations/angi"]')
    expect(card).to_be_visible()
    card.click()
    page.get_by_role('button',name='Review connection').click()
    page.get_by_role('button',name='Authorize connection').click()
    expect(page.get_by_text('Provider connected.',exact=True)).to_be_visible()
    name='Field request '+str(uuid4())[:8]
    page.get_by_label('Customer name',exact=True).fill(name)
    page.get_by_label('Phone number',exact=True).fill('+12065550148')
    page.get_by_label('Project description',exact=True).fill('Inspect two service entries')
    page.get_by_role('button',name='Deliver lead').click()
    expect(page.get_by_text('Simulator event recorded.',exact=True)).to_be_visible()
    expect(page.get_by_text(name,exact=True)).to_be_visible()
    page.get_by_role('link',name='Open request',exact=True).first.click()
    expect(page.get_by_text('Inspect two service entries',exact=True).first).to_be_visible()
    page.goto(origin+'/integrations/angi')
    page.get_by_role('button',name='Disconnect',exact=True).click()
    expect(page.get_by_role('button',name='Review connection')).to_be_visible()
    browser.close()

