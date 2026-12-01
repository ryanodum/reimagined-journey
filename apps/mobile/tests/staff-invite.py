"""Exercise owner invitation, email fallback, token redemption, and the invited worker’s first mobile sign-in."""
import os
import re
import subprocess
from pathlib import Path
from urllib.parse import urlsplit
from uuid import uuid4
from secrets import token_urlsafe
from playwright.sync_api import expect, sync_playwright

ROOT=Path(__file__).resolve().parents[3]
expect.set_options(timeout=30000)

def run():
    with sync_playwright() as pw:
        browser=pw.chromium.launch(executable_path=os.environ.get('FSM_CHROMIUM'))
        web=os.environ['FSM_WEB_ORIGIN']; mobile=os.environ['FSM_MOBILE_ORIGIN']
        owner=browser.new_context(locale='en-US'); page=owner.new_page()
        page.goto(web+'/login')
        page.get_by_label('Workspace ID').fill(os.environ['FSM_TEST_TENANT'])
        page.get_by_label('Email',exact=True).fill(os.environ['FSM_TEST_EMAIL'])
        page.get_by_label('Password',exact=True).fill(os.environ['FSM_TEST_PASSWORD'])
        page.get_by_role('button',name='Sign in',exact=True).click()
        page.locator('[data-office-tools]:visible').click();page.get_by_role('link',name='Team invitations',exact=True).click()
        email='crew-'+str(uuid4())+'@example.test'
        page.get_by_label('Full name').fill('Luisa Martínez')
        page.get_by_label('Email address').fill(email)
        page.get_by_label('Invitation language').select_option('es')
        page.get_by_role('button',name='Send invitation').click()
        expect(page.get_by_role('status')).to_contain_text(email)
        expect(page.get_by_role('row').filter(has_text='Luisa Martínez')).to_contain_text('Invited')
        message=subprocess.check_output(['bash',str(ROOT/'tools/local-staff-mail.sh'),os.environ['FSM_TEST_PG_CONTAINER'],email],text=True)
        assert 'te invita a su equipo' in message
        url=re.search(r'https?://[^\s]+/join#[\da-f-]{36}\.[A-Za-z0-9_-]{43}',message)[0]
        # The acceptance link arrives through the simulator mailbox only.
        assert urlsplit(url).netloc==urlsplit(web).netloc
        worker=browser.new_context(locale='en-US',viewport={'width':390,'height':844})
        join=worker.new_page();join.goto(url)
        expect(join.get_by_role('heading',name='Únete a tu equipo')).to_be_visible()
        assert not urlsplit(join.url).fragment
        password=token_urlsafe(24)
        join.get_by_label('Crea una contraseña').fill(password)
        join.get_by_label('Confirma la contraseña').fill(password)
        join.get_by_role('button',name='Aceptar la invitación e iniciar sesión').click()
        join.wait_for_url('**/schedule',timeout=40000)
        cookies=[c for c in worker.cookies() if c['name']=='fieldwork_staff' and c['domain']==urlsplit(web).hostname]
        assert len(cookies)==1 and cookies[0]['httpOnly']
        assert join.url.startswith(web+'/schedule')
        app=worker.new_page();app.goto(mobile)
        app.get_by_label('Workspace ID').fill(os.environ['FSM_TEST_TENANT'])
        app.get_by_label('Email',exact=True).fill(email)
        app.get_by_label('Password',exact=True).fill(password)
        app.get_by_role('button',name='Sign in',exact=True).click()
        expect(app.get_by_role('heading',name='Tu jornada')).to_be_visible()
        app.get_by_role('tab',name='Más',exact=True).click()
        app.get_by_role('button',name='Idioma',exact=True).click()
        app.get_by_role('button',name='Inglés',exact=True).click()
        app.reload();expect(app.get_by_role('heading',name='More',exact=True)).to_be_visible()
        app.get_by_role('tab',name='Today',exact=True).click();expect(app.get_by_role('heading',name='Your day',exact=True)).to_be_visible()
        page.reload();expect(page.get_by_role('row').filter(has_text='Luisa Martínez')).to_contain_text('Active')
        browser.close()
if __name__=='__main__':run()
