"""Pay a delivered invoice from the passwordless Client Hub, then read the posted balance."""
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
                 'issuedOn':date.today().isoformat(),'dueOn':date.today().isoformat(),
                 'currency':'USD','allowPartial':True,'lines':[{'description':'Pump service','quantity':'1','unitPriceMinor':'8000','taxable':False}]}
    issued=gql('mutation($i:FinancialIssue!){issueFinancialInvoice(input:$i)}',{'i':new_invoice})
    invoice=issued['issueFinancialInvoice']['id']
    invoice_number=issued['issueFinancialInvoice']['number']
    batch = gql('mutation($i:InvoiceEmailInput!){emailInvoiceBatch(input:$i)}', {'i': {
        'commandId':str(uuid4()),'invoiceIds':[invoice],'includePdf':True}})
    assert batch['emailInvoiceBatch'][0]['contacts'] > 0
    def latest_mail():
        return subprocess.check_output(['bash',str(ROOT/'tools/local-hub-mail.sh'),os.environ['FSM_TEST_MAIL_CONTAINER'],EMAIL],text=True)
    invoice_link = re.search(r'https?://\S+',latest_mail()).group()
    assert invoice_link.startswith(PORTAL + '/?') and invoice in invoice_link
    with sync_playwright() as pw:
        browser=pw.chromium.launch(executable_path=os.getenv('FSM_CHROMIUM'))
        # A customer can start at a batch link, then open the verification email in a fresh browser context.
        entry=browser.new_page()
        entry.goto(invoice_link)
        entry.get_by_label('Email address').fill(EMAIL)
        entry.get_by_role('button',name='Email my sign-in link').click()
        expect(entry.get_by_role('status')).to_contain_text('on its way')
        entry.close()
        page=browser.new_page(viewport={'width':420,'height':850})
        expect.set_options(timeout=15000)
        page.goto(re.search(r'https?://\S+', latest_mail()).group())
        expect(page.get_by_role('region',name='Invoice details')).to_contain_text('Pump service')
        expect(page).to_have_url(re.compile(invoice))
        page.goto(PORTAL)
        pay_from_home=page.get_by_role('button',name='Pay $80.00',exact=True)
        expect(pay_from_home).to_be_visible()
        pay_from_home.click()
        expect(page).to_have_url(re.compile(r'kind=invoice&document='+invoice))
        expect(page.get_by_text('Pay this invoice',exact=True)).to_be_visible()
        expect(page.get_by_role('region',name='Invoice details')).to_contain_text('Pump service')
        expect(page.get_by_role('radio',name='Card or digital wallet',exact=True)).to_be_checked()
        page.get_by_role('button',name='Continue to card payment').click()
        page.get_by_role('button',name='Decline payment').click()
        expect(page.locator('.invoice-pay').get_by_role('alert')).to_contain_text('Your payment didn’t go through')
        expect(page.locator('.payment-balance')).to_contain_text('USD 80.00')
        page.get_by_role('button',name='Use a different card').click()
        expect(page.get_by_role('radio',name='Card or digital wallet',exact=True)).to_be_checked()
        page.get_by_label('Payment amount (USD)').fill('20.00')
        page.get_by_label('Tip (USD, optional)').fill('2.50')
        page.get_by_role('button',name='Continue to card payment').click()
        expect(page.get_by_text('Local payment simulator')).to_be_visible()
        page.reload()
        expect(page.get_by_role('button',name='Approve payment')).to_be_visible()
        page.get_by_role('button',name='Approve payment').click()
        expect(page.get_by_text('Payment received.')).to_be_visible()
        expect(page.locator('.invoice-pay')).to_contain_text('USD 60.00')
        expect(page.get_by_label('Payment amount (USD)')).to_have_value('60.00')
        page.get_by_role('button',name='Continue to card payment').click()
        page.get_by_role('button',name='Approve payment').click()
        expect(page.get_by_role('status',name='Payment confirmed')).to_contain_text('Outstanding balance $0.00')
        expect(page.get_by_role('button',name='Continue to card payment')).to_have_count(0)
        page.get_by_role('button',name='All documents',exact=False).click()
        receipts=page.locator('section').filter(has=page.get_by_role('heading',name='Payment receipts',exact=True))
        paid=receipts.get_by_role('button',name=re.compile(r'R-.*22\.50'))
        expect(paid).to_be_visible()
        paid.click()
        expect(page.get_by_role('heading',name=re.compile(r'receipt R-',re.I))).to_be_visible()
        pdf_link=page.get_by_role('link',name='Open printable PDF')
        expect(pdf_link).to_be_visible()
        href=pdf_link.get_attribute('href')
        with page.context.expect_event('response',predicate=lambda r:r.url==PORTAL+href) as opened:
            pdf_link.click()
        pdf=opened.value
        assert pdf.ok and pdf.headers['content-type'].startswith('application/pdf'),pdf.status
        # Chromium's PDF viewer takes ownership of a navigation response. Read the same
        # protected PDF through the signed-in page to verify its original document text.
        content=page.evaluate('''async path => { const r=await fetch(path);
            if (!r.ok) throw new Error(String(r.status)); return Array.from(new Uint8Array(await r.arrayBuffer())); }''',href)
        text=subprocess.run(['pdftotext','-','-'],input=bytes(content),capture_output=True,check=True).stdout.decode()
        assert all(label in text for label in ('Payment receipt','Avery Morgan',invoice_number,'20.00','2.50','22.50')),text
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
        browser.close()

if __name__ == '__main__':
    main()
