"""Customer-received appointment and survey URLs come from a local delivery sandbox."""
import datetime
import json
import os
import re
import subprocess
import time
import urllib.request
from urllib.parse import urlparse
from uuid import UUID, uuid4

from playwright.sync_api import expect, sync_playwright

api, web, portal = [os.environ[k].rstrip('/') for k in ('FSM_API_ORIGIN','FSM_WEB_ORIGIN','FSM_PORTAL_ORIGIN')]
assert all(urlparse(u).hostname in ('127.0.0.1', 'localhost', '::1') for u in (api, web, portal))
tenant, email, password = [os.environ[k] for k in ('FSM_TEST_TENANT','FSM_TEST_EMAIL','FSM_TEST_PASSWORD')]
def post(path,data,token=None):
    headers={'Content-Type':'application/json'}
    if token: headers['Authorization']='Bearer '+token
    return json.load(urllib.request.urlopen(urllib.request.Request(api+path,headers=headers,data=json.dumps(data).encode()),timeout=40))
staff=post('/v1/session/login',{'tenantId':tenant,'email':email,'password':password})['accessToken']
def gql(query,vars=None):
    out=post('/api/graphql/2026-11-01',{'query':query,'variables':vars or {}},staff)
    assert not out.get('errors'),out.get('errors')
    return out['data']
def received_link(job,kind):
    assert str(UUID(job))==job and str(UUID(tenant))==tenant
    assert kind in ('booking','followup')
    sql=f"SELECT m.body FROM service_notice_sim_mailbox m JOIN service_notice_deliveries d USING(tenant_id,id) WHERE m.tenant_id='{tenant}' AND d.job_id='{job}' AND d.purpose='{kind}' AND m.channel='email' AND m.recipient='avery@example.test' ORDER BY m.received_at DESC LIMIT 1"
    deadline=time.monotonic()+80
    while time.monotonic()<deadline:
        text=subprocess.check_output(['docker','exec',os.environ['FSM_TEST_MAIL_CONTAINER'],'psql','-XAt','-U','postgres','-c',sql],text=True)
        link=re.search(r'https?://[^\s]+/(?:appointment|feedback)/[a-f0-9]{64}',text)
        if link: 
            assert link.group().startswith(portal+'/')
            return link.group()
        time.sleep(.7)
    raise AssertionError('Message was not delivered to the local receiver.')
client=gql('{clientDirectory(search:"Avery Morgan",limit:5){id}}')['clientDirectory'][0]['id']
prop=gql('query($id:ID!){clientDetail(clientId:$id){properties{id}}}',{'id':client})['clientDetail']['properties'][0]['id']
day=(datetime.date.today()+datetime.timedelta(days=8)).isoformat()
job=gql('mutation($i:CreateJobInput!){createJob(input:$i){id version visits{scheduleItemId}}}',{'i':{'requestId':str(uuid4()),'clientId':client,'kind':'one_off','title':'Fruit tree pruning '+uuid4().hex[:7],'propertyId':prop,'visits':[{'day':day,'durationMinutes':60}]}})['createJob']
item=job['visits'][0]['scheduleItemId']
expect.set_options(timeout=85000)
with sync_playwright() as p:
    browser=p.chromium.launch(executable_path=os.getenv('FSM_CHROMIUM'))
    page=browser.new_page(viewport={'width':1280,'height':860})
    page.set_default_navigation_timeout(160000);page.set_default_timeout(85000)
    page.goto(web+'/login',wait_until='domcontentloaded')
    page.get_by_label('Workspace ID').fill(tenant);page.get_by_label('Email',exact=True).fill(email);page.get_by_label('Password').fill(password)
    page.get_by_role('button',name='Sign in',exact=True).click();page.wait_for_url('**/clients')
    page.goto(web+'/settings/reminders',wait_until='domcontentloaded')
    page.get_by_label('Company reply email').fill('dispatch@example.test')
    page.get_by_label('Hide Client Hub links in appointment messages').uncheck()
    expect(page.get_by_label('Company reply email')).to_have_value('dispatch@example.test')
    with page.expect_request(lambda r:r.url.endswith('/api/staff/graphql') and 'setAppointmentLinkVisibility' in (r.post_data or '')) as action:
        page.get_by_role('button',name='Save communication settings').click()
    assert action.value.post_data_json['variables']['input']['companyEmail']=='dispatch@example.test'
    expect(page.get_by_role('status')).to_contain_text('saved')
    page.goto(web+'/schedule/'+item+'/notices',wait_until='domcontentloaded')
    page.wait_for_function("document.querySelector('select[aria-label=\"Appointment message type\"]') || document.querySelector('section.card [role=status]')?.textContent.trim()",timeout=25000)
    assert page.locator('select[aria-label="Appointment message type"]').count(),page.get_by_role('status').all_inner_texts()
    assert gql('query($id:ID!){serviceNoticeAppointment(scheduleId:$id)}',{'id':item})['serviceNoticeAppointment']['kind']=='visit'
    page.get_by_role('combobox',name='Appointment message type').select_option('booking');page.get_by_role('combobox',name='Delivery channel').select_option('email')
    page.get_by_label('Custom message (optional)').fill('Hello {{contact_name}}, your pruning appointment is scheduled.')
    page.get_by_role('button',name='Preview message').click()
    expect(page.get_by_text('avery@example.test',exact=True)).to_be_visible()
    page.get_by_role('button',name='Send message',exact=True).click();expect(page.get_by_role('status')).to_contain_text('queued')
    customer=browser.new_page(viewport={'width':390,'height':844});customer.set_default_navigation_timeout(160000);customer.set_default_timeout(85000)
    customer.goto(received_link(job['id'],'booking'),wait_until='domcontentloaded')
    customer.get_by_role('button',name='Confirm appointment').click();expect(customer.get_by_role('status')).to_contain_text('confirmed')
    gql('mutation($i:JobStatusInput!){setJobStatus(input:$i){status}}',{'i':{'requestId':str(uuid4()),'jobId':job['id'],'expectedVersion':job['version'],'status':'closed','cancelOpenVisits':True}})
    page.goto(web+'/jobs/'+job['id']+'/follow-up',wait_until='domcontentloaded')
    page.get_by_label('Include satisfaction survey').check();page.get_by_role('button',name='Send follow-up').click();expect(page.get_by_role('status')).to_contain_text('queued')
    customer.goto(received_link(job['id'],'followup'),wait_until='domcontentloaded')
    customer.get_by_role('radio',name='10',exact=True).check();customer.get_by_label('Comments (optional)').fill('Professional and on time.')
    customer.get_by_role('button',name='Send feedback').click();expect(customer.get_by_role('status')).to_contain_text('Thank you')
    page.goto(web+'/clients/'+client+'/contacts',wait_until='domcontentloaded');expect(page.get_by_role('checkbox',name='Reminder',exact=True)).to_be_visible()
    reminder=page.get_by_role('checkbox',name='Reminder',exact=True);expect(reminder).to_be_checked();reminder.click();expect(page.get_by_role('status')).to_contain_text('saved');expect(reminder).not_to_be_checked()
    browser.close()
print('Verified message settings, staff preview/send and customer appointment confirmation and survey feedback.')
