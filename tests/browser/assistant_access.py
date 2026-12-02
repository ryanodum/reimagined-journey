"""Exercise public OAuth consent, explicit scope, staff assistant and field support through actual browser screens."""
from base64 import urlsafe_b64encode
from hashlib import sha256
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
import json,os,secrets,subprocess,threading
from urllib.parse import urlencode,urlparse,parse_qs
from urllib.request import Request,urlopen
from uuid import uuid4
from playwright.sync_api import sync_playwright,expect
api,web=(os.environ[k].rstrip('/') for k in ['FSM_API_ORIGIN','FSM_WEB_ORIGIN'])
tenant,email,password=(os.environ[k] for k in ['FSM_TEST_TENANT','FSM_TEST_EMAIL','FSM_TEST_PASSWORD'])
assert all(urlparse(x).hostname in ('127.0.0.1','localhost','::1') for x in (api,web))
expect.set_options(timeout=20000)
field=str(uuid4());field_ident=str(uuid4());field_email=field_ident+'@example.test'
subprocess.run(['docker','exec','-i',os.environ['FSM_TEST_MAIL_CONTAINER'],'psql','-X','-q','-U','postgres','-v','ON_ERROR_STOP=1','-v','t='+tenant,'-v','owner='+email,'-v','m='+field,'-v','i='+field_ident,'-v','mail='+field_email],input="""INSERT INTO identities(id,email,password_hash) SELECT :'i',:'mail',password_hash FROM identities WHERE email=:'owner'; INSERT INTO members(tenant_id,id,identity_id,role_key,display_name,state) VALUES(:'t',:'m',:'i','field_crew','AI browser crew','active');""",text=True,check=True,capture_output=True)
def post(path,data,token=None):
    h={'content-type':'application/json'}
    if token: h['authorization']='Bearer '+token
    with urlopen(Request(api+path,data=json.dumps(data).encode(),headers=h),timeout=30) as r: return json.load(r)
class ReturnHandler(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200);self.end_headers();self.wfile.write(b'Application authorization returned.')
    def log_message(self,*args): pass
server=ThreadingHTTPServer(('127.0.0.1',0),ReturnHandler);thread=threading.Thread(target=server.serve_forever,daemon=True);thread.start()
callback='http://127.0.0.1:'+str(server.server_port)+'/callback'
def signin(page,mail):
    page.get_by_label('Workspace ID',exact=True).fill(tenant);page.get_by_label('Email',exact=True).fill(mail);page.get_by_label('Password',exact=True).fill(password);page.get_by_role('button',name='Sign in').click()
try:
    with sync_playwright() as p:
        browser=p.chromium.launch(executable_path=os.environ.get('FSM_CHROMIUM'))
        owner=browser.new_context(viewport={'width':1280,'height':860});page=owner.new_page();page.set_default_navigation_timeout(120000);page.set_default_timeout(120000);page.goto(web+'/login');signin(page,email)
        page.locator('[data-office-tools]:visible').click();page.get_by_role('link',name='Assistant',exact=True).click();page.get_by_label('Workspace',exact=True).select_option('Business assistant');page.get_by_label('Records',exact=True).select_option('clients');page.get_by_label('Question',exact=True).fill('List customers matching this filter.');page.get_by_role('button',name='Send question').click()
        expect(page.get_by_text('List customers matching this filter.',exact=True)).to_be_visible()
        page.locator('[data-office-tools]:visible').click();page.get_by_role('link',name='Developer applications').click();app_name='Browser assistant '+str(uuid4())[:8];page.get_by_label('Application name').fill(app_name);page.get_by_label('Slug',exact=True).fill('browser-'+str(uuid4()));page.get_by_label('Redirect URI').fill(callback);page.get_by_role('button',name='Register app').click()
        item=page.locator('details').filter(has_text=app_name);item.locator('summary').click();app_id=item.locator('code').inner_text()
        page.get_by_role('link',name='Open GraphiQL sandbox').click();page.get_by_role('button',name='Open sandbox session').click()
        expect(page.get_by_role('button',name='Renew sandbox session')).to_be_visible(timeout=45000)
        runner=page.locator('button[aria-label*="Execute"],button[title*="Execute"],button[aria-label="Run operation"]').first
        with page.expect_response(lambda r: r.url.endswith('/api/developer/sandbox') and r.request.method=='POST',timeout=45000) as operation:
            runner.click(timeout=45000)
        assert [row['label'] for row in operation.value.json()['data']['search']]==['Sample service company']
        verifier=secrets.token_urlsafe(48);challenge=urlsafe_b64encode(sha256(verifier.encode()).digest()).decode().rstrip('=');state=secrets.token_urlsafe(24)
        auth=api+'/oauth/authorize?'+urlencode(dict(response_type='code',client_id=app_id,redirect_uri=callback,scope='search_clients',state=state,code_challenge=challenge,code_challenge_method='S256'))
        consent=browser.new_context(viewport={'width':390,'height':844}).new_page();consent.goto(auth);signin(consent,email)
        expect(consent.get_by_role('heading',name='Authorize application')).to_be_visible();expect(consent.get_by_text('search_clients',exact=True)).to_be_visible();expect(consent.get_by_text('create_quote',exact=True)).to_have_count(0)
        assert consent.evaluate('document.documentElement.scrollWidth <= window.innerWidth')
        consent.get_by_role('button',name='Authorize application').click();consent.wait_for_url(callback+'?**');params=parse_qs(urlparse(consent.url).query);assert params['state']==[state]
        pair=post('/oauth/token',dict(grant_type='authorization_code',client_id=app_id,redirect_uri=callback,code=params['code'][0],code_verifier=verifier))
        assert [r['name'] for r in post('/mcp',dict(jsonrpc='2.0',id=1,method='tools/list'),pair['access_token'])['result']['tools']]==['search_clients']
        crew=browser.new_context(viewport={'width':390,'height':844}).new_page();crew.goto(web+'/login');signin(crew,field_email);crew.locator('[data-office-tools]:visible').click();crew.get_by_role('link',name='Assistant',exact=True).click()
        expect(crew.get_by_role('heading',name='Product support')).to_be_visible();expect(crew.get_by_role('option',name='Business assistant')).to_have_count(0)
        crew.get_by_label('Question',exact=True).fill('Where is the schedule?');crew.get_by_role('button',name='Send question').click()
        expect(crew.get_by_text('Schedule help',exact=False).last).to_be_visible();assert crew.evaluate('document.documentElement.scrollWidth <= window.innerWidth')
        browser.close()
finally:
    server.shutdown();server.server_close()
print('Assistant role, limited OAuth consent and MCP tool discovery passed.')
