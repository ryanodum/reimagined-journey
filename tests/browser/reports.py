
from staff_transport import staff_bytes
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
        page.wait_for_url('**/clients')
        page.get_by_role('link', name='Reports', exact=True).click()
        report = page.get_by_label('Report', exact=True)
        expect(report).to_be_visible()
        assert len(report.locator('option').all()) == 25
        report.select_option('invoices')
        page.get_by_label('Date basis').select_option('issued')
        page.get_by_label('Show account benchmark').check()
        page.get_by_role('button', name='Apply filters').click()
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
