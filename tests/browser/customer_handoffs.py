"""A dispatcher reschedules an open appointment, then an owner merges the signed-in customer's record."""
import os
import re
import subprocess
from datetime import date, timedelta
from uuid import uuid4
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright
from client_hub import API, PORTAL, ROOT, TENANT, post


def main():
    assert all(urlsplit(origin).hostname in ('localhost','127.0.0.1','::1') for origin in (API,PORTAL))
    key=lambda:str(uuid4())
    email='cross-role-'+key()+'@example.test'
    owner=post('/v1/session/login',{'email':os.environ['FSM_TEST_EMAIL'],'password':os.environ['FSM_TEST_PASSWORD'],'tenantId':TENANT})['accessToken']
    def graph(query,variables):
        result=post('/api/graphql/2026-11-01',{'query':query,'variables':variables},owner)
        assert not result.get('errors'),result.get('errors')
        return result['data']
    def change(operation,typename,data,fields):
        selection='{'+fields+'}' if fields else ''
        return graph('mutation($i:'+typename+'!){'+operation+'(input:$i)'+selection+'}',{'i':data})[operation]
    def details(client):
        return graph('query($id:ID!){clientDetail(clientId:$id){revision contacts{id hubAccess methods{value}}}}',{'id':client})['clientDetail']
    def mailed():
        text=subprocess.check_output(['bash',str(ROOT/'tools/local-hub-mail.sh'),os.environ['FSM_TEST_MAIL_CONTAINER'],email],text=True)
        link=re.search(r'https?://[^\s]+#verify=[^\s]+',text).group(0)
        assert urlsplit(link).netloc==urlsplit(PORTAL).netloc
        return link
    def hub(page,action,body=None):
        return page.evaluate('''async ([action,body])=>{
          const r=await fetch('/api/hub/'+action,body===null?{cache:'no-store'}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
          return [r.status,await r.json()];
        }''',[action,body])
    def sql(statement,item):
        result=subprocess.run(['docker','exec','-i',os.environ['FSM_TEST_MAIL_CONTAINER'],'psql','-XqAt','-v','ON_ERROR_STOP=1','-U','postgres',
            '-v','tenant='+TENANT,'-v','item='+item],input=statement,text=True,capture_output=True,check=True)
        return result.stdout.strip()
    def create(name,**extra):
        return change('createClient','CreateClientInput',{'requestId':key(),'displayName':name,'kind':'person',**extra},'id')['id']
    try:
        source=create('Rowan Brook',contact={'displayName':'Rowan Brook','billingContact':True,'emailAllowed':True,'hubAccess':True,
            'methods':[{'kind':'email','value':email,'primary':True}]})
        primary=create('Rowan Garden')
        prop=change('createProperty','CreatePropertyInput',{'requestId':key(),'clientId':source,'label':'Garden','addressLine':'11 Cedar Lane',
            'city':'Albany','countryCode':'US'},'id')['id']
        contact=details(source)['contacts'][0]['id']
        tomorrow=date.today()+timedelta(days=6)
        job=change('createJob','CreateJobInput',{'requestId':key(),'clientId':source,'propertyId':prop,'title':'Garden visit',
            'kind':'one_off','visits':[{'day':tomorrow.isoformat(),'localTime':'10:00','durationMinutes':30}]},'id visits{scheduleItemId version}')
        item=job['visits'][0]['scheduleItemId']
        inv=change('issueFinancialInvoice','FinancialIssue',{'commandId':key(),'clientId':source,'propertyId':prop,'jobId':job['id'],
            'currency':'USD','issuedOn':date.today().isoformat(),'lines':[{'description':'Garden inspection','quantity':'1','unitPriceMinor':'8000','taxable':False}]},'')['id']
        def invite(client,recipient):
            assert change('issueHubInvitation','HubContactInput',{'clientId':client,'contactId':recipient},'accepted')['accepted']
            return mailed()
        proof=invite(source,contact)
        with sync_playwright() as pw:
            browser=pw.chromium.launch(executable_path=os.environ.get('FSM_CHROMIUM'))
            customer=browser.new_page()
            customer.goto(proof)
            expect(customer.get_by_role('heading',name='Hi Rowan')).to_be_visible()
            assert hub(customer,'document?kind=invoice&id='+inv)[0]==200
            customer.get_by_role('button',name='Appointments',exact=True).click()
            confirm=customer.get_by_role('button',name='Confirm appointment')
            expect(confirm).to_have_count(1)
            _,before=hub(customer,'overview')
            slot=next(a for a in before['upcoming'] if a['id']==item)
            new_day=(tomorrow+timedelta(days=1)).isoformat()
            moved=change('moveScheduleItem','DispatchMoveInput',{'commandId':key(),'itemId':item,'expectedVersion':slot['revision'],
                'day':new_day,'startsAt':new_day+'T16:00:00.000Z'},'version startsAt')
            with customer.expect_response(lambda r:r.url.endswith('/api/hub/confirm')) as stale:
                confirm.click()
            assert stale.value.status==409 and stale.value.json()['error']['code']=='CONFLICT'
            expect(customer.locator('main').get_by_role('alert')).to_contain_text('Appointment has changed')
            assert sql("SELECT count(*) FROM appointment_confirmations WHERE tenant_id=:'tenant' AND schedule_item_id=:'item';",item)=='0'
            customer.reload()
            expect(confirm).to_be_enabled()
            _,fresh=hub(customer,'overview')
            changed=next(a for a in fresh['upcoming'] if a['id']==item)
            assert (changed['revision'],changed['startsAt'],changed['confirmed'])==(moved['version'],moved['startsAt'],False)
            confirm.click()
            expect(customer.get_by_text('Your appointment is confirmed.')).to_be_visible()
            assert hub(customer,'confirm',{'id':item,'revision':moved['version']})[0]==200
            assert sql("SELECT schedule_revision FROM appointment_confirmations WHERE tenant_id=:'tenant' AND schedule_item_id=:'item';",item)==str(moved['version'])
            customer.get_by_role('button',name='Wallet',exact=True).click()
            customer.get_by_role('button',name='Add a card',exact=True).click()
            customer.get_by_label('I agree to save a card for future payments.').check()
            customer.get_by_role('button',name='Continue to card setup').click()
            customer.get_by_label('Simulation result').select_option('visa')
            customer.get_by_role('button',name='Complete simulation').click()
            expect(customer.get_by_text('Your card was saved.')).to_be_visible()
            cards=hub(customer,'wallet')[1]['methods'];assert len(cards)==1 and cards[0]['lastFour']=='4242'
            unused=invite(source,contact)
            assert unused!=proof
            merge_input={'requestId':key(),'primaryClientId':primary,'secondaryClientId':source,'expectedPrimaryRevision':details(primary)['revision'],
                         'expectedSecondaryRevision':details(source)['revision']}
            merged=change('mergeClients','MergeClientsInput',merge_input,'primaryId disabledPaymentMethods')
            assert merged=={'primaryId':primary,'disabledPaymentMethods':1}
            with customer.expect_response(lambda r:'/api/hub/overview?' in r.url) as invalidated:
                customer.go_back()
            assert invalidated.value.status==401
            expect(customer.get_by_role('heading',name='Welcome to your client hub.')).to_be_visible()
            assert hub(customer,'wallet')[0]==401 and hub(customer,'document?kind=invoice&id='+inv)[0]==401
            unredeemed=browser.new_page()
            unredeemed.goto(unused)
            expect(unredeemed.get_by_text('This sign-in link or session is unavailable')).to_be_visible()
            copied=next(c for c in details(primary)['contacts'] if any(m['value']==email for m in c['methods']))
            assert not copied['hubAccess']
            authorized=browser.new_page()
            authorized.goto(invite(primary,copied['id']))
            expect(authorized.get_by_role('heading',name='Hi Rowan')).to_be_visible()
            assert hub(authorized,'overview')[1]['client']['id']==primary
            wallet_status, wallet = hub(authorized,'wallet')
            assert wallet_status==200 and wallet['methods']==[]
            history=graph('query($id:ID!){clientTimeline(clientId:$id){id sourceClientId}}',{'id':primary})['clientTimeline']
            assert any(r['id']==inv and r['sourceClientId']==source for r in history)
            browser.close()
            print('Reschedule conflict, one reconfirmation, live merge, unused invite, wallet isolation and preserved invoice history passed.')
    finally:
        post('/v1/session/logout',{},owner)


if __name__=='__main__':main()
