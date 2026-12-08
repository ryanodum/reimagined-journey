"""Draw and consent on the Expo invoice, then read its immutable note PDF through staff APIs."""
from datetime import date, timedelta
import os
import re
import subprocess
from uuid import uuid4

from playwright.sync_api import expect, sync_playwright
from expenses import login, ROOT
import sys
sys.path.insert(0, str(ROOT/'tests/browser'))
from staff_transport import staff_graph


def main():
    origin = os.environ['FSM_WEB_ORIGIN']
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=os.environ.get('FSM_CHROMIUM'))
        staff = browser.new_page()
        login(staff, origin + '/login', False)
        staff.wait_for_url(re.compile('/today'))
        def graph(query, variables=None):
            return staff_graph(staff, query, variables)
        customer=graph('{clientDirectory(search:"Avery Morgan",limit:1){id}}')['clientDirectory'][0]['id']
        def issue(day, description):
            return graph('mutation($i:FinancialIssue!){issueFinancialInvoice(input:$i)}', {'i': {
                'commandId': str(uuid4()), 'clientId': customer, 'issuedOn': day.isoformat(), 'currency': 'USD',
                'lines': [{'description': description, 'quantity': '1', 'unitPriceMinor': '9750', 'taxable': False}]
            }})['issueFinancialInvoice']
        invoice = issue(date.today() - timedelta(days=5), 'Pump inspection')
        # The signed invoice must be reachable even when it is older than a full page.
        for n in range(31):
            additional = issue(date.today(), 'Additional service ' + str(n + 1))
        page=browser.new_page(viewport={'width':390,'height':844})
        queries = []
        def capture(request):
            if request.method == 'POST' and request.url.endswith('/api/graphql/2026-11-01'):
                queries.append(request.post_data_json or {})
        page.on('request', capture)
        login(page,os.environ['FSM_MOBILE_ORIGIN'],True)
        button=lambda name:page.get_by_role('button',name=name,exact=True)
        invoice_button=lambda number:page.get_by_role('button',name=re.compile('^'+re.escape(number)+' · '))
        button('Invoices').click()
        expect(button('Load more invoices')).to_be_visible()
        expect(invoice_button(invoice['number'])).to_have_count(0)
        button('Load more invoices').click()
        expect(invoice_button(invoice['number'])).to_be_visible()
        term = page.get_by_label('Invoice number or client', exact=True)
        term.fill('No matching service customer ' + uuid4().hex)
        button('Search invoices').click()
        expect(page.get_by_text('No invoices match this view.', exact=True)).to_be_visible()
        button('Clear search').click()
        expect(button('Load more invoices')).to_be_visible()
        # Voiding a selected invoice while the phone is disconnected must close
        # its form on reconnect and keep it out of subsequent search results.
        term.fill(additional['number'])
        button('Search invoices').click()
        invoice_button(additional['number']).click()
        page.get_by_label('Customer name', exact=True).fill('Unsubmitted draft')
        page.context.set_offline(True)
        detail = graph('query($id:ID!){financialInvoiceDetail(invoiceId:$id)}', {'id': additional['id']})['financialInvoiceDetail']
        graph('mutation($i:InvoiceStatusInput!){changeInvoiceStatus(input:$i)}', {'i': {
            'commandId': str(uuid4()), 'invoiceId': additional['id'], 'expectedRevision': detail['revision'],
            'action': 'void', 'effectiveOn': date.today().isoformat(), 'reason': 'Service cancelled before signing.'
        }})
        page.context.set_offline(False)
        expect(page.get_by_text('Review the current invoice before signing.', exact=True)).to_be_visible()
        expect(button('Save signed invoice')).to_have_count(0)
        expect(page.get_by_text('No invoices match this view.', exact=True)).to_be_visible()
        term.fill(invoice['number'])
        button('Search invoices').click()
        invoice_button(invoice['number']).click()
        page.get_by_label('Customer name',exact=True).fill('Avery Morgan')
        pad=page.get_by_test_id('signature-surface')
        pad.scroll_into_view_if_needed()
        bounds=pad.bounding_box()
        start_x,start_y=bounds['x']+16,bounds['y']+16
        page.mouse.move(start_x+12,start_y+66)
        page.mouse.down()
        for x,y in [(30,15),(42,70),(58,38),(77,55),(100,20),(121,63),(146,49)]:
            page.mouse.move(start_x+x,start_y+y,steps=4)
        page.mouse.up()
        expect(pad.locator('polyline')).to_have_count(1)
        expect(button('Save signed invoice')).to_be_disabled()
        page.get_by_label('I consent to signing',exact=True).check()
        page.context.set_offline(True)
        expect(page.get_by_text('Connect to view current invoices or submit a signature.', exact=True)).to_be_visible()
        expect(button('Save signed invoice')).to_be_disabled()
        assert not any('signInvoiceOnDevice' in req.get('query', '') for req in queries)
        with page.expect_response(lambda response: (
            response.request.method == 'GET' and response.url.endswith('/signature-review')
        )):
            page.context.set_offline(False)
        expect(button('Save signed invoice')).to_be_enabled()
        expect(pad.locator('polyline')).to_have_count(1)
        button('Save signed invoice').click()
        expect(page.get_by_text('Signed PDF saved to the invoice notes.',exact=True)).to_be_visible()
        parent={'kind':'invoice','id':invoice['id']}
        notes=graph('query($p:WorkParent!){fieldNotes(parent:$p){body assets{id name}}}',{'p':parent})['fieldNotes']
        note=next(n for n in notes if 'signed by Avery Morgan' in n['body'])
        assert len(note['assets'])==1 and note['assets'][0]['name']=='Signed invoice '+invoice['number']+'.pdf'
        asset=note['assets'][0]['id']
        data=staff.evaluate('''async path=>{const r=await fetch(path); if(!r.ok)throw Error(String(r.status));return Array.from(new Uint8Array(await r.arrayBuffer()));}''','/api/field-records/invoice/'+invoice['id']+'/assets/'+asset)
        pdf=bytes(data)
        assert pdf.startswith(b'%PDF-')
        content=subprocess.run(['pdftotext','-','-'],input=pdf,capture_output=True,check=True).stdout.decode()
        for actual in ['Avery Morgan',invoice['number'],'Customer signature','electronically','97.50']:
            assert actual in content,actual
        calls = [req['variables']['input'] for req in queries if 'financialInvoicePage' in req.get('query', '')]
        assert all(c['first'] == 30 and c['status'] == 'signable' for c in calls)
        assert any(c.get('after') for c in calls) and any(c.get('search') == invoice['number'] for c in calls)
        assert not any('financialWorkspace' in req.get('query', '') for req in queries)
        browser.close()
    print('Passed 30-row signable invoice paging, continuation, empty/exact search, offline submission block, scoped reconnect and consent-bound signed PDF retrieval through Expo.')


if __name__=='__main__':
    main()
