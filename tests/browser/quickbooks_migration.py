"""An installed legacy connection opts in through the signed-in accounting screen."""
import json
import os
import subprocess
from urllib.request import Request, urlopen
from urllib.parse import urlparse
from uuid import UUID
from playwright.sync_api import expect, sync_playwright

web,api = [os.environ[k].rstrip('/') for k in ('FSM_WEB_ORIGIN','FSM_API_ORIGIN')]
assert all(urlparse(url).hostname in ('127.0.0.1','localhost','::1') for url in (web,api))
tenant=str(UUID(os.environ['FSM_TEST_TENANT']))
email,password=[os.environ[k] for k in ('FSM_TEST_EMAIL','FSM_TEST_PASSWORD')]

def post(path,data,token=None):
    headers={'content-type':'application/json'}
    if token:
        headers['authorization']='Bearer '+token
    with urlopen(Request(api+path,json.dumps(data).encode(),headers)) as response:
        return json.load(response)

token=post('/v1/session/login',{'tenantId':tenant,'email':email,'password':password})['accessToken']
def graph(query,variables=None):
    result=post('/api/graphql/2026-11-01',{'query':query,'variables':variables or {}},token)
    assert not result.get('errors'), result.get('errors')
    return next(iter(result['data'].values()))

challenge=graph('mutation{connectQuickBooks(mode:"simulator")}')
consent=graph('mutation($s:String!){authorizeAccountingSimulator(state:$s)}',{'s':challenge['state']})
connection=graph('mutation($i:AccountingFinishInput!){completeAccountingConnection(input:$i)}',
                 {'i':{**consent,'syncOn':'creation'}})
key=str(UUID(connection['id']))
# Only the fixture administrator can install a legacy profile. Customer UI creates current connections.
subprocess.run(['docker','exec','-i',os.environ['FSM_TEST_MAIL_CONTAINER'],'psql','-X','-q','-U','postgres',
                '-v','ON_ERROR_STOP=1','-v','tenant='+tenant,'-v','conn='+key],
               input="UPDATE accounting_connections SET profile='legacy' WHERE tenant_id=:'tenant' AND id=:'conn';",
               text=True,check=True)
with sync_playwright() as p:
    browser=p.chromium.launch(executable_path=os.getenv('FSM_CHROMIUM'))
    page=browser.new_page()
    expect.set_options(timeout=90000)
    page.goto(web+'/login',wait_until='domcontentloaded')
    page.get_by_label('Workspace ID').fill(tenant)
    page.get_by_label('Email',exact=True).fill(email)
    page.get_by_label('Password').fill(password)
    page.get_by_role('button',name='Sign in').click()
    page.wait_for_url('**/clients',timeout=120000)
    page.goto(web+'/settings/accounting',wait_until='domcontentloaded')
    page.get_by_role('link',name='Review QuickBooks migration').click(timeout=90000)
    page.get_by_role('button',name='Switch to current sync').click(timeout=90000)
    expect(page.get_by_text('Current sync is active. Existing records and mappings were retained.')).to_be_visible()
    installed=graph('{accountingWorkspace}')['connections']
    assert any(c['id']==key and c['profile']=='current' and c['legacyMigratedAt'] for c in installed)
    browser.close()
