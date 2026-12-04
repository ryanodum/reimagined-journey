"""End-to-end test of the real Expo web export against a disposable seeded API."""
from pathlib import Path
from uuid import uuid4
import os
import re
from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parents[3]
expect.set_options(timeout=20000)

def run():
    origin=os.environ['FSM_MOBILE_ORIGIN']
    marker=uuid4().hex[:8]
    photo=ROOT/'tests/runtime/fixtures/inspection-flower.jpg'
    errors=[]
    media_quotes=set()
    with sync_playwright() as pw:
        browser=pw.chromium.launch(executable_path=os.environ.get('FSM_CHROMIUM'))
        context=browser.new_context(viewport={'width':390,'height':844},device_scale_factor=1)
        page=context.new_page()
        page.set_default_timeout(30000)
        page.on('pageerror',lambda e:errors.append(str(e)))
        def remember_media(response):
            asset=re.search(r'/v1/quotes/([0-9a-f-]{36})/media/[0-9a-f-]{36}$',response.url)
            if asset and response.ok:
                media_quotes.add(asset.group(1))
        page.on('response',remember_media)
        page.goto(origin)
        expect(page.get_by_role('heading',name='Sign in')).to_be_visible()
        page.get_by_label('Workspace ID').fill(os.environ['FSM_TEST_TENANT'])
        page.get_by_label('Email',exact=True).fill(os.environ['FSM_TEST_EMAIL'])
        page.get_by_label('Password',exact=True).fill(os.environ['FSM_TEST_PASSWORD'])
        b=lambda n:page.get_by_role('button',name=n,exact=True)
        tab=lambda n:page.get_by_role('tab',name=n,exact=True)
        field=lambda n:page.get_by_label(n,exact=True)
        def verify(t):
            expect(page.get_by_text(t,exact=True)).to_be_visible()
        def upload(n):
            with page.expect_file_chooser() as picker:
                b(n).click()
            picker.value.set_files(photo)
            verify('Upload complete. Save changes to include it in the quote.')
        b('Sign in').click()
        page.get_by_role('tab',name='More',exact=True).click();b('Quotes').click()
        expect(page.get_by_role('heading',name='Quotes')).to_be_visible()
        assert 'fieldwork_mobile' not in page.evaluate('document.cookie')
        assert any(c['name']=='fieldwork_mobile' and c['httpOnly'] for c in page.context.cookies())
        b('New quote').click()
        field('Find a client').fill('Avery Morgan')
        b('Select Avery Morgan').click()
        b('Create draft').click()
        expect(page.get_by_role('heading',name='Line items')).to_be_visible()
        b('Language').click();b('Spanish').click()
        expect(page.get_by_role('heading',name='Partidas')).to_be_visible()
        expect(b('Agregar partida')).to_be_visible()
        tab('Detalles').click()
        expect(page.get_by_text('Precios que verá el cliente',exact=True)).to_be_visible()
        tab('Propuesta').click();expect(page.get_by_role('heading',name='Secciones de la propuesta')).to_be_visible()
        tab('Partidas').click();b('Idioma').click();b('Inglés').click()
        expect(page.get_by_role('heading',name='Line items')).to_be_visible()
        b('Add item').click()
        field('Item 1 name').fill('Irrigation survey '+marker)
        context.set_offline(True)
        verify('Reconnect to continue editing this quote. Your changes remain on this screen.')
        expect(b('Save changes')).to_have_count(0)
        context.set_offline(False)
        expect(field('Item 1 name')).to_have_value('Irrigation survey '+marker)
        field('Unit price 1').fill('200.00')
        field('Internal unit cost 1').fill('50.00')
        upload('Upload image for item 1')
        b('Open photo tools').click();b('Mark up photo').click()
        b('rectangle').click()
        marked=page.get_by_role('img',name='Irrigation survey '+marker,exact=True)
        marked.scroll_into_view_if_needed()
        box=marked.bounding_box();assert box
        page.mouse.move(box['x']+box['width']*.15,box['y']+box['height']*.3);page.mouse.down()
        page.mouse.move(box['x']+box['width']*.64,box['y']+box['height']*.72,steps=5);page.mouse.up()
        b('Save marked copy').click();expect(page.get_by_text(' · Markup v1',exact=False)).to_be_visible()
        b('Close image').click()
        b('Add item').click()
        field('Item 2 name').fill('Controller setup')
        field('Unit price 2').fill('40.00')
        field('Internal unit cost 2').fill('10.00')
        field('Optional item 2').check()
        field('Preselect item 2').check()
        b('Save changes').click()
        verify('Quote changes saved.')
        expect(page.get_by_text('Internal margin',exact=True)).to_be_visible()
        expect(page.get_by_text('$180.00',exact=False)).to_be_visible()
        tab('Details').click()
        b('Choose salesperson').click()
        seller=page.get_by_role('checkbox',name='Unassigned',exact=True).locator('..').get_by_role('checkbox').nth(1)
        seller.check()
        field('Terms').fill('Service to be completed during the agreed visit.')
        b('Percentage').click()
        field('Deposit percent').fill('25.00')
        if field('Require signature').get_attribute('aria-checked')!='true':
            field('Require signature').check()
        b('Save changes').click()
        verify('Quote changes saved.')
        tab('Proposal').click()
        b('Add text').click()
        field('Section 1 title').fill('Scope of work')
        field('Section 1 text').fill('Survey the beds and record controller zones.')
        b('Add gallery').click()
        field('Section 2 title').fill('Site photos')
        b('Choose a client photo').click()
        page.get_by_role('button',name=re.compile(r'inspection-flower-marked\.png.*quote', re.I)).first.click()
        upload('Upload gallery image')
        b('Save changes').click()
        verify('Quote changes saved.')
        tab('Details').click()
        field('Template name').fill('Survey '+marker)
        b('Save as template').click()
        verify('Quote template saved.')
        b('Apply Survey '+marker).click()
        verify('Template applied.')
        tab('Items').click()
        if os.environ.get('FSM_BROWSER_ARTIFACTS'):
            dst=Path(os.environ['FSM_BROWSER_ARTIFACTS']);dst.mkdir(parents=True,exist_ok=True)
            page.screenshot(path=str(dst/'field-quote-items.png'))
        # A second staff session changes the document after the customer's first preview.
        quote_number=page.get_by_role('heading',name=re.compile(r'^Quote Q-')).inner_text().replace('Quote ','',1)
        tab('Approve').click()
        b('Type signature').click();field('Full name').fill('Avery Morgan')
        consent=page.get_by_role('checkbox',name='I approve this quote and agree to its terms.')
        consent.check()
        office=browser.new_context(viewport={'width':1400,'height':940})
        peer=office.new_page()
        peer.on('pageerror',lambda e:errors.append(str(e)))
        staff_origin=os.environ['FSM_WEB_ORIGIN']
        peer.goto(staff_origin+'/login')
        peer.get_by_label('Workspace ID').fill(os.environ['FSM_TEST_TENANT'])
        peer.get_by_label('Email',exact=True).fill(os.environ['FSM_TEST_EMAIL'])
        peer.get_by_label('Password',exact=True).fill(os.environ['FSM_TEST_PASSWORD'])
        with peer.expect_response(lambda response: response.url.endswith('/api/staff/login')) as sign_in:
            peer.get_by_role('button',name='Sign in',exact=True).click()
        assert sign_in.value.status == 200, f'Office sign-in returned HTTP {sign_in.value.status}'
        assert any(cookie['name']=='fieldwork_staff' and cookie['httpOnly'] for cookie in office.cookies()), 'Office sign-in did not establish a staff session'
        peer.goto(staff_origin+'/quotes')
        peer.locator('a.quote-row').filter(has=peer.get_by_text(quote_number,exact=True)).click()
        # A fresh dev workspace compiles the quote route and its client bundle on first use.
        expect(peer.get_by_role('heading',level=1,name='Quote '+quote_number,exact=True)).to_be_visible(timeout=90000)
        quote_id=peer.url.split('/')[-1]
        assert quote_id in media_quotes, 'Expo image retrieval must belong to the same staff quote'
        details=peer.locator('details').filter(has=peer.locator('img.asset-thumb')).first
        if not details.evaluate('el => el.open'):
            details.locator('summary').click()
        line_photo=peer.get_by_role('img',name='Image for Irrigation survey '+marker)
        expect(line_photo).to_be_visible()
        expect(line_photo).to_have_js_property('complete',True)
        assert line_photo.evaluate('img=>img.naturalWidth')>0
        peer.get_by_role('button',name='Proposal',exact=True).click()
        expect(peer.get_by_label('Section text')).to_have_value('Survey the beds and record controller zones.')
        gallery=peer.get_by_role('img',name='Gallery image 1')
        expect(gallery).to_be_visible()
        expect(gallery).to_have_js_property('complete',True)
        assert gallery.evaluate('img=>img.naturalWidth')>0
        peer.get_by_label('Section text').fill('The office added a controller inspection to the scope.')
        peer.get_by_role('button',name='Save quote').click()
        expect(peer.get_by_text('Quote saved.',exact=True)).to_be_visible()
        office.close()
        b('Approve and sign').click()
        expect(b('Reload latest revision')).to_be_visible()
        expect(b('Approve and sign')).to_be_disabled()
        b('Reload latest revision').click()
        verify('The office added a controller inspection to the scope.')
        expect(consent).not_to_be_checked()
        expect(page.get_by_role('checkbox',name='Controller setup')).to_be_checked()
        page.get_by_role('checkbox',name='Controller setup').uncheck()
        verify('$50.00')
        verify('The office added a controller inspection to the scope.')
        expect(page.get_by_label('Site photos')).to_be_visible()
        b('Draw signature').click();field('Full name').fill('Avery Morgan')
        canvas=page.get_by_test_id('signature-surface')
        canvas.scroll_into_view_if_needed()
        box=canvas.bounding_box()
        page.mouse.move(box['x']+20,box['y']+40);page.mouse.down()
        for x,y in [(55,18),(75,74),(105,37),(127,52),(164,24)]:
            page.mouse.move(box['x']+x,box['y']+y,steps=4)
        page.mouse.up()
        expect(b('Approve and sign')).to_be_disabled()
        page.get_by_role('checkbox',name='I approve this quote and agree to its terms.').check()
        expect(b('Approve and sign')).to_be_enabled()
        if os.environ.get('FSM_BROWSER_ARTIFACTS'):
            page.screenshot(path=str(dst/'field-quote-approval.png'))
        b('Approve and sign').click()
        verify('Approval recorded.')
        b('Convert to job').click()
        expect(page.get_by_text(re.compile('Converted to job [0-9a-f-]+'))).to_be_visible()
        assert page.evaluate('document.documentElement.scrollWidth<=innerWidth')
        b('Back to quotes').click()
        b('Sign out').click()
        expect(page.get_by_role('heading',name='Sign in')).to_be_visible()
        assert not errors,errors
        browser.close()

if __name__=='__main__':
    run()
