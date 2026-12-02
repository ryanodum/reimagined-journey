"""Approve camera-roll receipt OCR in the portable editor and revise it in staff expense tracking."""
from pathlib import Path
import os,time
from playwright.sync_api import sync_playwright,expect
ROOT=Path(__file__).resolve().parents[3]
def login(page,url,mobile):
    page.goto(url)
    page.get_by_label('Workspace ID',exact=True).fill(os.environ['FSM_TEST_TENANT'])
    page.get_by_label('Email',exact=True).fill(os.environ['FSM_TEST_EMAIL'])
    page.get_by_label('Password',exact=True).fill(os.environ['FSM_TEST_PASSWORD'])
    page.get_by_role('button',name='Sign in',exact=True).click()
    if mobile:page.get_by_role('tab',name='More',exact=True).click()
def run():
    expect.set_options(timeout=45000)
    with sync_playwright() as pw:
        browser=pw.chromium.launch(executable_path=os.environ.get('FSM_CHROMIUM'))
        page=browser.new_page(viewport={'width':390,'height':844})
        login(page,os.environ['FSM_MOBILE_ORIGIN'],True)
        button=lambda name:page.get_by_role('button',name=name,exact=True)
        button('Expenses').click()
        with page.expect_file_chooser() as picker: button('Choose receipt photo').click()
        picker.value.set_files(ROOT/'tests/fixtures/expense-ocr/receipt.png')
        button('Scan receipt').click()
        expect(page.get_by_text('Receipt submitted for review.',exact=True)).to_be_visible()
        deadline=time.monotonic()+120
        while not page.get_by_text('River Supply',exact=True).count() and time.monotonic()<deadline:
            button('Refresh receipts').click();page.wait_for_timeout(1000)
        expect(page.get_by_text('River Supply',exact=True)).to_be_visible()
        button('Review receipt').click()
        expect(page.get_by_label('Amount (USD)',exact=True)).to_have_value('32.64')
        page.get_by_label('Expense title',exact=True).fill('Field irrigation materials')
        button('Approve and post expense').click()
        expect(page.get_by_text('Field irrigation materials',exact=True)).to_be_visible()
        web=browser.new_page()
        login(web,os.environ['FSM_WEB_ORIGIN']+'/login',False)
        web.wait_for_url('**/today')
        web.locator('[data-office-tools]:visible').click()
        web.get_by_role('link',name='Expenses',exact=True).click()
        expect(web.get_by_text('Field irrigation materials',exact=True)).to_be_visible()
        web.get_by_role('button',name='Edit expense',exact=True).first.click()
        web.get_by_label('Title',exact=True).fill('Revised irrigation materials')
        web.get_by_label('Amount (USD)',exact=True).fill('34.00')
        web.get_by_role('button',name='Save expense',exact=True).click()
        expect(web.get_by_text('Revised irrigation materials',exact=True)).to_be_visible()
        page.get_by_label('Search supplier or title',exact=True).fill('Revised irrigation')
        button('Search expenses').click()
        expect(page.get_by_text('Revised irrigation materials',exact=True)).to_be_visible()
        browser.close()
if __name__=='__main__':run()
