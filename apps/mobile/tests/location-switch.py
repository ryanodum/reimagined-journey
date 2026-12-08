"""A shared identity switches independent seats from both staff web and the Expo web runtime."""
import os
import subprocess
from uuid import uuid4
from playwright.sync_api import expect, sync_playwright

expect.set_options(timeout=60000)
tenant=os.environ['FSM_TEST_TENANT']
branch=str(uuid4())
container=os.environ['FSM_TEST_PG_CONTAINER']
def sql(query):
    return subprocess.check_output(['docker','exec','-i',container,'psql','-XqAt','-v','ON_ERROR_STOP=1','-U','postgres','-v','head='+tenant,'-v','branch='+branch],input=query,text=True).strip()
def sign(page,origin):
    page.goto(origin)
    page.get_by_label('Email',exact=True).fill(os.environ['FSM_TEST_EMAIL'])
    page.get_by_label('Password',exact=True).fill(os.environ['FSM_TEST_PASSWORD'])
    page.get_by_role('button',name='Sign in',exact=True).click()
    page.get_by_role('button',name=sql("SELECT display_name FROM tenants WHERE id=:'head'"),exact=True).click()
def run():
    sql(r"""
    INSERT INTO tenants(id,display_name,country,currency,channel) VALUES(:'branch','Harbor branch','US','USD','franchise');
    INSERT INTO subscriptions(tenant_id,plan,state,commitment,valid_during,included_seats,regular_monthly_equivalent)
    VALUES(:'branch','Plus','paid','month_to_month',tstzrange(now()-interval '1 day',NULL),5,49000);
    INSERT INTO members(tenant_id,identity_id,role_key,state,display_name) SELECT :'branch',identity_id,'admin','active','Harbor dispatcher' FROM members WHERE tenant_id=:'head' AND role_key='owner';
    INSERT INTO policy_grant_scopes(tenant_id,contract_ref,capability,effective_during) VALUES
       (:'head',:'head','linked_accounts',tstzrange(now()-interval '1 day',NULL)),(:'branch',:'head','linked_accounts',tstzrange(now()-interval '1 day',NULL));
    INSERT INTO identities(email,password_hash) SELECT 'shared-crew-'||:'head'||'@example.test',i.password_hash FROM identities i JOIN members m ON m.identity_id=i.id WHERE m.tenant_id=:'head' AND m.role_key='owner' RETURNING id AS person \gset
    INSERT INTO members(tenant_id,identity_id,role_key,state,display_name,invited_at) VALUES
      (:'head',:'person','field_crew','active','Casey Crew',now()-interval '1 day'),
      (:'branch',:'person','field_crew','active','Casey Crew',now());

    """)
    home=sql("SELECT display_name FROM tenants WHERE id=:'head'")
    with sync_playwright() as pw:
        browser=pw.chromium.launch(executable_path=os.environ.get('FSM_CHROMIUM'))
        mobile=browser.new_page(viewport={'width':390,'height':844})
        mobile.set_default_timeout(45000)
        sign(mobile,os.environ['FSM_MOBILE_ORIGIN'])
        mobile.get_by_role('tab',name='Clients',exact=True).click()
        mobile.get_by_label('Client, job or property').fill('Home office lookup')
        mobile.get_by_role('tab',name='More',exact=True).click()
        mobile.get_by_role('button',name='Switch business account').click()
        mobile.get_by_role('button',name='Harbor branch',exact=True).click()
        mobile.wait_for_function("async target => (await (await fetch('/mobile-api/v1/me')).json()).tenantId === target",arg=branch)
        expect(mobile.get_by_role('heading',name='Your day',exact=True)).to_be_visible()
        mobile.get_by_role('tab',name='Clients',exact=True).click()
        expect(mobile.get_by_label('Client, job or property')).to_have_value('')
        mobile.get_by_role('tab',name='More',exact=True).click()
        expect(mobile.get_by_role('button',name='Switch business account')).to_be_visible()
        mobile.get_by_role('button',name='Switch business account').click()
        expect(mobile.get_by_text('Harbor branch · Active location',exact=True)).to_be_visible()
        me=mobile.evaluate("async()=>await (await fetch('/mobile-api/v1/me')).json()")
        assert me['tenantId']==branch and me['roleKey']=='admin'
        mobile.get_by_role('button',name=home,exact=True).click()
        mobile.wait_for_function("async id=>(await (await fetch('/mobile-api/v1/me')).json()).tenantId===id",arg=tenant)
        expect(mobile.get_by_role('heading',name='Your day',exact=True)).to_be_visible()
        mobile.get_by_role('tab',name='Clients',exact=True).click()
        expect(mobile.get_by_label('Client, job or property')).to_have_value('Home office lookup')
        staff=browser.new_page()
        staff.set_default_timeout(90000)
        staff.set_default_navigation_timeout(180000)
        sign(staff,os.environ['FSM_WEB_ORIGIN']+'/clients')
        staff.get_by_role('link',name='Clients',exact=True).click()
        expect(staff.get_by_role('heading',name='Client directory')).to_be_visible()
        staff.goto(os.environ['FSM_WEB_ORIGIN']+'/accounts',wait_until='domcontentloaded')
        expect(staff.get_by_role('heading',name='Shared team permissions')).to_be_visible()
        staff.get_by_label('Teammate and destination').select_option(label='Casey Crew · Harbor branch (field_crew)')
        staff.get_by_label('Capability').select_option('jobs')
        staff.get_by_label('Action',exact=True).fill('read')
        staff.get_by_label('Override').select_option('deny')
        staff.get_by_role('button',name='Save location permission').click()
        expect(staff.get_by_text('The destination workspace permission has been updated.',exact=True)).to_be_visible()
        assert sql("SELECT m.tenant_id FROM members m JOIN member_permissions p ON (p.tenant_id,p.member_id)=(m.tenant_id,m.id) WHERE m.display_name='Casey Crew' AND p.capability='jobs' AND p.effect='deny'")==branch
        staff.get_by_role('button',name='Open Harbor branch',exact=True).click()
        expect(staff.get_by_role('heading',name='Client directory')).to_be_visible()
        expect(staff.get_by_text('Avery Morgan',exact=True)).to_have_count(0)
        staff.goto(os.environ['FSM_WEB_ORIGIN']+'/accounts',wait_until='domcontentloaded')
        staff.get_by_role('button',name='Open '+home,exact=True).click()
        expect(staff.get_by_text('Avery Morgan',exact=True)).to_be_visible()
        staff.locator('[data-office-tools]:visible').click();staff.get_by_role('link',name='Language',exact=True).click()
        staff.get_by_label('Language for your account').select_option('es')
        staff.get_by_role('button',name='Save language').click()
        expect(staff.get_by_text('Idioma guardado.',exact=True)).to_be_visible()
        expect(staff.locator('html')).to_have_attribute('lang','es')
        staff.get_by_role('navigation').get_by_role('link',name='Clientes',exact=True).click()
        expect(staff.get_by_role('heading',name='Directorio de clientes')).to_be_visible()
        expect(staff.get_by_text('Avery Morgan',exact=True)).to_be_visible()
        staff.get_by_label('Buscar clientes').fill('Not a client')
        expect(staff.get_by_role('heading',name='No se encontraron clientes')).to_be_visible()
        staff.get_by_role('navigation').get_by_role('link',name='Trabajos',exact=True).click()
        expect(staff.get_by_role('heading',name='Trabajos')).to_be_visible()
        expect(staff.get_by_label('Buscar trabajos')).to_be_visible()
        expect(staff.get_by_role('link',name='Nuevo trabajo')).to_be_visible()
        staff.get_by_text('Intervalo de llegada predeterminado',exact=True).click()
        expect(staff.get_by_label('Intervalo en minutos')).to_be_visible()
        staff.reload(wait_until='domcontentloaded')
        expect(staff.get_by_role('heading',name='Trabajos')).to_be_visible()
        fresh=browser.new_page()
        fresh.set_default_timeout(60000)
        sign(fresh,os.environ['FSM_WEB_ORIGIN']+'/clients')
        fresh.get_by_role('link',name='Clientes',exact=True).click()
        expect(fresh.get_by_role('heading',name='Directorio de clientes')).to_be_visible()
        expect(fresh.get_by_text('Avery Morgan',exact=True)).to_be_visible()
        branch_locale=sql("SELECT preferred_locale FROM members WHERE tenant_id=:'branch' AND role_key='admin'")
        assert branch_locale=='en'
        browser.close()
    print('Passed linked-account switching in Expo web and the staff web app, including original-business shared permissions, distinct roles, customer visibility, and independently persisted Spanish staff navigation, customer and job directories.')
if __name__=='__main__':run()
