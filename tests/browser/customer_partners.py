"""Verify the customer marketing pages and a real simulator callback in the staff workspace."""
import os
from uuid import uuid4
from urllib.parse import urlparse
from playwright.sync_api import sync_playwright,expect

base=os.environ['FSM_WEB_ORIGIN']
assert urlparse(base).hostname in ('127.0.0.1','localhost')
with sync_playwright() as pw:
    browser=pw.chromium.launch(executable_path=os.getenv('FSM_CHROMIUM'))
    page=browser.new_page(viewport={'width':1260,'height':900});page.set_default_timeout(60000)
    page.goto(base+'/login');page.get_by_label('Workspace ID').fill(os.environ['FSM_TEST_TENANT']);page.get_by_label('Email',exact=True).fill(os.environ['FSM_TEST_EMAIL']);page.get_by_label('Password',exact=True).fill(os.environ['FSM_TEST_PASSWORD']);page.get_by_role('button',name='Sign in',exact=True).click();page.wait_for_url('**/clients')
    def open_partner(name):
        page.goto(base+'/marketplace');page.get_by_role('link',name='Configure '+name,exact=True).click();page.wait_for_url('**/integrations/**')
        page.get_by_role('heading',name=name,level=1,exact=True).wait_for()
        if page.get_by_role('button',name='Disconnect',exact=True).count():page.get_by_role('button',name='Disconnect',exact=True).click()
        page.get_by_label('Connection service').select_option('simulator');page.get_by_role('button',name='Review connection').click();page.get_by_role('button',name='Authorize connection').click()
        page.get_by_role('button',name='Enable integration').click();expect(page.get_by_role('button',name='Pause integration')).to_be_visible()
    open_partner('Hatch');page.get_by_role('button',name='Sync current contacts').click()
    ref=uuid4().hex;page.get_by_label('Partner message ID').fill(ref);page.get_by_label('Contact email',exact=True).fill('avery@example.test');page.get_by_label('Message time').fill('2026-11-30T14:30');page.get_by_label('Message text',exact=True).fill('Please bring the long ladder.');page.get_by_role('button',name='Deliver simulated message').click();expect(page.get_by_text(ref+' · applied',exact=False)).to_be_visible(timeout=45000)
    open_partner('LoyalAs');reference=uuid4().hex;summary='Side gate repair '+reference[-6:]
    for label,val in [('LoyalAs referral ID',reference),('Referring customer email','avery@example.test'),('Referred customer name','River Chen'),('Referred customer email',reference+'@example.test'),('Requested work',summary),('Partner-reported credit','$30 after first payment')]:
        page.get_by_label(label,exact=True).fill(val)
    page.get_by_role('button',name='Record referral').click();expect(page.get_by_role('link',name='Referring client')).to_be_visible(timeout=45000)
    page.get_by_role('link',name='Service request',exact=True).click();page.wait_for_url('**/requests/**');expect(page.get_by_text(summary,exact=False).first).to_be_visible()
    open_partner('Broadly');expect(page.get_by_text('Completed visits qualify',exact=False)).to_be_visible();page.get_by_role('button',name='Pause integration').click();expect(page.get_by_role('button',name='Enable integration')).to_be_visible()
    browser.close()
print('Hatch sync, authenticated SMS callback, linked LoyalAs referral and Broadly scheduling settings passed.')
