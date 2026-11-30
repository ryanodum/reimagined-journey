"""Head office invites a staffed location, collects consent, assigns a rule and exports its scoped report."""
import os
import re
import subprocess
from datetime import date
from uuid import uuid4
from playwright.sync_api import expect, sync_playwright

HQ = os.environ['FSM_TEST_TENANT']
UNIT = str(uuid4())
ORIGIN = os.environ['FSM_CENTRAL_ORIGIN']
ADDRESS = 'central-'+uuid4().hex+'@example.test'

def sql(statement, **variables):
    cmd=['docker','exec','-i',os.environ['FSM_TEST_MAIL_CONTAINER'],'psql','-XqAt','-v','ON_ERROR_STOP=1','-U','postgres']
    for k,v in {'hq':HQ,'unit':UNIT,**variables}.items():cmd+=['-v',k+'='+str(v)]
    return subprocess.check_output(cmd,input=statement,text=True).strip()

def fixture():
    sql("""
    INSERT INTO tenants(id,display_name,country,currency,channel) VALUES(:'unit','Browser unit','US','USD','franchise');
    INSERT INTO subscriptions(tenant_id,plan,state,commitment,valid_during,included_seats,regular_monthly_equivalent)
    VALUES(:'unit','Plus','paid','month_to_month',tstzrange(now()-interval '1 day',NULL),5,49000);
    INSERT INTO members(tenant_id,identity_id,role_key,state,display_name)
    SELECT :'unit',identity_id,'owner','active','Location administrator' FROM members WHERE tenant_id=:'hq' AND role_key='owner' LIMIT 1;
    INSERT INTO policy_grant_scopes(tenant_id,contract_ref,capability,effective_during)
    VALUES(:'hq',:'hq','central',tstzrange(now()-interval '1 day',NULL)),(:'hq',:'hq','linked_accounts',tstzrange(now()-interval '1 day',NULL)),(:'unit',:'hq','linked_accounts',tstzrange(now()-interval '1 day',NULL));
    """)

def login(page, tenant):
    page.get_by_label('Workspace ID',exact=True).fill(tenant)
    page.get_by_label('Email',exact=True).fill(os.environ['FSM_TEST_EMAIL'])
    page.get_by_label('Password',exact=True).fill(os.environ['FSM_TEST_PASSWORD'])
    page.get_by_role('button',name='Sign in',exact=True).click()

def run():
    fixture()
    with sync_playwright() as p:
        browser=p.chromium.launch(executable_path=os.environ.get('FSM_CHROMIUM'))
        head=browser.new_page(viewport={'width':1380,'height':900})
        branch=browser.new_page(viewport={'width':390,'height':844})
        for page in (head,branch):
            page.set_default_timeout(45000)
            page.set_default_navigation_timeout(100000)
        expect.set_options(timeout=45000)
        head.goto(ORIGIN+'/locations/invitations')
        login(head,HQ)
        head.get_by_label('Location workspace ID').fill(UNIT)
        head.get_by_label('Location name').fill('Hudson Valley')
        head.get_by_label('Administrator email').fill(ADDRESS)
        head.get_by_role('button',name='Send invitation').click()
        expect(head.get_by_text('Location invitation sent.')).to_be_visible()
        expect(head.get_by_role('cell',name='pending')).to_be_visible()
        mail=sql("SELECT body_text FROM fsm_hub_mail.local_central_mailbox WHERE tenant_id=:'hq' AND recipient=:'email' ORDER BY delivered_at DESC LIMIT 1",email=ADDRESS)
        link=re.search(r'https?://[^\s]+/join#[^\s]+',mail).group(0)
        assert link.startswith(ORIGIN+'/join#')
        branch.goto(link)
        login(branch,UNIT)
        branch.get_by_role('button',name='Accept location invitation').click()
        expect(branch.get_by_text('This location is connected to head office.')).to_be_visible()
        head.reload()
        expect(head.get_by_role('cell',name='accepted')).to_be_visible()
        head.get_by_role('link',name='Royalty rules').click()
        head.get_by_label('Rule name').fill('Field services')
        head.get_by_label('Locations',exact=True).select_option(label='Hudson Valley')
        head.get_by_label('Calculation basis').select_option('issued_invoices')
        head.get_by_label('Royalty rate (%)').fill('5')
        head.get_by_label('Effective from').fill(date.today().isoformat())
        head.get_by_role('button',name='Assign rule').click()
        expect(head.get_by_text('Royalty rule assigned.')).to_be_visible()
        head.get_by_role('link',name='Royalty statements').click()
        head.get_by_label('Location',exact=True).select_option(label='Hudson Valley')
        head.get_by_role('button',name='Calculate statement').click()
        expect(head.get_by_role('heading',name='Total royalties $0.00')).to_be_visible()
        head.get_by_role('link',name='Financial overview').click()
        head.get_by_role('button',name='Apply filters').click()
        expect(head.get_by_role('heading',name='Hudson Valley')).to_be_visible()
        head.get_by_role('link',name='Export reports').click()
        with head.expect_download() as download:
            head.get_by_role('button',name='Export CSV').click()
        assert download.value.suggested_filename=='location-financials.csv'
        head.get_by_role('link',name='Review comparison').click()
        head.get_by_label('Locations',exact=True).select_option(label='Hudson Valley')
        head.get_by_role('button',name='Run report').click()
        expect(head.get_by_role('heading',name='Hudson Valley')).to_be_visible()
        expect(head.get_by_role('columnheader',name='Average rating')).to_be_visible()
        head.get_by_role('button',name='Email CSV to me').click()
        expect(head.get_by_text('Report queued for your account email.')).to_be_visible()
        browser.close()

if __name__=='__main__':run()
