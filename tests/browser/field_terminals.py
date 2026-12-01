"""Open the actual admin terminal settings, verify the merchant and revoke a device."""
import json
import os
import subprocess
from uuid import uuid4
from urllib.parse import urlparse
from urllib.request import Request, urlopen
from playwright.sync_api import sync_playwright, expect

api, web = (os.environ[k].rstrip('/') for k in ('FSM_API_ORIGIN','FSM_WEB_ORIGIN'))
tenant, email, password = (os.environ[k] for k in ('FSM_TEST_TENANT','FSM_TEST_EMAIL','FSM_TEST_PASSWORD'))
assert all(urlparse(url).hostname in ('127.0.0.1','localhost','::1') for url in (api,web))
expect.set_options(timeout=15000)


def post(path, body, token=None):
    headers = {'Content-Type': 'application/json'}
    if token:
        headers['Authorization'] = 'Bearer '+token
    with urlopen(Request(api+path,json.dumps(body).encode(),headers), timeout=30) as reply:
        return json.load(reply)


def field_fixture():
    """Provision a separate workspace with a field worker; the shared browser tenant keeps its grants."""
    restricted = str(uuid4())
    ident = str(uuid4())
    worker = str(uuid4())
    worker_email = ident+'@example.test'
    subprocess.run(['docker','exec','-i',os.environ['FSM_TEST_MAIL_CONTAINER'],'psql','-X','-q','-U','postgres','-v','ON_ERROR_STOP=1',
                    '-v','home='+tenant,'-v','owner_email='+email,'-v','tenant='+restricted,'-v','ident='+ident,'-v','member='+worker,'-v','email='+worker_email],
                   input="""BEGIN;
INSERT INTO tenants(id,display_name,country,currency) VALUES(:'tenant','Field settings permission test','US','USD');
INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent)
 VALUES(:'tenant','Plus',5,'paid','month_to_month',tstzrange(now()-interval '1 day',null,'[)'),49900);
INSERT INTO identities(id,email,password_hash)
 SELECT :'ident',:'email',i.password_hash FROM identities i JOIN members m ON m.identity_id=i.id
 WHERE m.tenant_id=:'home' AND i.email=:'owner_email';
INSERT INTO members(tenant_id,id,identity_id,role_key,display_name,state)
 VALUES(:'tenant',:'member',:'ident','field_crew','Field installer','active');
COMMIT;
""", text=True, check=True, capture_output=True)
    return restricted, worker_email


def run():
    token=post('/v1/session/login',{'tenantId':tenant,'email':email,'password':password})['accessToken']
    device=post('/v1/field/snapshot',{'installKey':str(uuid4()),'platform':'ios','locale':'en'},token)['deviceId']
    with sync_playwright() as p:
        browser=p.chromium.launch(executable_path=os.environ.get('FSM_CHROMIUM'))
        page=browser.new_page(viewport={'width':1280,'height':900})
        page.goto(web+'/login')
        page.get_by_label('Workspace ID').fill(tenant)
        page.get_by_label('Email',exact=True).fill(email)
        page.get_by_label('Password').fill(password)
        page.get_by_role('button',name='Sign in').click()
        page.locator('[data-office-tools]:visible').click()
        page.get_by_role('dialog').get_by_role('link',name='Field terminals').click()
        page.get_by_label('Registered device').select_option(device)
        page.get_by_label('Collection mode').select_option('reader')
        page.get_by_label('Device model').fill('iPhone 15')
        page.get_by_label('Operating system version').fill('18.2')
        page.get_by_label('NFC enabled').check()
        assert page.get_by_label('Terminal location ID').input_value().startswith('tml_sim')
        assert page.get_by_label('Reader ID').input_value().startswith('tmr_sim')
        page.get_by_role('button',name='Verify and approve device').click()
        expect(page.get_by_text('Merchant verified and terminal approved.')).to_be_visible()
        page.reload()
        page.get_by_label('Registered device').select_option(device)
        expect(page.get_by_text('Approved for collection',exact=True)).to_be_visible()
        expect(page.get_by_label('Collection mode')).to_have_value('reader')
        page.set_viewport_size({'width':390,'height':844})
        page.get_by_role('button',name='Revoke approval').click()
        expect(page.get_by_text('Terminal approval revoked.')).to_be_visible()
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
        denied_tenant, denied_email = field_fixture()
        staff = browser.new_page()
        staff.goto(web+'/login')
        staff.get_by_label('Workspace ID').fill(denied_tenant)
        staff.get_by_label('Email',exact=True).fill(denied_email)
        staff.get_by_label('Password').fill(password)
        staff.get_by_role('button',name='Sign in').click()
        staff.wait_for_url('**/today')
        staff.goto(web+'/settings/field-terminals')
        expect(staff.get_by_text('Your role does not have access to this action.')).to_be_visible()
        assert staff.get_by_role('button',name='Verify and approve device').count()==0
        staff.locator('[data-office-tools]:visible').click()
        expect(staff.get_by_role('dialog').get_by_role('link',name='Field terminals')).to_have_count(0)
        browser.close()
    print('Verified staff terminal enrollment, persisted physical-reader approval and revocation at desktop and mobile widths.')


if __name__=='__main__':
    run()
