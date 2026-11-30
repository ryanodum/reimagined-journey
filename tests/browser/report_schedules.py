"""Drive Report Scheduler and verify the CSV received by the local email transport."""
from datetime import datetime,timedelta,timezone
import os,subprocess,time
from uuid import uuid4
from playwright.sync_api import expect,sync_playwright
tenant=os.environ['FSM_TEST_TENANT']
def sql(statement):
    return subprocess.run(['docker','exec','-i',os.environ['FSM_TEST_MAIL_CONTAINER'],'psql','-XqtA','-U','postgres','-v','ON_ERROR_STOP=1','-v','t='+tenant],input=statement,text=True,capture_output=True,check=True).stdout.strip()
def clock(day):
    sql("INSERT INTO retention_sim_clock(tenant_id,as_of) VALUES(:'t','"+day+"') ON CONFLICT(tenant_id) DO UPDATE SET as_of=EXCLUDED.as_of;")
now=datetime.now(timezone.utc).replace(hour=12,minute=0,second=0,microsecond=0)
clock(now.isoformat())
with sync_playwright() as pw:
    browser=pw.chromium.launch(executable_path=os.environ.get('FSM_CHROMIUM'))
    page=browser.new_page(viewport={'width':1400,'height':850});expect.set_options(timeout=30000)
    origin=os.environ['FSM_WEB_ORIGIN'];page.goto(origin+'/login')
    for label,key in [('Workspace ID','FSM_TEST_TENANT'),('Email','FSM_TEST_EMAIL'),('Password','FSM_TEST_PASSWORD')]:
        page.get_by_label(label,exact=True).fill(os.environ[key])
    button=lambda name:page.get_by_role('button',name=name,exact=True)
    button('Sign in').click();page.wait_for_url('**/clients')
    page.get_by_role('link',name='Reports',exact=True).click();page.get_by_role('link',name='Scheduled emails').click()
    button('Connect scheduler').click();expect(page.get_by_text('Scheduler connected.',exact=True)).to_be_visible()
    suffix=uuid4().hex[:6];name='Accountant '+suffix;email=suffix+'@example.test'
    page.get_by_label('Recipient name',exact=True).fill(name);page.get_by_label('Recipient email',exact=True).fill(email);button('Authorize email recipient').click()
    expect(page.get_by_text('External recipient authorized.')).to_be_visible()
    page.get_by_role('navigation').get_by_role('link',name='Clients',exact=True).last.click()
    page.get_by_text('Schedule this report by email',exact=True).click()
    page.get_by_label('Schedule name').fill('Customer summary '+suffix);page.get_by_label('Frequency').select_option('daily')
    page.get_by_label('Delivery time').fill('12:01');page.get_by_label('Time zone').fill('UTC');page.get_by_role('checkbox',name=name+' · '+email).check()
    button('Save email schedule').click();expect(page.get_by_text('Report delivery scheduled.',exact=True)).to_be_visible()
    clock((now+timedelta(minutes=2)).isoformat())
    until=time.monotonic()+60
    while time.monotonic()<until:
        result=sql("SELECT convert_from(f.body,'UTF8') FROM report_mailbox b JOIN report_export_files f ON(f.tenant_id,f.id)=(b.tenant_id,b.export_id) WHERE b.tenant_id=:'t' AND b.recipient='"+email+"';")
        if 'Avery Morgan' in result:break
        time.sleep(.35)
    else:raise AssertionError('The running worker did not deliver the saved scheduled client CSV.')
    page.get_by_role('link',name='Scheduled emails').click();expect(page.get_by_role('heading',name='Customer summary '+suffix)).to_be_visible();button('Pause Customer summary '+suffix).click()
    expect(page.get_by_text('Report schedule paused.')).to_be_visible();button('Revoke '+name).click();expect(page.get_by_text('External delivery access revoked.')).to_be_visible()
    browser.close()
print('Scheduled and received a real worker-generated report through the local mail transport, then paused delivery and revoked the external recipient.')
