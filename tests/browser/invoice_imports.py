"""Run a historical import and reverse it through the signed-in staff application."""
from staff_transport import staff_bytes, staff_graph

import os
from uuid import uuid4
from playwright.sync_api import expect, sync_playwright

def main():
    with sync_playwright() as pw:
        browser=pw.chromium.launch(executable_path=os.getenv('FSM_CHROMIUM'))
        page=browser.new_page(viewport={'width':1280,'height':840})
        expect.set_options(timeout=18000)
        origin=os.environ['FSM_WEB_ORIGIN']
        page.goto(origin+'/login')
        page.get_by_label('Workspace ID').fill(os.environ['FSM_TEST_TENANT'])
        page.get_by_label('Email',exact=True).fill(os.environ['FSM_TEST_EMAIL'])
        page.get_by_label('Password').fill(os.environ['FSM_TEST_PASSWORD'])
        page.get_by_role('button',name='Sign in').click()
        page.wait_for_url('**/today')
        page.goto(origin+'/settings/imports/invoices')
        upload=page.get_by_label('Invoice CSV',exact=True)
        expect(upload).to_be_visible()
        template=page.get_by_role('link',name='Download CSV template').get_attribute('href')
        content=staff_bytes(page,template)
        csv=content.decode().replace('HIST-001','HIST-'+uuid4().hex[:7])
        upload.set_input_files({'name':'legacy-invoices.csv','mimeType':'text/csv','buffer':csv.encode()})
        page.get_by_role('button',name='Import invoices').click()
        batch=page.get_by_role('listitem').filter(has_text='legacy-invoices.csv')
        expect(batch).to_contain_text('committed')
        batch.get_by_role('button',name='Reverse import').click()
        batch.get_by_role('button',name='Confirm reversal').click()
        expect(batch).to_contain_text('reverted')
        page.reload()
        expect(page.get_by_role('listitem').filter(has_text='legacy-invoices.csv')).to_contain_text('reverted')
        # A confirmed rejection rolls back. Staff can correct the referenced customer and
        # submit the already selected file again, while both receipts remain visible.
        customer = 'Historical customer ' + uuid4().hex[:10]
        rejected_csv = (
            'invoiceNumber,clientName,issuedOn,dueOn,currency,description,quantity,lineTotalMinor\n'
            f'RETRY-{uuid4().hex[:10]},{customer},2026-05-01,2026-06-01,USD,Service,1,1100'
        )
        filename = 'corrected-history.csv'
        upload.set_input_files({'name': filename, 'mimeType': 'text/csv', 'buffer': rejected_csv.encode()})
        submit = page.get_by_role('button', name='Import invoices')
        recent = page.get_by_role('region', name='Recent operations')
        submit.click()
        expect(recent).to_contain_text('Failed')
        expect(page.get_by_role('listitem').filter(has_text=filename)).to_have_count(0)
        staff_graph(page, 'mutation($input:CreateClientInput!){createClient(input:$input){id}}', {
            'input': {'requestId': str(uuid4()), 'displayName': customer, 'kind': 'person'},
        })
        submit.click()
        corrected = page.get_by_role('listitem').filter(has_text=filename)
        expect(corrected).to_have_count(1)
        expect(corrected).to_contain_text('committed')
        expect(recent).to_contain_text('Failed')
        browser.close()

if __name__=='__main__':
    main()
