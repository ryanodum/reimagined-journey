"""Real Client Hub desktop and mobile approval flows against the disposable quote delivery rail."""
import json
import os
import re
import subprocess
import time
from urllib.parse import urlparse
from urllib.request import Request, urlopen
from uuid import uuid4
from playwright.sync_api import expect, sync_playwright

API = os.environ['FSM_API_ORIGIN'].rstrip('/')
PORTAL = os.environ['FSM_PORTAL_ORIGIN'].rstrip('/')
TENANT = os.environ['FSM_TEST_TENANT']
MAIL = os.environ['FSM_TEST_MAIL_CONTAINER']
assert re.fullmatch('[a-f0-9]{12,64}', MAIL)
assert subprocess.check_output(['docker','inspect','--format','{{index .Config.Labels "fsm.disposable.mode"}}',MAIL],
                               text=True).strip() == 'workspace'


def post(path, value, token=None):
    headers = {'content-type':'application/json'}
    if token:
        headers['authorization'] = 'Bearer ' + token
    request = Request(API + path, data=json.dumps(value).encode(), headers=headers)
    with urlopen(request, timeout=20) as response:
        return json.loads(response.read() or 'null')


def mailbox_link(delivery_id):
    deadline = time.monotonic() + 60
    statement = """SELECT m.body FROM quote_message_queue q JOIN quote_delivery_sim_mailbox m USING (tenant_id,id)
    WHERE q.tenant_id=:'tenant' AND q.delivery_id=:'delivery' AND q.reminder_id IS NULL;"""
    while time.monotonic() < deadline:
        mail = subprocess.run(['docker','exec','-i',MAIL,'psql','-XqAt','-v','ON_ERROR_STOP=1','-v',
                               'tenant='+TENANT,'-v','delivery='+delivery_id,'-U','postgres'],
                              input=statement,check=True,capture_output=True,text=True).stdout
        link = re.search(r'https?://[^\s]+#verify=[^\s]+',mail)
        if link:
            url = urlparse(link.group(0))
            assert PORTAL == url.scheme + '://' + url.netloc
            return link.group(0)
        time.sleep(.25)
    raise AssertionError('The local quote delivery worker did not deliver the message.')


def main():
    token = post('/v1/session/login',{'email':os.environ['FSM_TEST_EMAIL'],'password':os.environ['FSM_TEST_PASSWORD'],
                                    'tenantId':TENANT})['accessToken']
    def gql(query, variables):
        result = post('/api/graphql/2026-11-01',{'query':query,'variables':variables},token)
        assert not result.get('errors'), result.get('errors')
        return result['data']
    def mutate(name, typ, data, fields):
        query = 'mutation($input:' + typ + '!){' + name + '(input:$input){' + fields + '}}'
        return gql(query,{'input':data})[name]
    def send(quote):
        receipt = mutate('sendQuote','SendQuoteInput',{'commandId':str(uuid4()),'quoteId':quote['id'],
            'expectedRevision':quote['revision'],'contactId':contact,'channel':'email','includePdf':True,
            'attachmentIds':[],'reminderDays':[],'internalReminderDays':[]},'id')
        return mailbox_link(receipt['id'])
    payer_to_restore = None
    def fixture_sql(statement, contact):
        return subprocess.run(['docker','exec','-i',MAIL,'psql','-XqAt','-v','ON_ERROR_STOP=1',
            '-v','tenant='+TENANT,'-v','contact='+contact,'-U','postgres'],input=statement,
            text=True,check=True,capture_output=True).stdout.strip()
    try:
        clients = gql('{clientDirectory(search:"Avery Morgan",limit:1){id displayName}}',{})['clientDirectory']
        client = next(c['id'] for c in clients if c['displayName']=='Avery Morgan')
        details = gql('query($id:ID!){clientDetail(clientId:$id){properties{id} contacts{id methods{value}}}}',{'id':client})['clientDetail']
        contact = next(c['id'] for c in details['contacts'] if any(m['value']=='avery@example.test' for m in c['methods']))
        if fixture_sql("SELECT billing_contact FROM contacts WHERE tenant_id=:'tenant' AND id=:'contact'", contact) == 'f':
            fixture_sql("UPDATE contacts SET billing_contact=true WHERE tenant_id=:'tenant' AND id=:'contact'",contact)
            payer_to_restore=contact
        gateway = fixture_sql("""SELECT credential_ref LIKE 'simulator:%'
            FROM payment_gateways WHERE tenant_id=:'tenant' AND enabled;""",
            contact)
        assert gateway == 't', 'A local simulator is required for quote deposit checkout.'
        with sync_playwright() as p:
            browser = p.chromium.launch(executable_path=os.environ.get('FSM_CHROMIUM'))
            for mobile in (False,True):
                quote = mutate('createQuote','CreateQuoteInput',{'requestId':str(uuid4()),'clientId':client,
                    'propertyId':details['properties'][0]['id'],'depositMode':'percent','depositBps':2500,
                    'signatureRequired':True,'terms':'Payment due on completion.',
                    'sections':[{'kind':'text','title':'Access','body':'Please unlock the side gate.'}],
                    'lines':[{'name':'Spring pruning','quantity':'1','unitPriceMinor':'10000','unitCostMinor':'6000'},
                             {'name':'Compost delivery','quantity':'1','unitPriceMinor':'2000','unitCostMinor':'1000',
                              'optional':True,'preselected':True}]},'id number revision')
                page = browser.new_page(viewport={'width':390 if mobile else 1340,'height':844 if mobile else 900},
                                        is_mobile=mobile,has_touch=mobile)
                page.set_default_timeout(30000)
                errors = []
                page.on('pageerror',lambda e:errors.append(str(e)))
                page.goto(send(quote))
                expect(page.get_by_role('heading',name='Quote '+quote['number'])).to_be_visible()
                expect(page.get_by_text('Please unlock the side gate.')).to_be_visible()
                assert '#verify=' not in page.url
                if mobile:
                    page.get_by_role('button',name='Account menu').click()
                nav = page.get_by_role('navigation',name='Client Hub')
                expect(nav.get_by_role('button',name='Sign out')).to_be_visible()
                for name in ['Overview','Appointments','Requests','Wallet','Documents']:
                    expect(nav.get_by_role('button',name=name,exact=True)).to_have_count(0)
                expect(page.get_by_role('button',name='All documents',exact=False)).to_have_count(0)
                page.goto(page.url.split('?')[0]+'?tab=Wallet')
                expect(page.get_by_role('heading',name='Quote '+quote['number'])).to_be_visible()
                assert 'document='+quote['id'] in page.url and 'tab=Wallet' not in page.url
                proposal = page.get_by_role('article',name='Quote '+quote['number'])
                option = proposal.get_by_role('checkbox',name='Compost delivery')
                expect(option).to_be_checked()
                expect(proposal.get_by_text('$30.00',exact=True)).to_be_visible()
                option.uncheck()
                expect(proposal.get_by_text('$25.00',exact=True)).to_be_visible()
                if not mobile:
                    proposal.get_by_role('button',name='Request changes').click()
                    proposal.get_by_label('Requested changes').fill('Please schedule after 10 AM.')
                    proposal.get_by_role('button',name='Send change request').click()
                    expect(proposal.get_by_text('Your change request has been sent.')).to_be_visible()
                    quote = mutate('saveQuoteDraft','SaveQuoteDraftInput',{'requestId':str(uuid4()),'quoteId':quote['id'],
                                  'expectedRevision':quote['revision'],'clientMessage':'We can start after 10 AM.'},'id number revision')
                    page.goto(send(quote))
                    expect(proposal.get_by_text('We can start after 10 AM.')).to_be_visible()
                    proposal.get_by_role('checkbox',name='Compost delivery').uncheck()
                    expect(proposal.get_by_text('$25.00',exact=True)).to_be_visible()
                proposal.get_by_role('button',name='Approve quote').click()
                proposal.get_by_label('Full name').fill('Avery Morgan')
                if mobile:
                    proposal.get_by_label('Signature method').select_option('drawn')
                    canvas = proposal.get_by_label('Draw your signature')
                    canvas.scroll_into_view_if_needed()
                    pad = canvas.bounding_box()
                    assert pad and pad['width']>100
                    touch = page.context.new_cdp_session(page)
                    try:
                        def stroke(kind, x, y):
                            touch.send('Input.dispatchTouchEvent',{'type':kind,'touchPoints':[
                                {'x':pad['x']+x,'y':pad['y']+y,'id':1,'radiusX':2,'radiusY':2}]})
                        stroke('touchStart',12,38)
                        stroke('touchMove',35,22)
                        stroke('touchMove',55,12)
                        stroke('touchMove',90,58)
                        touch.send('Input.dispatchTouchEvent',{'type':'touchEnd','touchPoints':[]})
                    finally:
                        touch.detach()
                    expect(proposal.get_by_role('button',name='Clear signature')).to_be_enabled()
                proposal.get_by_role('checkbox',name='I approve this quote and agree to its terms.').check()
                proposal.get_by_role('button',name='Confirm approval').click()
                expect(proposal.get_by_text('Your approval has been sent.')).to_be_visible()
                deposit = page.get_by_role('region',name='Quote deposit')
                expect(deposit.get_by_text('USD 25.00')).to_be_visible()
                deposit.get_by_role('button',name='Pay deposit by card').click()
                deposit.get_by_role('button',name='Approve deposit').click()
                expect(page.get_by_text('Deposit received.',exact=True)).to_be_visible()
                page.reload()
                expect(page.get_by_text('Deposit received.',exact=True)).to_be_visible()
                pdf_link = proposal.get_by_role('link',name='Open printable PDF').get_attribute('href')
                pdf = page.evaluate('''async path => {
                    const r=await fetch(path,{credentials:'same-origin'});
                    const bytes=new Uint8Array(await r.arrayBuffer()).slice(0,4);
                    return {status:r.status,type:r.headers.get('content-type'),magic:String.fromCharCode(...bytes)};
                }''',pdf_link)
                assert pdf['status']==200 and pdf['type'].startswith('application/pdf') and pdf['magic']=='%PDF',pdf
                summary = page.evaluate("async () => (await (await fetch('/api/hub/overview')).json()).quotes")
                assert next(item['totalMinor'] for item in summary if item['id']==quote['id'])=='10000'
                assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
                assert not errors, errors
                page.close()
            browser.close()
    finally:
        if payer_to_restore:
            fixture_sql("UPDATE contacts SET billing_contact=false WHERE tenant_id=:'tenant' AND id=:'contact'",payer_to_restore)
        post('/v1/session/logout',{},token)


if __name__=='__main__':
    main()
