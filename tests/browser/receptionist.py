"""Set up and test the local voice line through the authenticated staff UI."""
import os
from urllib.parse import urlparse
from uuid import uuid4
from playwright.sync_api import expect, sync_playwright

web = os.environ['FSM_WEB_ORIGIN'].rstrip('/')
assert urlparse(web).hostname in ('localhost', '127.0.0.1', '::1')
number = '+1' + str(201 + int(uuid4().hex[:4], 16) % 760) + '5550118'
expect.set_options(timeout=60000)
with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=os.environ.get('FSM_CHROMIUM'))
    page = browser.new_page(viewport={'width': 1440, 'height': 960})
    errors = []
    page.on('pageerror', lambda err: errors.append(str(err)))
    page.set_default_timeout(60000)
    page.set_default_navigation_timeout(150000)
    page.goto(web + '/login', wait_until='domcontentloaded')
    page.get_by_label('Workspace ID').fill(os.environ['FSM_TEST_TENANT'])
    page.get_by_label('Email', exact=True).fill(os.environ['FSM_TEST_EMAIL'])
    page.get_by_label('Password').fill(os.environ['FSM_TEST_PASSWORD'])
    page.get_by_role('button', name='Sign in', exact=True).click()
    page.wait_for_url('**/today')
    page.goto(web + '/receptionist')
    expect(page.get_by_role('button',name='Test local call')).to_be_disabled()
    page.get_by_role('link',name='Add a dedicated number in Settings').click()
    page.get_by_label('Dedicated number').fill(number)
    page.get_by_label('Answer calls').check()
    page.get_by_label('Answer text messages').check()
    page.get_by_role('button', name='Save settings').click()
    expect(page.get_by_role('status')).to_contain_text('settings saved')
    page.get_by_role('link', name='Back to activity').click()
    page.get_by_role('button', name='Test local call').click()
    expect(page.get_by_role('status')).to_contain_text('Test call completed', timeout=60000)
    page.get_by_role('link', name='+12025550119', exact=False).first.click()
    expect(page.get_by_role('heading', name='Transcript')).to_be_visible()
    expect(page.locator('.voice-turns')).to_contain_text('Hello, how can you help me?')
    expect(page.locator('.voice-turns')).to_contain_text('Conversation completed.')
    page.goto(web + '/communications')
    expect(page.get_by_role('heading', name='Communication history')).to_be_visible()
    expect(page.get_by_label('Search conversations')).to_be_visible()
    assert not errors, errors
    browser.close()
print('Verified staff line setup, local audio call, transcript and communication history.')
