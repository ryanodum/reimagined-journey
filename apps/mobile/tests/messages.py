"""Exercise the authenticated Expo message center with signed telephony simulator input."""
import os, uuid
from urllib.parse import urlparse
import json
from urllib.request import Request, urlopen
from playwright.sync_api import expect, sync_playwright

def run():
    api=os.environ['FSM_API_ORIGIN']
    assert urlparse(api).hostname in ('127.0.0.1','localhost','::1')
    tenant,email,password=(os.environ[k] for k in ('FSM_TEST_TENANT','FSM_TEST_EMAIL','FSM_TEST_PASSWORD'))
    def post(path,payload,token=None):
        hdr={'content-type':'application/json'}
        if token:hdr['authorization']='Bearer '+token
        with urlopen(Request(api+path, data=json.dumps(payload).encode(),headers=hdr)) as resp:return json.load(resp)
    token=post('/v1/session/login',{'tenantId':tenant,'email':email,'password':password})['accessToken']
    def graph(q,v=None):
        r=post('/api/graphql/2026-11-01',{'query':q,'variables':v or {}},token)
        assert 'errors' not in r,r.get('errors');return r['data']
    assert graph('{receptionistSimulator}')['receptionistSimulator']
    number='+1'+str(201+int(uuid.uuid4().hex[:4],16)%760)+'5550171'
    graph('mutation($i:AgentConfigInput!){configureReceptionistLine(input:$i){number}}',{'i':{'number':number,'timezone':'UTC','pauseAtCap':False,'voice':'marin','voiceEnabled':True,'smsEnabled':True,'recoveryEnabled':False,'fallback':'Call the office.'}})
    graph('mutation($n:String!){registerStaffNumber(number:$n)}',{'n':number})
    graph('mutation($id:ID!){receiveReceptionistText(commandId:$id,body:"Office hours question")} ',{'id':str(uuid.uuid4())})
    customer='Mobile conversation '+uuid.uuid4().hex[:8]
    graph('mutation($c:CreateClientInput!){createClient(input:$c){id}}',{'c':{'requestId':str(uuid.uuid4()),'displayName':customer,'kind':'person'}})
    with sync_playwright() as pw:
        browser=pw.chromium.launch(executable_path=os.environ.get('FSM_CHROMIUM'))
        page=browser.new_page(viewport={'width':390,'height':844})
        expect.set_options(timeout=60000)
        page.goto(os.environ['FSM_MOBILE_ORIGIN'])
        page.get_by_label('Workspace ID').fill(tenant);page.get_by_label('Email',exact=True).fill(email)
        page.get_by_label('Password',exact=True).fill(password)
        button=lambda n:page.get_by_role('button',name=n,exact=True)
        button('Sign in').click()
        page.get_by_role('tab',name='More').click()
        button('Customer messages').click()
        button('Show unread conversations').click()
        row=page.get_by_role('button',name='+12025550119 · Unread',exact=True)
        row.click();expect(page.get_by_text('Office hours question',exact=True)).to_be_visible()
        page.get_by_label('Reply',exact=True).fill('We open at eight.')
        button('Send reply').click();expect(page.get_by_text('We open at eight.',exact=True)).to_be_visible()
        button('Mark read').click();expect(row).to_have_count(0)
        button('Show all conversations').click();button('+12025550119').click()
        button('Archive conversation').click();expect(button('+12025550119')).to_have_count(0)
        button('Show archived conversations').click();button('+12025550119').click();button('Restore conversation').click()
        button('Show active conversations').click();button('+12025550119').click()
        button('Assign customer').click();page.get_by_label('Find a customer').fill(customer)
        button('Find customer').click();button(customer).click()
        button(customer).click()
        button('Remove conversation').click();button('Keep conversation').click()
        expect(page.get_by_text('We open at eight.',exact=True)).to_be_visible()
        button('Remove conversation').click();button('Confirm removal').click()
        expect(button('Show unread conversations')).to_be_visible();expect(button(customer)).to_have_count(0)
        assert page.evaluate('document.documentElement.scrollWidth<=innerWidth')
        browser.close()
    print('Expo shared inbox received and replied to signed SMS, shared read state, restored an archive, reassigned a customer and confirmed removal at 390px.')
if __name__=='__main__':run()
