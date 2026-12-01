import os
from playwright.sync_api import expect, sync_playwright
from uuid import uuid4

def main():
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=os.getenv('FSM_CHROMIUM'))
        page = browser.new_page()
        expect.set_options(timeout=20000)
        origin = os.environ['FSM_WEB_ORIGIN']
        page.goto(origin + '/login')
        page.get_by_label('Workspace ID').fill(os.environ['FSM_TEST_TENANT'])
        page.get_by_label('Email', exact=True).fill(os.environ['FSM_TEST_EMAIL'])
        page.get_by_label('Password').fill(os.environ['FSM_TEST_PASSWORD'])
        page.get_by_role('button', name='Sign in').click()
        page.wait_for_url('**/today')
        page.locator('[data-office-tools]:visible').click();page.get_by_role('link', name='Automations', exact=True).click()
        name = 'Paid invoice follow-up ' + uuid4().hex[:6]
        page.get_by_label('Name', exact=True).fill(name)
        page.get_by_label('Document', exact=True).select_option('invoice')
        page.get_by_label('When status changes to').select_option('paid')
        page.get_by_label('Days after event').fill('7')
        page.get_by_label('Account local time').select_option('8')
        page.get_by_role('button', name='Add condition').click()
        page.get_by_label('Field', exact=True).select_option('line_item')
        page.get_by_label('Comparison', exact=True).select_option('includes')
        page.get_by_label('Value', exact=True).fill('pump')
        page.get_by_label('Tag name').fill('payment received')
        page.get_by_role('button', name='Save revision').click()
        expect(page.get_by_text('Revision saved.')).to_be_visible()
        page.reload()
        expect(page.get_by_label('Name', exact=True)).to_have_value(name)
        expect(page.get_by_label('Account local time')).to_have_value('8')
        page.get_by_role('button', name='Add action').click()
        page.get_by_label('Action type').last.select_option('send_notice')
        page.get_by_label('Subject', exact=True).fill('Invoice {{document}}')
        page.get_by_label('Message', exact=True).fill('Thank you, {{client}}.')
        page.get_by_role('button', name='Move up').last.click()
        page.get_by_role('button', name='Save revision').click()
        expect(page.get_by_text('Revision saved.')).to_be_visible()
        page.reload()
        expect(page.get_by_label('Action type').first).to_have_value('send_notice')
        browser.close()
if __name__ == '__main__':
    main()
