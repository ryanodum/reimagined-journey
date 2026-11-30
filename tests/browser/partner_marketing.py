"""Exercise the installed partner rules and a NiceJob-style website using the actual public embed."""
import os, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse
from uuid import uuid4
from playwright.sync_api import sync_playwright, expect

web = os.environ['FSM_WEB_ORIGIN'].rstrip('/')
assert urlparse(web).hostname in ('127.0.0.1','localhost')
snippet=''
class Site(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200);self.send_header('content-type','text/html; charset=utf-8');self.end_headers()
        self.wfile.write(('<!doctype html><title>Garden service request</title><form data-fieldwork-nicejob onsubmit="event.preventDefault()"><label>Name<input required name="name"></label><label>Email<input required type="email" name="email"></label><label>Message<textarea required name="message"></textarea></label><button>Request service</button></form>'+snippet).encode())
    def log_message(self,*a): pass
host=ThreadingHTTPServer(('127.0.0.1',0),Site);threading.Thread(target=host.serve_forever,daemon=True).start()
origin='http://127.0.0.1:'+str(host.server_port); caption='New landscaping inquiry '+uuid4().hex[:8]
try:
 with sync_playwright() as p:
    b=p.chromium.launch(executable_path=os.getenv('FSM_CHROMIUM'))
    page=b.new_page(viewport={'width':1280,'height':900});page.set_default_timeout(60000)
    page.goto(web+'/login');page.get_by_label('Workspace ID').fill(os.environ['FSM_TEST_TENANT'])
    page.get_by_label('Email',exact=True).fill(os.environ['FSM_TEST_EMAIL']);page.get_by_label('Password',exact=True).fill(os.environ['FSM_TEST_PASSWORD']);page.get_by_role('button',name='Sign in',exact=True).click();page.wait_for_url('**/clients')
    def connect(name):
        page.goto(web+'/marketplace');page.get_by_role('link',name='Configure '+name,exact=True).click()
        page.wait_for_url('**/integrations/**');page.get_by_role('heading',name=name,exact=True,level=1).wait_for(timeout=45000)
        if page.get_by_role('button',name='Disconnect',exact=True).count():
            page.get_by_role('button',name='Disconnect',exact=True).click()
        page.get_by_label('Connection service').select_option('simulator');page.get_by_role('button',name='Review connection').click()
        page.get_by_role('button',name='Authorize connection').click()
    for name in ('SendJim','NiceJob Reviews and Referrals'):
        connect(name);page.get_by_role('heading',name='Partner delivery rules').wait_for()
        if name=='SendJim':
            page.get_by_label('Partner action').select_option('neighbor_mail');page.get_by_label('SendJim mailing template').fill('Spring postcard');page.get_by_label('Neighbors per mailing').fill('3')
        else: page.get_by_label('Campaign ID',exact=False).fill('returning-customers')
        page.get_by_role('button',name='Save delivery rule').click();expect(page.get_by_role('heading',name='Saved rules')).to_be_visible()
    connect('NiceJob Sites');page.get_by_label('NiceJob site origin').fill(origin);page.get_by_role('button',name='Save site connection').click()
    expect(page.get_by_label('Site embed code')).to_be_visible();snippet=page.get_by_label('Site embed code').input_value()
    assert 'script defer src="http://127.0.0.1:' in snippet
    visitor=b.new_page(viewport={'width':390,'height':844});visitor.goto(origin+'/?utm_campaign=spring');visitor.get_by_label('Name').fill('Garden visitor');visitor.get_by_label('Email').fill(uuid4().hex+'@example.test');visitor.get_by_label('Message').fill(caption)
    with visitor.expect_response(lambda r:'/nicejob/forms/' in r.url and r.request.method=='POST') as receipt: visitor.get_by_role('button',name='Request service').click()
    assert receipt.value.status==202
    page.get_by_role('link',name='Review incoming requests').click();expect(page.get_by_text(caption,exact=False).first).to_be_visible(timeout=45000)
    b.close()
finally:
 host.shutdown();host.server_close()
print('Three partner installations, saved mail/review rules and embedded website request passed.')
