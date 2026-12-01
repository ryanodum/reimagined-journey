"""Customer approval and specialist preview, payout MFA, trusted login, and recovery through real Next pages."""
import json,os,re,subprocess,time
from uuid import uuid4
from urllib.parse import urlparse
from playwright.sync_api import sync_playwright,expect
expect.set_options(timeout=30000)
web=os.environ['FSM_WEB_ORIGIN'];back=os.environ['FSM_BACKOFFICE_ORIGIN'];tenant=os.environ['FSM_TEST_TENANT'];owner=os.environ['FSM_TEST_EMAIL'];pwd=os.environ['FSM_TEST_PASSWORD'];container=os.environ['FSM_TEST_MAIL_CONTAINER']
assert all(urlparse(site).hostname in ('127.0.0.1','localhost','::1') for site in [web,back])
source_owner=owner;tenant=str(uuid4());owner='support-'+uuid4().hex+'@fieldwork.test';case_identity=str(uuid4());operator=str(uuid4());mail=operator+'@fieldwork.test';case='Browser support '+uuid4().hex[:7];phone='+15550101337'
def sql(query,**params):
    opts=['docker','exec','-i',container,'psql','-XAtq','-U','postgres','-v','ON_ERROR_STOP=1']
    for k,v in dict(tenant=tenant,owner=owner,operator=operator,mail=mail,**params).items():opts+=['-v',k+'='+v]
    return subprocess.check_output(opts,input=query,text=True).strip()
sql("""INSERT INTO tenants(id,display_name,country,currency) VALUES(:'tenant','Support desk browser account','US','USD');
INSERT INTO subscriptions(tenant_id,plan,included_seats,extra_seats,state,commitment,valid_during,regular_monthly_equivalent) VALUES(:'tenant','Plus',5,0,'paid','month_to_month',tstzrange(now()-interval '1 day',null,'[)'),44500);
INSERT INTO identities(id,email,password_hash) SELECT :'identity',:'owner',password_hash FROM identities WHERE email=:'source';
INSERT INTO members(tenant_id,identity_id,role_key,display_name,state) VALUES(:'tenant',:'identity','owner','Support owner','active');
INSERT INTO identities(id,email,password_hash) SELECT :'operator',:'mail',password_hash FROM identities WHERE email=:'owner';
INSERT INTO fsm.support_operators(identity_id,display_name,queues) VALUES(:'operator','Desk operator',ARRAY['standard']);
INSERT INTO payment_gateways(tenant_id,provider,country,credential_ref,merchant_ref,enabled) SELECT :'tenant','stripe_connect','US','simulator:wallet','acct_browser',true WHERE NOT EXISTS(SELECT FROM payment_gateways WHERE tenant_id=:'tenant' AND enabled);""",source=source_owner,identity=case_identity)
def signin(p):
    p.set_default_navigation_timeout(120000)
    p.goto(web+'/login');p.get_by_label('Workspace ID').fill(tenant);p.get_by_label('Email',exact=True).fill(owner);p.get_by_label('Password',exact=True).fill(pwd);p.get_by_role('button',name='Sign in',exact=True).click()
def otp(destination=phone):
    body=sql("""SELECT b.body FROM security_sms_mailbox b JOIN auth_challenges h ON(h.tenant_id,h.id)=(b.tenant_id,b.id) WHERE b.tenant_id=:'tenant' AND b.recipient=:'phone' AND h.consumed_at IS NULL ORDER BY h.expires_at DESC LIMIT 1;""",phone=destination)
    return re.search(r'\d{6}',body).group(0)
def check_account_access(page):
    page.wait_for_url('**/today')
    page.locator('[data-office-tools]:visible').click()
    dialog = page.get_by_role('dialog')
    expect(dialog.get_by_role('link', name='Account security')).to_be_visible()
    dialog.get_by_role('button', name='Close', exact=True).click()

with sync_playwright() as pw:
    b=pw.chromium.launch(executable_path=os.getenv('FSM_CHROMIUM'));cust=b.new_context(viewport={'width':1260,'height':900});page=cust.new_page();signin(page);page.locator('[data-office-tools]:visible').click();page.get_by_role('link',name='Support and onboarding').click()
    page.get_by_text('Help resources',exact=True).click();page.get_by_role('link',name='Customer records',exact=True).click();expect(page.get_by_role('heading',name='Find and update a customer')).to_be_visible()
    video=page.locator('video');expect(video).to_be_visible();assert page.request.get(web+'/help/client-directory.mp4').ok
    page.locator('[data-office-tools]:visible').click();page.get_by_role('link',name='Support and onboarding').last.click()
    page.get_by_label('Case summary').fill(case);page.get_by_role('button',name='Open case').click();expect(page.get_by_role('heading',name=case)).to_be_visible()
    agent=b.new_context(viewport={'width':390,'height':844}).new_page();agent.set_default_navigation_timeout(120000);agent.goto(back+'/support');agent.get_by_label('Operator email').fill(mail);agent.get_by_label('Password',exact=True).fill(pwd);agent.get_by_role('button',name='Sign in to support').click()
    agent.get_by_role('button',name='Claim next case').click();expect(agent.get_by_role('heading',name=case)).to_be_visible();expect(agent.get_by_role('button',name='Open read-only preview')).to_have_count(0)
    sql("""INSERT INTO support_cases(tenant_id,requester_id,channel,queue,summary,status,assigned_specialist,created_at)
        SELECT m.tenant_id,m.id,'chat','standard','Newer archive '||n,'closed',:'operator',clock_timestamp()
        FROM members m CROSS JOIN generate_series(1,52) n
        WHERE m.tenant_id=:'tenant' AND m.identity_id=:'identity'""",identity=case_identity)
    agent.get_by_role('button',name='Refresh cases').click()
    older=agent.get_by_role('button',name='Load older cases')
    expect(older).to_be_visible()
    active_case=agent.get_by_role('button',name='Support desk browser account · '+case,exact=True)
    expect(active_case).to_have_count(0)
    older.click()
    expect(active_case).to_be_visible()
    active_case.click()
    expect(agent.get_by_role('heading',name=case)).to_be_visible()
    page.get_by_role('button',name='Refresh case').click();page.get_by_role('button',name='Approve specialist access').click();expect(page.get_by_text(re.compile('Approved · preview.account'))).to_be_visible()
    agent.get_by_role('button',name='Refresh cases').click();agent.get_by_role('button',name='Open read-only preview').click();agent.get_by_role('button',name='preview.account').click();expect(agent.get_by_text(re.compile('name .*timezone .*currency'))).to_be_visible()
    page.get_by_role('button',name='Revoke access').click();expect(page.get_by_text(re.compile('Revoked · preview.account'))).to_be_visible();agent.get_by_role('button',name='preview.account').click();expect(agent.get_by_text('Current case consent does not allow this action.')).to_be_visible()
    agent.get_by_label('Reply',exact=True).fill('Case was reviewed.');agent.get_by_role('button',name='Send reply').click();page.get_by_role('button',name='Refresh case').click();expect(page.get_by_text(re.compile('specialist · Case was reviewed.'))).to_be_visible()
    page.locator('[data-office-tools]:visible').click();page.get_by_role('link',name='Account security').click();page.get_by_label('Owner phone').fill(phone);page.get_by_label('Current password').fill(pwd);page.get_by_role('button',name='Send enrollment code').click()
    verify=page.get_by_label('Verification code',exact=True);expect(verify).to_be_visible();verify.fill(otp());page.get_by_role('button',name='Confirm verification').click();expect(page.get_by_text('Verified phone •••1337')).to_be_visible()
    page.get_by_label('New payout schedule').select_option('weekly');page.get_by_role('button',name='Verify schedule change').click();expect(verify).to_be_visible();verify.fill(otp());page.get_by_role('button',name='Confirm verification').click();expect(page.get_by_text('Payout schedule · weekly')).to_be_visible()
    page.locator('[data-office-tools]:visible').click();page.get_by_role('button',name='Sign out').click();signin(page);code=page.get_by_label(re.compile('SMS code sent'));expect(code).to_be_visible();code.fill(otp());page.get_by_label('Remember this device for 30 days').check();page.get_by_role('button',name='Verify code').click();check_account_access(page)
    page.locator('[data-office-tools]:visible').click();page.get_by_role('button',name='Sign out').click();signin(page);check_account_access(page)
    page.goto(web+'/settings/security')
    page.get_by_label('Current password').fill(pwd)
    revised='+15550102428'
    page.get_by_label('Replacement phone with country code').fill(revised)
    page.get_by_role('button',name='Verify current phone to replace it').click()
    current=page.get_by_label('Code from current phone')
    expect(current).to_be_visible()
    current.fill(otp())
    page.get_by_role('button',name='Confirm verification').click()
    replacement=page.get_by_label('Code from replacement phone')
    expect(replacement).to_be_visible()
    replacement.fill(otp(revised))
    page.get_by_role('button',name='Confirm verification').click()
    expect(page.get_by_role('link',name='Sign in again with your replacement phone')).to_be_visible()
    backup=page.get_by_label('Phone recovery code').locator('code').inner_text()
    fresh=b.new_context(viewport={'width':390,'height':844}).new_page()
    fresh.goto(web+'/login')
    fresh.get_by_role('link',name='Recover your verification phone').click()
    for label, value in [('Workspace ID',tenant),('Email',owner),('Current password',pwd),
                         ('Saved recovery code',backup),('Replacement phone with country code','+15550103539')]:
        fresh.get_by_label(label,exact=True).fill(value)
    fresh.get_by_role('button',name='Verify replacement phone').click()
    recovered=fresh.get_by_label('Code from replacement phone')
    expect(recovered).to_be_visible()
    recovered.fill(otp('+15550103539'))
    fresh.get_by_role('button',name='Confirm replacement phone').click()
    expect(fresh.get_by_role('heading',name='Save your new recovery code')).to_be_visible()
    assert fresh.locator('code').inner_text()!=backup
    fresh.get_by_role('link',name='Sign in with the replacement phone').click()
    signin(fresh)
    renewed=fresh.get_by_label(re.compile('SMS code sent'))
    expect(renewed).to_be_visible()
    renewed.fill(otp('+15550103539'))
    fresh.get_by_role('button',name='Verify code').click()
    check_account_access(fresh)
    assert agent.evaluate('document.documentElement.scrollWidth <= window.innerWidth')
    b.close()
print('Operator assignment, bounded consent, client revocation, live case chat and owner SMS flows passed.')
