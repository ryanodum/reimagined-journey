
from staff_transport import staff_bytes, staff_graph
from datetime import date
from uuid import uuid4
import csv
from io import StringIO
import re
import os
from playwright.sync_api import expect, sync_playwright

def main():
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=os.getenv('FSM_CHROMIUM'))
        page = browser.new_page()
        expect.set_options(timeout=18000)
        origin = os.environ['FSM_WEB_ORIGIN']
        page.goto(origin + '/login')
        page.get_by_label('Workspace ID').fill(os.environ['FSM_TEST_TENANT'])
        page.get_by_label('Email', exact=True).fill(os.environ['FSM_TEST_EMAIL'])
        page.get_by_label('Password').fill(os.environ['FSM_TEST_PASSWORD'])
        page.get_by_role('button', name='Sign in').click()
        page.wait_for_url('**/today')
        page.get_by_role('link', name='Reports', exact=True).click()
        report = page.get_by_label('Report', exact=True)
        expect(report).to_be_visible()
        assert len(report.locator('option').all()) == 25
        report.select_option('invoices')
        page.get_by_label('Date basis').select_option('issued')
        page.get_by_label('Show account benchmark').check()
        page.get_by_role('button', name='Apply filters').click()
        page.get_by_label('From', exact=True).fill('1980-01-01')
        page.get_by_label('Through', exact=True).fill('1980-01-02')
        page.get_by_role('button', name='Apply filters').click()
        expect(page.get_by_text('No account records for these dates.')).to_be_visible()

        def create(name, input_type, fields):
            q = 'mutation($i:' + input_type + '!){' + name + '(input:$i){id}}'
            return staff_graph(page, q, {'i': {'requestId': str(uuid4()), **fields}})[name]['id']
        customer_name = 'Report currency fixture ' + uuid4().hex[:8]
        customer = create('createClient', 'CreateClientInput', {'kind':'person','displayName':customer_name})
        prop = create('createProperty', 'CreatePropertyInput', {'clientId':customer,'addressLine':'1 Test Ave','city':'Portland','countryCode':'US'})
        today = date.today().isoformat()
        staff_graph(page,'mutation($i:FinancialIssue!){issueFinancialInvoice(input:$i)}',{'i':{
            'commandId':str(uuid4()), 'clientId':customer, 'propertyId':prop, 'issuedOn':today, 'dueOn':today,
            'currency':'USD', 'lines':[{'description':'Report fixture','quantity':'1','unitPriceMinor':'12345','taxable':False}]
        }})
        page.get_by_label('From', exact=True).fill(today)
        page.get_by_label('Through', exact=True).fill(today)
        page.get_by_label('Find client').fill(customer_name)
        page.get_by_role('combobox', name='Client', exact=True).select_option(customer)
        page.get_by_role('textbox', name='Status', exact=True).fill('Issued')
        page.get_by_text('Choose columns', exact=True).click()
        page.get_by_label('Currency', exact=True).uncheck()
        page.get_by_role('button', name='Apply filters').click()
        expect(page.get_by_role('columnheader', name='Currency', exact=True)).to_have_count(0)
        expect(page.get_by_role('cell', name=re.compile(r'^USD\s+123\.45$')).first).to_be_visible()
        expect(page.get_by_text('1 matching row', exact=True)).to_be_visible()
        # The visible results and their export belong to the applied selection, even after edits.
        page.get_by_label('From', exact=True).fill('1980-01-01')
        page.get_by_label('Through', exact=True).fill('1980-01-02')
        page.get_by_label('Currency', exact=True).check()
        expect(page.get_by_text('Unapplied changes.', exact=False)).to_be_visible()
        page.get_by_role('button', name='Email selected columns').click()
        download = page.get_by_role('link', name='Download CSV')
        expect(download).to_be_visible()
        rows = list(csv.DictReader(StringIO(staff_bytes(page, download.get_attribute('href')).decode('utf-8-sig'))))
        assert len(rows) == 1 and rows[0]['clientName'] == customer_name and rows[0]['amountMinor'] == '12345'
        assert 'currency' not in rows[0]
        # Back and reload restore the applied view, including column visibility and the scoped customer.
        page.goto(origin + '/billing')
        page.get_by_role('button', name='Statements', exact=True).click()
        expect(page.get_by_role('heading', name='Customer statement')).to_be_visible()
        page.reload()
        expect(page.get_by_role('button', name='Statements', exact=True)).to_have_attribute('aria-current', 'page')
        page.get_by_role('button', name='Progress billing', exact=True).click()
        page.go_back()
        expect(page.get_by_role('heading', name='Customer statement')).to_be_visible()
        page.go_back()
        page.go_back()
        expect(page.get_by_label('From', exact=True)).to_have_value(today)
        page.reload()
        expect(page.get_by_label('Through', exact=True)).to_have_value(today)
        expect(page.get_by_role('combobox', name='Client', exact=True)).to_have_value(customer)
        expect(page.get_by_label('Show account benchmark')).to_be_checked()
        expect(page.get_by_role('columnheader', name='Currency', exact=True)).to_have_count(0)
        expect(page.get_by_text('1 matching row', exact=True)).to_be_visible()
        page.get_by_role('link', name='Business insights', exact=True).click()
        page.get_by_label('Year', exact=True).fill('2027')
        page.get_by_label('Target amount').fill('75400')
        page.get_by_role('button', name='Save goal').click()
        expect(page.get_by_text('Annual goal saved.')).to_be_visible()
        page.reload()
        page.get_by_label('Year', exact=True).fill('2027')
        expect(page.get_by_label('Target amount')).to_have_value('75400.00')
        page.get_by_role('link', name='Revenue by postal area').click()
        expect(page.get_by_role('columnheader', name='Pre-tax revenue')).to_be_visible()
        browser.close()

if __name__ == '__main__':
    main()
