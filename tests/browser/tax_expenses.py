"""Exercise named tax configuration and filtered expense CSV on the staff website."""
from staff_transport import staff_bytes

import csv
import io
import json
import os
from datetime import date
from uuid import uuid4
from urllib.request import Request, urlopen
from urllib.parse import urlparse
from playwright.sync_api import expect, sync_playwright

api, web = [os.environ[k].rstrip('/') for k in ('FSM_API_ORIGIN','FSM_WEB_ORIGIN')]
assert all(urlparse(url).hostname in ('127.0.0.1','localhost','::1') for url in [api,web])
tenant, email, password = [os.environ[k] for k in ('FSM_TEST_TENANT','FSM_TEST_EMAIL','FSM_TEST_PASSWORD')]

def post(path, data, token=None):
    headers={'content-type':'application/json'}
    if token:
        headers['authorization']='Bearer '+token
    with urlopen(Request(api+path, json.dumps(data).encode(), headers)) as response:
        return json.load(response)

token=post('/v1/session/login',{'tenantId':tenant,'email':email,'password':password})['accessToken']
def gql(query, variables=None):
    result=post('/api/graphql/2026-11-01',{'query':query,'variables':variables or {}},token)
    assert not result.get('errors'), result.get('errors')
    return result['data']

customer=gql('{clientDirectory(search:"Avery Morgan",limit:5){id}}')['clientDirectory'][0]['id']
prop=gql('query($id:ID!){clientDetail(clientId:$id){properties{id}}}',{'id':customer})['clientDetail']['properties'][0]['id']
today=date.today().isoformat()
suffix=uuid4().hex[:8]
job=gql('mutation($i:CreateJobInput!){createJob(input:$i){id}}',{'i':{
  'requestId':str(uuid4()),'clientId':customer,'propertyId':prop,'kind':'one_off','title':'Valve inspection '+suffix,
  'visits':[{'day':today,'durationMinutes':30}]}})['createJob']['id']
category=gql('mutation($i:WorkExpenseCategory!){saveExpenseCategory(input:$i)}',{'i':{
  'commandId':str(uuid4()),'code':'valve-'+suffix,'name':'Replacement valves'}})['saveExpenseCategory']['id']
member=gql('{viewer{memberId}}')['viewer']['memberId']
gql('mutation($i:WorkExpenseInput!){recordJobExpense(input:$i)}',{'i':{'commandId':str(uuid4()),'jobId':job,
  'workerId':member,'categoryId':category,'amountMinor':'2100','expenseOn':today,'title':'Pressure valve '+suffix,'reimbursable':False}})
with sync_playwright() as p:
    browser=p.chromium.launch(executable_path=os.getenv('FSM_CHROMIUM'))
    page=browser.new_page()
    page.set_default_timeout(90000)
    page.set_default_navigation_timeout(140000)
    expect.set_options(timeout=90000)
    page.goto(web+'/login',wait_until='domcontentloaded')
    page.get_by_label('Workspace ID').fill(tenant)
    page.get_by_label('Email',exact=True).fill(email)
    page.get_by_label('Password').fill(password)
    page.get_by_role('button',name='Sign in').click()
    page.wait_for_url('**/clients')
    page.goto(web+'/settings/taxes',wait_until='domcontentloaded')
    for label,rate in [('Municipal '+suffix,'1.25'),('State '+suffix,'5.5')]:
        area=page.locator('form').filter(has=page.get_by_role('heading',name='New tax rate'))
        area.get_by_label('Name',exact=True).fill(label)
        area.get_by_label('Jurisdiction').fill('US-MA')
        area.get_by_label('Rate (%)').fill(rate)
        area.get_by_label('Effective on').fill('2025-01-01')
        area.get_by_role('button',name='Create tax rate').click()
        expect(page.get_by_role('cell',name=label,exact=True)).to_be_visible()
    group=page.locator('form').filter(has=page.get_by_role('heading',name='New tax group'))
    group.get_by_label('Group name').fill('Combined '+suffix)
    group.get_by_label('Region').fill('US-MA')
    group.get_by_label('Municipal '+suffix).check()
    group.get_by_label('State '+suffix).check()
    group.get_by_role('button',name='Create tax group').click()
    row=page.get_by_role('row').filter(has=page.get_by_role('cell',name='Combined '+suffix,exact=True))
    row.get_by_role('button',name='Set default').click()
    expect(row.get_by_role('cell',name='Default',exact=True)).to_be_visible()
    invoice=gql('mutation($i:FinancialIssue!){issueFinancialInvoice(input:$i)}',{'i':{
      'commandId':str(uuid4()),'clientId':customer,'propertyId':prop,'issuedOn':today,'dueOn':today,'currency':'USD',
      'lines':[{'description':'Taxed fixture','quantity':'1','unitPriceMinor':'10000','taxable':True}]}})['issueFinancialInvoice']
    assert invoice['totalMinor']=='10675'
    page.goto(web+'/invoices/'+invoice['id']+'/tax',wait_until='domcontentloaded')
    expect(page.get_by_role('cell',name='Municipal '+suffix,exact=True)).to_be_visible()
    expect(page.get_by_text('Total tax $6.75',exact=True)).to_be_visible()
    page.goto(web+'/reports/expenses',wait_until='domcontentloaded')
    expect(page.get_by_role('heading',name='Reports',exact=True)).to_be_visible()
    expect(page.get_by_role('group',name='Expense filters')).to_be_visible()
    page.get_by_label('Job',exact=True).select_option(job)
    page.get_by_label('Worker',exact=True).select_option(member)
    page.get_by_label('Accounting code',exact=True).select_option('WF-E-valve-'+suffix)
    page.get_by_role('button',name='Apply filters').click()
    expect(page.get_by_role('cell',name='Pressure valve '+suffix,exact=True)).to_be_visible()
    page.get_by_role('button',name='Email selected columns').click()
    link=page.get_by_role('link',name='Download CSV')
    expect(link).to_be_visible()
    content=staff_bytes(page,link.get_attribute('href'))
    rows=list(csv.DictReader(io.StringIO(content.decode('utf-8-sig'))))
    assert len(rows)==1 and rows[0]['label']=='Pressure valve '+suffix and rows[0]['accountingCode']=='WF-E-valve-'+suffix
    browser.close()
