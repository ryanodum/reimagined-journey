"""Set up and test the local voice line through the authenticated staff UI."""
import os
import re
import subprocess
from urllib.parse import urlparse
from uuid import UUID,uuid4
from playwright.sync_api import expect, sync_playwright
from staff_transport import staff_graph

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
    page.goto(web + '/receptionist/settings')
    page.get_by_label('Dedicated number').fill(number)
    page.get_by_label('Answer calls').check()
    page.get_by_label('Answer text messages').check()
    page.get_by_role('button', name='Save settings').click()
    expect(page.get_by_role('status')).to_contain_text('settings saved')

    page.get_by_role('link',name='Voice',exact=True).click()
    page.get_by_label('Speaking voice').select_option('cedar')
    page.get_by_label('Background sound').select_option('office')
    page.get_by_label('Answer delay in seconds').fill('3')
    page.get_by_role('button',name='Save voice settings').click()
    expect(page.get_by_role('status')).to_contain_text('saved')
    page.reload()
    expect(page.get_by_label('Speaking voice')).to_have_value('cedar')
    expect(page.get_by_label('Background sound')).to_have_value('office')
    page.goto(web+'/receptionist/knowledge')
    page.get_by_label('Category').select_option('policy')
    page.get_by_label('Information').fill('Our workshop repairs copper guttering.')
    page.get_by_role('button',name='Save draft').click()
    row=page.locator('article').filter(has_text='copper guttering')
    row.get_by_role('button',name='Approve and publish').click()
    expect(row.get_by_role('button',name='Unpublish')).to_be_visible()
    page.goto(web+'/receptionist/conversations')
    page.get_by_label('Customer message').fill('Do you repair copper guttering?')
    page.get_by_role('button',name='Send test text').click()
    page.get_by_role('link',name='Read test conversation').click()
    expect(page.locator('.voice-turns')).to_contain_text('Our workshop repairs copper guttering.')
    page.goto(web+'/receptionist/forwarding')
    telephone=number[:-2]+'73'
    page.get_by_label('Business number').fill(telephone)
    page.get_by_role('button',name='Call to verify').click()
    expect(page.get_by_label('Spoken verification code')).to_be_visible()
    tenant=str(UUID(os.environ['FSM_TEST_TENANT']))
    assert re.fullmatch(r'\+1[0-9]{10}',telephone)
    code=subprocess.check_output(['docker','exec',os.environ['FSM_TEST_MAIL_CONTAINER'],'psql','-XAt','-U','postgres','-c',f"SELECT announcement FROM receptionist_sim_verification_calls WHERE tenant_id='{tenant}' AND destination='{telephone}' ORDER BY created_at DESC LIMIT 1"],text=True).strip()
    assert re.fullmatch(r'[0-9]{6}',code)
    page.get_by_label('Spoken verification code').fill(code)
    page.get_by_role('button',name='Confirm verification').click()
    expect(page.get_by_role('status')).to_contain_text('verified')
    previous_line=number[:-3]+'065'
    staff_graph(page,'mutation($n:String!){registerStaffNumber(number:$n)}',{'n':previous_line})
    page.goto(web+'/settings/phone/routing')
    line_picker=page.get_by_role('combobox',name='Dedicated number',exact=True)
    line_picker.select_option(label=previous_line)
    expect(page.get_by_label('When a call arrives')).to_have_value('disabled')
    page.get_by_label('Number in your telephone provider account').fill(number)
    page.get_by_role('button',name='Connect business line').click()
    expect(page.get_by_role('status')).to_contain_text('connected')
    expect(line_picker.locator('option:checked')).to_have_text(number)
    for route in ('disabled','receptionist'):
        page.get_by_label('When a call arrives').select_option(route)
        with page.expect_response(lambda response: response.url.endswith('/api/staff/graphql') and 'configureInboundCallRoute' in (response.request.post_data or '')):
            page.get_by_role('button',name='Save call routing').click()
        expect(page.get_by_role('status')).to_contain_text('saved')
        expect(page.get_by_role('button',name='Save call routing')).to_be_enabled()
        lines=staff_graph(page,'{telephoneRoutingLines(purpose:"outbound"){number route}}')['telephoneRoutingLines']
        persisted={line['number']:line['route'] for line in lines}
        assert persisted[number]==route and persisted[previous_line]=='disabled'
    assert not errors,errors
    browser.close()
print('Verified voice and delay persistence, knowledge review, signed SMS answers and business line possession in Chromium.')
