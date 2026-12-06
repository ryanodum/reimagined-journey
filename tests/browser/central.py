"""Head office invites a staffed location, collects consent, assigns a rule and exports its scoped report."""
import os
import re
import subprocess
import csv
from pathlib import Path
from datetime import date, timedelta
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
    UPDATE tenants SET timezone='Pacific/Kiritimati' WHERE id=:'hq';
    INSERT INTO tenants(id,display_name,country,currency,channel) VALUES(:'unit','Browser unit','US','USD','franchise');
    INSERT INTO subscriptions(tenant_id,plan,state,commitment,valid_during,included_seats,regular_monthly_equivalent)
    VALUES(:'unit','Plus','paid','month_to_month',tstzrange(now()-interval '1 day',NULL),5,49000);
    INSERT INTO members(tenant_id,identity_id,role_key,state,display_name)
    SELECT :'unit',identity_id,'owner','active','Location administrator' FROM members WHERE tenant_id=:'hq' AND role_key='owner' LIMIT 1;
    INSERT INTO policy_grant_scopes(tenant_id,contract_ref,capability,effective_during)
    VALUES(:'hq',:'hq','central',tstzrange(now()-interval '1 day',NULL)),(:'hq',:'hq','linked_accounts',tstzrange(now()-interval '1 day',NULL)),(:'unit',:'hq','linked_accounts',tstzrange(now()-interval '1 day',NULL));
    """)

def login(page, tenant, email=None):
    page.get_by_label('Workspace ID',exact=True).fill(tenant)
    page.get_by_label('Email',exact=True).fill(email or os.environ['FSM_TEST_EMAIL'])
    page.get_by_label('Password',exact=True).fill(os.environ['FSM_TEST_PASSWORD'])
    page.get_by_role('button',name='Sign in',exact=True).click()

def staff_graph(page, query, variables):
    result=page.evaluate('''async ({query,variables}) => {
      const r=await fetch('/api/central/graphql',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({query,variables})});
      return await r.json();
    }''',{'query':query,'variables':variables})
    assert not result.get('errors'), result.get('errors')
    return result['data']

def live_financial_access(browser, head):
    identity, member = str(uuid4()), str(uuid4())
    email = 'finance-' + identity + '@example.test'
    sql("""
      INSERT INTO identities(id,email,password_hash)
        SELECT :'person',:'email',password_hash FROM identities WHERE email=:'seed';
      INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state,activated_at)
        VALUES(:'hq',:'member',:'person','Network finance analyst','manager','active',now());
    """, person=identity, member=member, email=email, seed=os.environ['FSM_TEST_EMAIL'])
    unit = next(x['id'] for x in staff_graph(head,'{headOfficeWorkspace{locations{id locationId}}}',{})['headOfficeWorkspace']['locations'] if x['locationId']==UNIT)
    def finance(allow):
        staff_graph(head,'mutation($i:CentralMemberInput!){changeCentralMemberAccess(input:$i){id}}',
                    {'i':{'commandId':str(uuid4()),'memberId':member,'unitIds':[unit],'canManage':False,'canViewFinances':allow,'active':True}})
    finance(True)
    analyst = browser.new_context().new_page()
    analyst.goto(ORIGIN+'/invoices')
    login(analyst,HQ,email)
    def download_status(url):
        return analyst.evaluate("async url => (await fetch(url, {cache:'no-store'})).status",url)
    def prepare():
        analyst.get_by_role('button',name='Run report').click()
        expect(analyst.get_by_role('cell',name='Hudson test customer')).to_be_visible()
        with analyst.expect_download() as file:
            analyst.get_by_role('button',name='Download CSV').click()
        assert download_status(file.value.url)==200, file.value.url
        return file.value.url
    saved = prepare()
    finance(False)
    analyst.bring_to_front(); analyst.evaluate("window.dispatchEvent(new Event('focus'))")
    expect(analyst.get_by_role('region',name='Access required')).to_be_visible()
    expect(analyst.get_by_role('cell',name='Hudson test customer')).to_have_count(0)
    assert download_status(saved) in (403,404)
    finance(True)
    analyst.evaluate("window.dispatchEvent(new Event('focus'))")
    saved = prepare()
    head.get_by_role('link',name='Locations',exact=True).click()
    head.once('dialog',lambda dialog:dialog.accept())
    head.get_by_role('row').filter(has_text='Hudson Valley').get_by_role('button',name='Disconnect').click()
    expect(head.get_by_role('cell',name='revoked',exact=True)).to_be_visible()
    analyst.bring_to_front(); analyst.evaluate("window.dispatchEvent(new Event('focus'))")
    expect(analyst.get_by_role('cell', name='Hudson test customer')).to_have_count(0)
    expect(analyst.get_by_role('button',name='Download CSV')).to_have_count(0)
    assert download_status(saved) in (403,404)
    analyst.context.close()

def restricted_navigation(browser):
    # One independent workspace per role keeps the signed-in member's grants unchanged during navigation.
    for manage, finance, mobile in [(False, True, True), (True, False, False)]:
        tenant = str(uuid4())
        sql("""
          BEGIN;
          INSERT INTO tenants(id,display_name,country,currency,channel)
            VALUES(:'tenant','Scope review','US','USD','franchise');
          INSERT INTO subscriptions(tenant_id,plan,state,commitment,valid_during,included_seats,regular_monthly_equivalent)
            VALUES(:'tenant','Plus','paid','month_to_month',tstzrange(now()-interval '1 day',NULL),5,49000);
          INSERT INTO policy_grant_scopes(tenant_id,contract_ref,capability,effective_during)
            SELECT :'tenant',:'tenant',capability,tstzrange(now()-interval '1 day',NULL)
            FROM (VALUES('central'),('linked_accounts')) grants(capability);
          WITH added AS (
            INSERT INTO members(tenant_id,identity_id,role_key,state,display_name)
              SELECT :'tenant',id,'manager','active','Scope reviewer' FROM identities WHERE lower(email)=lower(:'email')
              RETURNING id,tenant_id
          )
          INSERT INTO central_memberships(tenant_id,member_id,invited_by,state,can_manage_units,can_view_finances)
            SELECT tenant_id,id,id,'active',:'manage',:'finance' FROM added;
          COMMIT;
        """, tenant=tenant, email=os.environ['FSM_TEST_EMAIL'], manage=manage, finance=finance)
        ctx = browser.new_context(viewport={'width':390 if mobile else 1365,'height':844})
        page = ctx.new_page()
        page.set_default_navigation_timeout(90000)
        page.goto(ORIGIN+'/overview', wait_until='domcontentloaded')
        login(page, tenant)
        expect(page.get_by_role('heading',name='Operating locations')).to_be_visible()
        if mobile:
            page.get_by_role('button',name='Menu',exact=True).click()
        nav = page.get_by_role('navigation',name='Head-office navigation')
        expect(nav.get_by_role('link',name='Locations',exact=True)).to_be_visible()
        permitted = 'Network invoices' if finance else 'Member access'
        forbidden = 'Member access' if finance else 'Network invoices'
        expect(nav.get_by_role('link',name=permitted,exact=True)).to_be_visible()
        expect(nav.get_by_role('link',name=forbidden,exact=True)).to_have_count(0)
        expect(nav.get_by_role('link',name='Royalty rules')).to_have_count(0)
        nav.get_by_role('link',name=permitted,exact=True).click()
        if finance:
            expect(page.get_by_role('button',name='Run report')).to_be_visible()
        else:
            expect(page.get_by_text('Scope reviewer',exact=True)).to_be_visible()
        paths = ['members','royalties/rules'] if finance else ['invoices','royalties/rules','royalties/source']
        for path in paths:
            page.goto(ORIGIN+'/'+path, wait_until='domcontentloaded')
            denied = page.get_by_role('region',name='Access required')
            expect(denied).to_contain_text('manage locations and members' if finance else 'view financials and royalties')
            denied.get_by_role('link',name='Return to overview').click()
            expect(page.get_by_role('heading',name='Operating locations')).to_be_visible()
        ctx.close()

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
        client=staff_graph(branch,'mutation($i:CreateClientInput!){createClient(input:$i){id}}',{'i':{'requestId':str(uuid4()),'displayName':'Hudson test customer','kind':'company'}})['createClient']['id']
        issued=sql("SELECT (statement_timestamp() AT TIME ZONE timezone)::date FROM tenants WHERE id=:'unit'")
        invoice=staff_graph(branch,'mutation($i:FinancialIssue!){issueFinancialInvoice(input:$i)}',{'i':{'commandId':str(uuid4()),'clientId':client,'issuedOn':issued,'currency':'USD','lines':[{'description':'Gutter cleaning','quantity':'1','unitPriceMinor':'20000','taxable':False}]}})['issueFinancialInvoice']
        head.reload()
        expect(head.get_by_role('cell',name='accepted')).to_be_visible()
        head.get_by_role('link',name='Royalty rules').click()
        head.get_by_label('Rule name').fill('Field services')
        head.get_by_label('Locations',exact=True).select_option(label='Hudson Valley')
        head.get_by_label('Calculation basis').select_option('issued_invoices')
        head.get_by_label('Royalty rate (%)').fill('5')
        head.get_by_label('Effective from').fill(issued)
        head.get_by_role('button',name='Assign rule').click()
        expect(head.get_by_text('Royalty rule assigned.')).to_be_visible()
        head.get_by_role('link',name='Royalty statements').click()
        head.get_by_label('Location',exact=True).select_option(label='Hudson Valley')
        head.get_by_role('button',name='Calculate statement').click()
        expect(head.get_by_role('heading',name='Total royalties $10.00')).to_be_visible()
        start=head.get_by_label('Period start').input_value()
        until=head.get_by_label('Period end (exclusive)').input_value()
        expect(head.get_by_text(f'Hudson Valley · {start} to {until} (exclusive)')).to_be_visible()
        with head.expect_download() as export:
            head.get_by_role('button',name='Download statement CSV').click()
        with Path(export.value.path()).open() as f: statement=list(csv.DictReader(f))
        assert statement[0]['Source']=='issued/'+invoice['id'] and statement[0]['Royalty minor']=='1000'
        assert statement[-1]['Rule']=='Total' and statement[-1]['Period start']==start
        head.get_by_label('Period start').fill((date.fromisoformat(issued)+timedelta(days=1)).isoformat())
        expect(head.get_by_role('heading',name='Total royalties $10.00')).to_have_count(0)
        expect(head.get_by_role('button',name='Download statement CSV')).to_have_count(0)
        head.get_by_label('Period start').fill(start)
        head.get_by_role('button',name='Calculate statement').click()
        head.get_by_role('link',name='Field services').click()
        expect(head.get_by_role('heading',name='Invoice '+str(invoice['number']))).to_be_visible()
        expect(head.get_by_text('Source issued/'+invoice['id'])).to_be_visible()
        head.get_by_role('link',name='Financial overview').click()
        head.get_by_role('button',name='Apply filters').click()
        expect(head.get_by_role('heading',name='Hudson Valley')).to_be_visible()
        head.get_by_role('link',name='Export reports').click()
        with head.expect_download() as download:
            head.get_by_role('button',name='Export CSV').click()
        assert download.value.suggested_filename=='location-financials.csv'
        head.get_by_role('link',name='Network invoices').click()
        defaults=sql('''SELECT ((statement_timestamp() AT TIME ZONE timezone)::date-89)::text||'|'||((statement_timestamp() AT TIME ZONE timezone)::date+1)::text FROM tenants WHERE id=:'hq' ''').split('|')
        expect(head.get_by_label('Period start')).to_have_value(defaults[0])
        expect(head.get_by_label('Period end (exclusive)')).to_have_value(defaults[1])
        pending=[]
        def hold(route):
            if 'networkInvoices' in route.request.post_data and not pending: pending.append(route)
            else: route.continue_()
        head.route('**/api/central/graphql',hold)
        with head.expect_request(lambda req: req.url.endswith('/api/central/graphql') and 'networkInvoices' in req.post_data):
            head.get_by_role('button',name='Run report').click()
        head.get_by_label('Period start').fill(issued)
        with head.expect_response(lambda res: res.request==pending[0].request):
            pending[0].continue_()
        head.unroute('**/api/central/graphql',hold)
        head.evaluate('() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))')
        expect(head.get_by_role('button',name='Download CSV')).to_have_count(0)
        head.get_by_role('button',name='Run report').click()
        expect(head.get_by_role('cell',name='Hudson test customer')).to_be_visible()
        with head.expect_download() as detailed: head.get_by_role('button',name='Download CSV').click()
        with Path(detailed.value.path()).open() as f: rows=list(csv.DictReader(f))
        assert any(r['id']==invoice['id'] and r['totalMinor']=='20000' for r in rows)
        head.get_by_role('link',name='Review comparison').click()
        head.get_by_label('Locations',exact=True).select_option(label='Hudson Valley')
        head.get_by_role('button',name='Run report').click()
        expect(head.get_by_role('heading',name='Hudson Valley')).to_be_visible()
        expect(head.get_by_role('columnheader',name='Average rating')).to_be_visible()
        head.get_by_role('button',name='Email CSV to me').click()
        expect(head.get_by_text('Report queued for your account email.')).to_be_visible()
        live_financial_access(browser,head)
        restricted_navigation(browser)
        browser.close()

if __name__=='__main__':run()
