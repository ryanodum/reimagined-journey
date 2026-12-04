"""Exercise staff workflows against a disposable Fieldwork workspace.

Set FSM_WEB_ORIGIN, FSM_TEST_TENANT, FSM_TEST_EMAIL and FSM_TEST_PASSWORD.
Set FSM_CHROMIUM to select a system Chromium binary. Screenshots are optional
and are written only when FSM_BROWSER_ARTIFACTS names a directory.
"""
import os
from pathlib import Path
from uuid import uuid4
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

expect.set_options(timeout=20000)


def run():
    origin = os.environ['FSM_WEB_ORIGIN'].rstrip('/')
    artifact_dir = os.environ.get('FSM_BROWSER_ARTIFACTS')
    marker = uuid4().hex[:8]
    client_name = 'Aster Orchard ' + marker
    request_title = 'Review irrigation lines ' + marker
    errors = []
    with sync_playwright() as runtime:
        browser = runtime.chromium.launch(executable_path=os.environ.get('FSM_CHROMIUM'))
        page = browser.new_page(viewport={'width': 1440, 'height': 920}, reduced_motion='reduce')
        page.set_default_timeout(30000)
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.goto(origin + '/clients')
        expect(page.get_by_role('heading', name='Sign in')).to_be_visible()
        page.get_by_label('Workspace ID').fill(os.environ['FSM_TEST_TENANT'])
        page.get_by_label('Email', exact=True).fill(os.environ['FSM_TEST_EMAIL'])
        page.get_by_label('Password', exact=True).fill(os.environ['FSM_TEST_PASSWORD'])
        page.get_by_role('button', name='Sign in', exact=True).click()
        page.wait_for_url('**/today',timeout=60000)
        page.get_by_role("link", name="Clients", exact=True).click()
        expect(page.get_by_role('heading', name='Client directory')).to_be_visible()
        assert any(c['httpOnly'] for c in page.context.cookies() if c['name'] == 'fieldwork_staff')
        assert 'fieldwork_staff' not in page.evaluate('document.cookie')
        expect(page.get_by_role('status')).to_have_count(0)
        if artifact_dir:
            Path(artifact_dir).mkdir(parents=True, exist_ok=True)
            page.screenshot(path=str(Path(artifact_dir) / 'staff-directory.png'))

        field_name = 'Gate instructions ' + marker
        page.get_by_role('link',name='Settings',exact=True).click()
        page.get_by_role('main').get_by_role('link',name='Custom fields').click()
        page.get_by_role('button',name='Add field').click()
        page.get_by_label('Field name').fill(field_name)
        page.get_by_role('button',name='Save field',exact=True).click()
        expect(page.get_by_text('Field saved.',exact=True)).to_be_visible()
        page.get_by_role('link',name='Clients',exact=True).click()
        page.get_by_role('link', name='Add client', exact=True).click()
        page.get_by_label('Name', exact=True).fill(client_name)
        page.get_by_label('Kind').select_option('company')
        page.get_by_label('Contact name').fill('Aster Office')
        page.get_by_label('Email', exact=True).fill('office-' + marker + '@example.test')
        page.get_by_label('Use a separate mailing address').check()
        page.get_by_label('Street address',exact=True).fill('PO Box 224')
        page.get_by_label('City',exact=True).fill('Salem')
        page.get_by_label('Country code',exact=True).fill('US')
        page.get_by_role('button', name='Create client').click()
        expect(page.get_by_role('heading', name=client_name)).to_be_visible()
        page.get_by_role('button', name='Edit client', exact=True).click()
        expect(page.get_by_label('Street address',exact=True)).to_have_value('PO Box 224')
        page.get_by_label('Street address',exact=True).fill('PO Box 225')
        page.get_by_label('Name', exact=True).fill(client_name + ' Services')
        page.get_by_role('button', name='Save client', exact=True).click()
        expect(page.get_by_role('heading', name=client_name + ' Services')).to_be_visible()

        expect(page.locator('address')).to_contain_text('PO Box 225')
        client_fields = page.locator('section.record-section').filter(has=page.get_by_role('heading',name='Custom fields',exact=True)).last
        client_fields.get_by_role('button',name='Show fields').click()
        client_fields.get_by_label(field_name).fill('Call the office upon arrival')
        client_fields.get_by_role('button',name='Save '+field_name).click()
        expect(client_fields.get_by_text('Field value saved.',exact=True)).to_be_visible()
        client_fields.get_by_role('button',name='Hide fields').click()
        client_fields.get_by_role('button',name='Show fields').click()
        expect(client_fields.get_by_label(field_name)).to_have_value('Call the office upon arrival')
        page.get_by_role('button', name='Add property').click()
        page.get_by_label('Property label').fill('Garden plot')
        page.get_by_label('Find a property address').fill('1 Main')
        page.get_by_role('button', name='1 Main Street, Burlington', exact=False).click()
        expect(page.get_by_label('Street address')).to_have_value('1 Main Street')
        expect(page.get_by_label('City', exact=True)).to_have_value('Burlington')
        expect(page.get_by_label('State or region')).to_have_value('VT')
        expect(page.get_by_label('Postal code')).to_have_value('05401')
        page.get_by_text('Map pin', exact=True).click()
        expect(page.get_by_label('Latitude')).to_have_value('44.47553')
        page.get_by_label('Latitude').fill('44.47321')
        page.get_by_role('button', name='Save property').click()
        expect(page.get_by_text('Garden plot', exact=True)).to_be_visible()
        property_row = page.locator('.detail-row').filter(has_text='Garden plot')
        property_row.get_by_role('button', name='Edit', exact=True).click()
        page.get_by_text('Map pin', exact=True).click()
        expect(page.get_by_label('Latitude')).to_have_value('44.47321')
        expect(page.get_by_label('Longitude')).to_have_value('-73.21963')
        page.get_by_label('Property label').fill('North garden')
        page.get_by_role('button', name='Save property').click()
        expect(page.get_by_text('North garden', exact=True)).to_be_visible()
        contact = page.locator('.detail-row').filter(has_text='Aster Office')
        contact.get_by_role('button', name='Edit', exact=True).click()
        page.get_by_label('Role or relationship').fill('Operations manager')
        page.get_by_label('Client Hub access').check()
        page.get_by_role('button', name='Save contact').click()
        expect(page.get_by_text('Operations manager', exact=False)).to_be_visible()

        record_url = page.url
        page.get_by_role('link',name='Property insights').click()
        page.get_by_role('button',name='Retrieve record').click()
        expect(page.get_by_text('Estimated home value',exact=True)).to_be_visible()
        expect(page.get_by_text('RentCast simulator',exact=False)).to_be_visible()
        page.get_by_label('Ask about this property').fill('What year was this property built?')
        page.get_by_role('button',name='Ask a question').click()
        expect(page.get_by_text('The reported construction year is',exact=False)).to_be_visible()
        page.get_by_role('link',name='Client record',exact=True).click()
        page.get_by_role('button',name='Invite to Client Hub').click()
        expect(page.get_by_text('Client Hub invitation queued for delivery.')).to_be_visible()
        page.get_by_role('button',name='Read-only preview').click()
        expect(page.get_by_text('Read-only preview',exact=True)).to_be_visible()
        expect(page.get_by_role('button',name='Request service',exact=True)).to_be_disabled()
        assert '#preview=' not in page.url
        page.goto(record_url)
        page.get_by_role('button', name='Record request', exact=True).click()
        page.get_by_label('Summary').fill(request_title)
        page.get_by_label('Property', exact=True).select_option(label='North garden')
        page.get_by_role('button', name='Save request').click()
        expect(page.get_by_text('Request recorded',exact=False)).to_be_visible()
        # The first record is already open in the split at /requests. Hold its Next navigation so
        # a fast click cannot approve in the outgoing reader and leave the committed detail stale.
        held = []
        navigating = True
        def hold_detail(route):
            if navigating and route.request.headers.get('rsc') == '1' and urlsplit(route.request.url).path.startswith('/requests/'):
                held.append(route)
            else:
                route.continue_()
        page.route('**/requests/**', hold_detail)
        page.get_by_role('link', name='Requests',exact=True).click()
        entry = page.get_by_role('navigation', name='Request inbox').get_by_role('link').filter(has_text=request_title)
        href = entry.get_attribute('href')
        expect(page.locator('.request-reader').get_by_role('heading', name=request_title)).to_be_visible()
        entry.click()
        expect(page.locator('.request-reader')).to_have_attribute('inert', '')
        approve = page.locator('.request-reader').get_by_role('button', name='Approve request', include_hidden=True)
        approve.evaluate('''button => {
            window.pendingApproveClicks = 0;
            button.addEventListener('click', () => window.pendingApproveClicks++, { once: true });
            button.focus();
        }''')
        assert not approve.evaluate('button => document.activeElement === button')
        approve.evaluate('button => button.scrollIntoView({block: "center", inline: "center"})')
        box = approve.bounding_box()
        assert box is not None and 0 < box['y'] + box['height'] / 2 < page.viewport_size['height']
        page.mouse.click(box['x'] + box['width'] / 2, box['y'] + box['height'] / 2)
        assert page.evaluate('window.pendingApproveClicks') == 0
        navigating = False
        for route in held:
            route.continue_()
        page.unroute('**/requests/**', hold_detail)
        page.wait_for_url(origin + href)
        expect(page.locator('.office-requests.has-selection .request-reader').get_by_role('heading', name=request_title)).to_be_visible()
        page.get_by_role('button', name='Approve request').click()
        expect(page.locator('.request-reader').get_by_role('status').filter(has_text='Review saved')).to_be_visible()
        page.get_by_role('button', name='Convert to quote').click()
        expect(page.locator('.request-reader').get_by_role('status').filter(has_text='Quote created')).to_be_visible()
        expect(page.locator('.request-reader .meta .status')).to_have_text('Converted')

        page.set_viewport_size({'width':390,'height':844})
        page.get_by_role('link', name='Clients',exact=True).click()
        page.get_by_role('searchbox', name='Search clients').fill(marker)
        expect(page.locator('.client-table tbody tr')).to_have_count(1)
        expect(page.get_by_role('link').filter(has_text=client_name)).to_be_visible()
        assert page.evaluate('document.documentElement.scrollWidth <= window.innerWidth')
        if artifact_dir:
            page.screenshot(path=str(Path(artifact_dir) / 'staff-mobile.png'))
        page.locator('[data-office-tools]:visible').click();page.get_by_role('button',name='Sign out').click()
        expect(page.get_by_role('heading',name='Sign in')).to_be_visible()
        assert not errors, errors
        browser.close()


if __name__ == '__main__':
    run()
