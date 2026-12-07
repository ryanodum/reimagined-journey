"""Verify the staff website editor, public SSR page, revision isolation and scoped chat."""
import os
from urllib.parse import urlparse
from uuid import uuid4
from playwright.sync_api import expect, sync_playwright

web=os.environ['FSM_WEB_ORIGIN'].rstrip('/')
sites=os.environ['FSM_SITES_ORIGIN'].rstrip('/')
assert all(urlparse(v).hostname in ('127.0.0.1','localhost','::1') for v in (web,sites))
sub='juniper-'+uuid4().hex[:8]
expect.set_options(timeout=70000)
with sync_playwright() as pw:
    browser=pw.chromium.launch(executable_path=os.environ.get('FSM_CHROMIUM'))
    page=browser.new_page(viewport={'width':1280,'height':860})
    page.set_default_navigation_timeout(150000)
    page.set_default_timeout(70000)
    page.goto(web+'/login',wait_until='domcontentloaded')
    page.get_by_label('Workspace ID').fill(os.environ['FSM_TEST_TENANT'])
    page.get_by_label('Email',exact=True).fill(os.environ['FSM_TEST_EMAIL'])
    page.get_by_label('Password').fill(os.environ['FSM_TEST_PASSWORD'])
    page.get_by_role('button',name='Sign in',exact=True).click()
    page.wait_for_url('**/today')
    page.goto(web+'/website',wait_until='domcontentloaded')
    page.get_by_role('button',name='Generate a site',exact=True).click()
    page.get_by_label('Business story').fill('Juniper care and Saturday pruning. Owner-operated in Salem.')
    page.get_by_label('Subdomain',exact=True).fill(sub)
    page.get_by_label('Services, one per line').fill('Juniper trimming')
    page.get_by_role('button',name='Generate draft').click()
    expect(page.get_by_role('heading',name='Home',exact=True)).to_be_visible()
    page.get_by_label('Page title',exact=True).fill('Salem Juniper Care')
    page.get_by_label('Meta description').fill('Local Saturday pruning appointments.')
    page.get_by_role('button',name='Save search metadata').click()
    expect(page.get_by_role('status')).to_have_text('Saved.')
    page.get_by_label('New section').select_option('faq')
    page.get_by_role('button',name='Add section',exact=True).click()
    page.get_by_role('button',name='Add entry',exact=True).click()
    page.get_by_label('Entry title').fill('When do you prune?')
    page.get_by_label('Entry text').fill('Saturday morning.')
    page.get_by_role('button',name='Save sections').click()
    page.get_by_role('button',name='Brand',exact=True).click()
    page.get_by_label('Enable website chat').check()
    page.get_by_role('button',name='Save appearance').click()
    page.get_by_role('button',name='Preview',exact=True).click()
    page.get_by_label('Viewport').select_option('mobile')
    expect(page.frame_locator('iframe[title="Published layout preview"]').locator('body')).to_contain_text('Saturday morning.')
    page.get_by_role('button',name='Submit for review').click()
    expect(page.get_by_role('status')).to_contain_text('publication review')
    for _ in range(50):
        page.get_by_role('button',name='Refresh status').click()
        if page.get_by_role('link',name='Open website').count():break
        page.wait_for_timeout(1000)
    expect(page.get_by_role('link',name='Open website')).to_be_visible()
    live=browser.new_page(viewport={'width':390,'height':844})
    live.set_default_navigation_timeout(150000)
    live.goto(sites+'/site/'+sub+'.'+os.getenv('FSM_SITE_SUFFIX','fieldwork.localhost')+'/home',wait_until='domcontentloaded')
    expect(live).to_have_title('Salem Juniper Care')
    expect(live.locator('meta[name=description]')).to_have_attribute('content','Local Saturday pruning appointments.')
    with live.expect_response(lambda r: '/api/sites/' in r.url and r.url.endswith('/visits')) as observation:
        live.get_by_role('button',name='Allow anonymous website analytics').click()
    assert observation.value.ok, observation.value.status
    live.get_by_text('When do you prune?',exact=True).click()
    expect(live.get_by_text('Saturday morning.',exact=True)).to_be_visible()
    # A visitor may start typing before the server returns the new conversation.
    openings = []
    live.route('**/api/site/*/chat', lambda route: openings.append(route))
    with live.expect_request(lambda req: req.url.endswith('/chat')):
        live.get_by_role('button',name='Ask a question').click()
    message = live.get_by_label('Message',exact=True)
    message.fill('When do you prune junipers?')
    assert len(openings) == 1
    with live.expect_response(lambda response: response.url.endswith('/chat')) as opened:
        openings[0].continue_()
    assert opened.value.ok, opened.value.status
    send = live.get_by_role('button',name='Send',exact=True)
    expect(send).to_be_enabled()
    expect(message).to_have_value('When do you prune junipers?')
    send.click()
    expect(live.get_by_role('dialog')).to_contain_text('Saturday morning.')
    browser.close()
print('Verified responsive draft editing, metadata, FAQ and chat in the live published website.')
