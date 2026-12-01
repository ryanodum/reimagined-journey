
from staff_transport import staff_bytes, staff_graph
from datetime import date
from uuid import uuid4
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
        customer = create('createClient', 'CreateClientInput', {'kind':'person','displayName':'Report currency fixture'})
        prop = create('createProperty', 'CreatePropertyInput', {'clientId':customer,'addressLine':'1 Test Ave','city':'Portland','countryCode':'US'})
        today = date.today().isoformat()
        staff_graph(page,'mutation($i:FinancialIssue!){issueFinancialInvoice(input:$i)}',{'i':{
            'commandId':str(uuid4()), 'clientId':customer, 'propertyId':prop, 'issuedOn':today, 'dueOn':today,
            'currency':'USD', 'lines':[{'description':'Report fixture','quantity':'1','unitPriceMinor':'12345','taxable':False}]
        }})
        page.get_by_label('From', exact=True).fill(today)
        page.get_by_label('Through', exact=True).fill(today)
        page.get_by_role('textbox', name='Status', exact=True).fill('Issued')
        page.get_by_text('Choose columns', exact=True).click()
        page.get_by_label('Currency', exact=True).uncheck()
        page.get_by_role('button', name='Apply filters').click()
        expect(page.get_by_role('columnheader', name='Currency', exact=True)).to_have_count(0)
        expect(page.get_by_role('cell', name=re.compile(r'^USD\s+123\.45$')).first).to_be_visible()
        page.get_by_role('button', name='Email selected columns').click()
        download = page.get_by_role('link', name='Download CSV')
        expect(download).to_be_visible()
        href = download.get_attribute('href')
        report = staff_bytes(page,href)
        assert '"label"' in report.decode('utf-8-sig').splitlines()[0]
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
