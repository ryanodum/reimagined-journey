"""Follow a live billing/report downgrade and transfer one branch between independent operators."""
import os, re, subprocess
from uuid import uuid4
from urllib.parse import urlparse
from playwright.sync_api import expect, sync_playwright

origin=os.environ['FSM_WEB_ORIGIN'].rstrip('/')
assert urlparse(origin).hostname in ('127.0.0.1','localhost','::1')
tenant,sister,owner,manager,successor,client=[str(uuid4()) for _ in range(6)]
password=os.environ['FSM_TEST_PASSWORD']
def sql(statement):
    cmd=['docker','exec','-i',os.environ['FSM_TEST_MAIL_CONTAINER'],'psql','-XqAt','-U','postgres','-v','ON_ERROR_STOP=1']
    for k,v in dict(tenant=tenant,sister=sister,owner=owner,manager=manager,successor=successor,client=client,source=os.environ['FSM_TEST_EMAIL']).items():
        cmd+=['-v',k+'='+v]
    return subprocess.check_output(cmd,input=statement,text=True).strip()
sql("""
BEGIN;
INSERT INTO tenants(id,display_name,country,currency,channel)
  VALUES(:'tenant','Succession branch','US','USD','franchise'),(:'sister','Unaffected location','US','USD','franchise');
INSERT INTO subscriptions(tenant_id,plan,state,commitment,valid_during,included_seats,regular_monthly_equivalent)
  SELECT id,'Plus','paid','month_to_month',tstzrange(now()-interval '1 day',NULL),5,49000 FROM tenants WHERE id IN(:'tenant',:'sister');
INSERT INTO identities(id,email,password_hash)
  SELECT id,id::text||'@example.test',i.password_hash FROM (VALUES (:'owner'::uuid),(:'manager'::uuid),(:'successor'::uuid)) n(id)
  CROSS JOIN (SELECT password_hash FROM identities WHERE email=:'source') i;
INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state,activated_at) VALUES
  (:'tenant',:'owner',:'owner','Previous Owner','owner','active',now()),
  (:'tenant',:'manager',:'manager','Dispatch Accountant','manager','active',now()),
  (:'tenant',:'successor',:'successor','Incoming Owner','admin','active',now()),
  (:'sister',gen_random_uuid(),:'owner','Independent Owner','owner','active',now());
INSERT INTO clients(tenant_id,id,display_name,kind) VALUES(:'tenant',:'client','Financial test client','person');
COMMIT;""")

with sync_playwright() as p:
    browser=p.chromium.launch(executable_path=os.environ.get('FSM_CHROMIUM'))
    expect.set_options(timeout=45000)
    def login(identity, workspace=tenant):
        page=browser.new_context().new_page();page.set_default_timeout(60000)
        page.goto(origin+'/login')
        page.get_by_label('Workspace ID').fill(workspace)
        page.get_by_label('Email',exact=True).fill(identity+'@example.test')
        page.get_by_label('Password',exact=True).fill(password)
        page.get_by_role('button',name='Sign in',exact=True).click()
        page.wait_for_url('**/today')
        return page

    admin=login(owner);billing=login(manager)
    report=billing.context.new_page()
    report.goto(origin+'/reports/invoices')
    expect(report.get_by_role('button',name='Apply filters')).to_be_visible()
    billing.goto(origin+'/billing')
    item=billing.get_by_label('Item description',exact=True).first
    item.fill('Uncommitted draft'); billing.get_by_label(re.compile('^Unit price')).first.fill('37')
    # Revalidate the open page while access is unchanged: keep its unsaved input.
    billing.evaluate("window.dispatchEvent(new Event('focus'))")
    expect(item).to_have_value('Uncommitted draft')
    admin.goto(origin+'/settings/team')
    admin.get_by_role('button',name='Manage Dispatch Accountant').click()
    def deny(cap,action):
        admin.locator('fieldset select').first.select_option(label=f'{cap} · {action}')
        admin.locator('fieldset select').nth(1).select_option('deny')
        admin.get_by_role('button',name='Save permission').click()
        expect(admin.get_by_text('Team access updated.',exact=True)).to_be_visible()
        expect(admin.get_by_role('button',name='Save permission')).to_be_enabled()
    deny('Invoices','Create'); deny('Invoices','Read'); deny('Reports','Read')
    # An old input or a previously loaded report cannot authorize a retry after revocation.
    denied=billing.evaluate("""async ({id,client}) => (await (await fetch('/api/staff/graphql',{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({query:'mutation($i:FinancialIssue!){issueFinancialInvoice(input:$i)}',
      variables:{i:{commandId:id,clientId:client,currency:'USD',issuedOn:'2026-12-06',lines:[{description:'Uncommitted draft',quantity:'1',unitPriceMinor:'3700',taxable:false}]}}})})).json()).errors""",{'id':str(uuid4()),'client':client})
    assert denied[0].get('extensions',{}).get('code')=='FORBIDDEN',denied
    assert sql("SELECT count(*) FROM invoices WHERE tenant_id=:'tenant';")=='0'
    rejected_export=report.evaluate("""async () => (await (await fetch('/api/staff/graphql',{method:'POST',headers:{'content-type':'application/json'},
       body:JSON.stringify({query:'mutation($i:ReportSelection!){exportReportOrDocument(input:$i)}',variables:{i:{dataset:'invoices',columns:['id']}}})})).json()).errors""")
    assert rejected_export[0].get('extensions',{}).get('code')=='FORBIDDEN',rejected_export
    for page,reason in [(billing,'Your role needs permission to view invoices.'),(report,'Your role needs permission to view reports.')]:
        page.bring_to_front();page.evaluate("window.dispatchEvent(new Event('focus'))")
        expect(page.get_by_text(reason,exact=True)).to_be_visible()
    expect(billing.get_by_label('Item description',exact=True)).to_have_count(0)
    expect(report.get_by_role('button',name='Apply filters')).to_have_count(0)
    report.goto(origin+'/schedule');expect(report.get_by_role('heading',name='Schedule',exact=True)).to_be_visible()
    report.go_back();expect(report.get_by_text('Your role needs permission to view reports.',exact=True)).to_be_visible()

    admin.get_by_role('button',name='Close team member').click()
    admin.get_by_role('button',name='Manage Incoming Owner').click()
    admin.get_by_role('button',name='Transfer workspace ownership').click()
    admin.get_by_label('Current owner password').fill(password)
    admin.get_by_role('button',name='Send ownership verification code').click()
    expect(admin.get_by_label('Ownership transfer code')).to_be_visible()
    def latest_code():
        return re.search(r'Verification code: ([0-9A-F]{32})',sql("SELECT m.body_text FROM fsm_hub_mail.local_ownership_mailbox m JOIN location_ownership_transfers t ON (t.tenant_id,t.id)=(m.tenant_id,m.transfer_id) WHERE m.tenant_id=:'tenant' ORDER BY t.issued_at DESC LIMIT 1;")).group(1)
    expired=latest_code()
    sql("UPDATE location_ownership_transfers SET issued_at=now()-interval '15 minutes',expires_at=now()-interval '5 minutes' WHERE tenant_id=:'tenant';")
    admin.get_by_label('Ownership transfer code').fill(expired)
    admin.get_by_role('button',name='Confirm ownership transfer').click()
    expect(admin.get_by_role('alert').filter(has_text='This transfer code expired')).to_be_visible()
    admin.get_by_role('button',name='Request a new transfer code').click()
    expect(admin.get_by_label('Current owner password')).to_have_value('')
    admin.get_by_label('Current owner password').fill(password)
    admin.get_by_role('button',name='Send ownership verification code').click()
    expect(admin.get_by_label('Ownership transfer code')).to_have_value('')
    code=latest_code();assert code != expired
    admin.get_by_label('Ownership transfer code').fill(code)
    attempts=[]
    def lose_first_confirmation(route):
        attempts.append(route.request.post_data_json['requestId'])
        if len(attempts)==1:
            assert route.fetch().ok
            route.abort()
        else:
            route.continue_()
    admin.route('**/api/staff/confirmOwnership',lose_first_confirmation)
    admin.get_by_role('button',name='Confirm ownership transfer').click()
    expect(admin.get_by_role('alert').filter(has_text='Connection interrupted')).to_be_visible()
    with admin.expect_response(lambda r:r.url.endswith('/api/staff/graphql') and 'WorkspaceIdentity' in (r.request.post_data or '')):
        admin.evaluate("window.dispatchEvent(new Event('focus'))")
    expect(admin.get_by_role('button',name='Request a new transfer code')).to_have_count(0)
    admin.get_by_role('button',name='Confirm ownership transfer').click()
    assert len(attempts)==2 and attempts[0]==attempts[1], attempts
    expect(admin.locator('tr').filter(has_text='Incoming Owner').get_by_role('cell',name='Owner',exact=True)).to_be_visible()
    assert sql("SELECT role_key FROM members WHERE tenant_id=:'sister' AND identity_id=:'owner';")=='owner'
    new=login(successor);new.goto(origin+'/settings/subscription')
    expect(new.get_by_label('Additional billed seats')).to_be_visible()
    admin.goto(origin+'/settings/subscription')
    expect(admin.get_by_role('alert').filter(has_text='Your role does not have access to this action.')).to_be_visible()
    expect(admin.get_by_label('Additional billed seats')).to_have_count(0)
    assert sql("SELECT count(*) FROM audit_events WHERE tenant_id=:'tenant' AND event_type='workspace.ownership_transferred';")=='1'
    browser.close()
print('Live invoice/report downgrade, independent users, scoped ownership handoff, billed seat authority and audit passed.')
