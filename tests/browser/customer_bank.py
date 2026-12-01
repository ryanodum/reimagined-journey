"""Verify a US bank from a synthetic check photograph and pay with two saved methods through the Client Hub."""
import os
import re
import subprocess
from datetime import date, timedelta
from uuid import uuid4
from playwright.sync_api import sync_playwright, expect
from client_hub import post, TENANT, EMAIL, ROOT, PORTAL

def main():
    owner=post('/v1/session/login',{'tenantId':TENANT,'email':os.environ['FSM_TEST_EMAIL'],'password':os.environ['FSM_TEST_PASSWORD']})['accessToken']
    def gql(q,variables=None):
        r=post('/api/graphql/2026-11-01',{'query':q,'variables':variables or {}},owner)
        assert not r.get('errors'),r.get('errors')
        return r['data']
    client=gql('{clientDirectory(search:"Avery Morgan",limit:5){id}}')['clientDirectory'][0]['id']
    detail=gql('query($c:ID!){clientDetail(clientId:$c){contacts{id displayName} properties{id}}}',{'c':client})['clientDetail']
    prop,contact=detail['properties'][0]['id'],detail['contacts'][0]['id']
    gql('mutation($i:AssignPropertyContactInput!){assignPropertyContact(input:$i)}',{'i':{'requestId':str(uuid4()),'clientId':client,'propertyId':prop,'contactId':contact,'billingContact':True}})
    new_invoice={'commandId':str(uuid4()),'clientId':client,'propertyId':prop,
                 'issuedOn':date.today().isoformat(),'dueOn':(date.today()+timedelta(days=10)).isoformat(),
                 'currency':'USD','allowPartial':True,'lines':[{'description':'Pump service','quantity':'1','unitPriceMinor':'8000','taxable':False}]}
    issued=gql('mutation($i:FinancialIssue!){issueFinancialInvoice(input:$i)}',{'i':new_invoice})
    invoice=issued['issueFinancialInvoice']['id']
    # This lab is operator-approved. The demo merchant already has standard US ACH limits.
    sql=["docker","exec","-i",os.environ["FSM_TEST_MAIL_CONTAINER"],"psql","-U","postgres","-d","postgres","-v","ON_ERROR_STOP=1","-q"]
    subprocess.run(sql,input=f"INSERT INTO check_scan_enrollments(tenant_id,gateway_id,approval_reference) SELECT tenant_id,id,'browser-lab' FROM payment_gateways WHERE tenant_id='{TENANT}' AND enabled AND provider='stripe_connect' ON CONFLICT DO NOTHING; UPDATE invoices SET allow_ach=true WHERE tenant_id='{TENANT}' AND id='{invoice}';",text=True,check=True)
    post('/hub/access/request',{'tenantId':TENANT,'email':EMAIL})
    mail=subprocess.check_output(['bash',str(ROOT/'tools/local-hub-mail.sh'),os.environ['FSM_TEST_MAIL_CONTAINER'],EMAIL],text=True)
    secret=re.search(r'#verify=([^\s]+)',mail).group(1)
    with sync_playwright() as pw:
        browser=pw.chromium.launch(executable_path=os.getenv('FSM_CHROMIUM'))
        page=browser.new_page(viewport={'width':420,'height':850})
        expect.set_options(timeout=15000)

        page.goto(PORTAL+'/?tab=Wallet#verify='+secret)
        page.get_by_role('button',name='Add a card').click()
        card=page.locator('section[aria-label="Saved payment methods"]')
        card.get_by_role('checkbox').check()
        card.get_by_role('button',name='Continue to card setup').click()
        card.get_by_role('button',name='Complete simulation').click()
        expect(card).to_contain_text('4242')
        page.get_by_role('button',name='Scan a check').click()
        panel=page.locator('section.wallet-panel')
        panel.get_by_label('Photo of the front of the check').set_input_files(ROOT/'tests/runtime/fixtures/synthetic-check.png')
        expect(panel.get_by_label('Routing number')).to_have_value('110000000')
        expect(panel.get_by_label('Account number')).to_have_value('000123456789')
        panel.get_by_label('Name on bank account').fill('Avery Morgan')
        panel.get_by_role('checkbox',name='I authorize').check()
        panel.get_by_role('button',name='Authorize bank account').click()
        panel.get_by_role('button',name='Verify account ending in 6789').click()
        panel.get_by_label('First deposit').fill('32')
        panel.get_by_label('Second deposit').fill('45')
        panel.get_by_role('button',name='Verify deposits').click()
        expect(panel).to_contain_text('Bank account verified.')
        panel.get_by_role('button',name='Connect with bank login').click()
        panel.get_by_label('Local bank account').select_option('savings')
        panel.get_by_role('button',name='Approve local bank login').click()
        expect(panel).to_contain_text('Bank login connected.')
        panel.get_by_label('Name on bank account').fill('Avery Morgan')
        panel.get_by_role('checkbox',name='I authorize').check()
        panel.get_by_role('button',name='Authorize bank account').click()
        expect(panel.get_by_role('button',name='Verify account ending in 4321')).to_be_visible()
        page.goto(PORTAL+'/?kind=invoice&document='+invoice)
        page.get_by_role('radio',name='visa ending in 4242',exact=True).check()
        page.get_by_label('Payment amount (USD)').fill('20.00')
        consent=page.get_by_role('checkbox',name='I authorize this payment')
        consent.check()
        pay=page.get_by_role('button',name='Pay with saved method')
        pay.click()
        expect(page.locator('.invoice-pay')).to_contain_text('USD 60.00')
        page.get_by_role('radio',name='US bank account ending in 6789',exact=True).check()
        consent.check()
        pay.click()
        expect(page.get_by_text('Your payment is processing.')).to_be_visible()
        page.reload()
        status=page.get_by_role('button',name='Check saved payment status')
        # Advance the simulated bank's settlement date. Payment posts via the normal callback/reconciliation.
        subprocess.run(sql,input=f"UPDATE invoice_sim_intents SET settles_at=now() WHERE tenant_id='{TENANT}' AND invoice_id='{invoice}' AND callback_at IS NULL;",text=True,check=True)
        # Wait for the reloaded invoice to resolve before checking a still-pending debit.
        settled=page.get_by_role('status',name='Payment confirmed')
        page.locator('.payment-balance strong').or_(settled).first.wait_for()
        if not settled.is_visible():
            if status.count(): status.click()
            else: page.reload()
        expect(settled).to_contain_text('Outstanding balance $0.00')
        browser.close()

if __name__=='__main__':
    main()
