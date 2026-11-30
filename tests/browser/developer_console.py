"""Exercise the developer console, workspace isolation, and independent publication review."""
from os import environ as env
from urllib.parse import urlparse
import subprocess
from uuid import uuid4
from playwright.sync_api import sync_playwright, expect

web = env['FSM_WEB_ORIGIN'].rstrip('/')
assert urlparse(web).hostname in ('127.0.0.1', 'localhost')
workspace, email, password = (env[k] for k in ('FSM_TEST_TENANT','FSM_TEST_EMAIL','FSM_TEST_PASSWORD'))
review_space, reviewer, app_slug = str(uuid4()), str(uuid4())+'@reviewer.test', 'audit-'+str(uuid4())
name = 'Customer work tracker '+app_slug[-6:]
subprocess.run(['docker','exec','-i',env['FSM_TEST_MAIL_CONTAINER'],'psql','-U','postgres','-v','ON_ERROR_STOP=1','-v','t='+review_space,'-v','email='+reviewer,'-v','seed='+email],input="""
INSERT INTO tenants(id,display_name,country,currency) VALUES(:'t','Developer review office','US','USD');
INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES(:'t','Plus',5,'paid','annual_prepaid',tstzrange(now(),null,'[)'),39000);
INSERT INTO identities(email,password_hash) SELECT :'email',password_hash FROM identities WHERE email=:'seed';
INSERT INTO members(tenant_id,identity_id,role_key,display_name,state) SELECT :'t',id,'owner','Marketplace reviewer','active' FROM identities WHERE email=:'email';
INSERT INTO developer_marketplace_reviewers(identity_id) SELECT id FROM identities WHERE email=:'email';
""",text=True,check=True,capture_output=True)

def enter(page, tenant, user):
    page.set_default_timeout(90000);page.goto(web+'/login',timeout=120000)
    page.get_by_label('Workspace ID').fill(tenant);page.get_by_label('Email',exact=True).fill(user)
    page.get_by_label('Password',exact=True).fill(password);page.get_by_role('button',name='Sign in',exact=True).click()
    page.wait_for_url('**/clients',timeout=120000)
    page.goto(web+'/developers',timeout=120000)

with sync_playwright() as p:
    b=p.chromium.launch(executable_path=env.get('FSM_CHROMIUM'))
    owner=b.new_page(viewport={'width':1280,'height':860})
    enter(owner,workspace,email)
    owner.get_by_label('Application name').fill(name)
    owner.get_by_label('Slug',exact=True).fill(app_slug)
    owner.get_by_label('Redirect URI').fill('http://127.0.0.1:3002/callback')
    owner.get_by_role('button',name='Register app').click()
    listing=owner.locator('details').filter(has_text=name)
    listing.locator('summary').click()
    expect(listing.locator('summary')).to_contain_text('private')
    app_id=listing.locator('code').inner_text()
    owner.get_by_label('Private application').select_option(app_id)
    owner.get_by_label('Installing workspace ID').fill(review_space)
    owner.get_by_role('button',name='Invite workspace').click()
    expect(owner.get_by_text('Workspace invited.',exact=False)).to_be_visible()
    listing.get_by_role('button',name='Submit for marketplace review').click()
    expect(owner.get_by_role('button',name='Publish',exact=True)).to_have_count(0)
    review=b.new_page(viewport={'width':390,'height':844});enter(review,review_space,reviewer)
    pending=review.locator('section').filter(has=review.get_by_role('heading',name='Marketplace reviews'))
    pending.get_by_label('Review notes').fill('Verified requested scopes and application registration.')
    pending.locator('div').filter(has=review.get_by_text(name,exact=True)).last.get_by_role('button',name='Publish',exact=True).click()
    expect(pending.get_by_role('button',name='Publish',exact=True)).to_have_count(0)
    owner.reload();expect(listing.locator('summary')).to_contain_text('published')
    owner.get_by_role('link',name='Open GraphiQL sandbox').click()
    owner.get_by_role('button',name='Open sandbox session').click()
    expect(owner.get_by_role('button',name='Renew sandbox session')).to_be_visible(timeout=90000)
    run=owner.locator('button[aria-label*="Execute"],button[title*="Execute"],button[aria-label="Run operation"]').first
    expect(owner.locator('.view-line').filter(has_text='SampleCustomers').first).to_be_visible(timeout=90000)
    with owner.expect_response(lambda r: r.url.endswith('/api/developer/sandbox') and r.request.method=='POST',timeout=90000) as reply:
        run.click()
    assert [x['label'] for x in reply.value.json()['data']['search']] == ['Sample service company']
    b.close()
print('Private app invitation, independent marketplace review and isolated GraphiQL execution passed.')
