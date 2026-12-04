"""Exercise the staff quote editor, original image upload, quote arithmetic, preview and delivery."""
import os
import re
from pathlib import Path
from uuid import uuid4
from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[2]
PHOTO = ROOT / 'tests/runtime/fixtures/inspection-flower.jpg'


def main():
    with sync_playwright() as runtime:
        browser = runtime.chromium.launch(executable_path=os.environ.get('FSM_CHROMIUM'))
        page = browser.new_page(viewport={'width': 1400, 'height': 940})
        errors = []
        page.on('pageerror', lambda exc: errors.append(str(exc)))
        page.set_default_timeout(30000)
        expect.set_options(timeout=20000)
        page.goto(os.environ['FSM_WEB_ORIGIN'] + '/clients')
        page.get_by_label('Workspace ID').fill(os.environ['FSM_TEST_TENANT'])
        page.get_by_label('Email', exact=True).fill(os.environ['FSM_TEST_EMAIL'])
        page.get_by_label('Password', exact=True).fill(os.environ['FSM_TEST_PASSWORD'])
        page.get_by_role('button', name='Sign in', exact=True).click()
        page.get_by_role('link', name='Quotes', exact=True).click()
        page.get_by_role('link', name='New quote').click()
        page.get_by_label('Find a customer').fill('Avery Morgan')
        page.get_by_role('combobox',name='Customer',exact=True).select_option(label='Avery Morgan')
        property_select = page.get_by_role('combobox',name='Service property')
        expect(property_select.locator('option')).not_to_have_count(1)
        property_select.select_option(index=1)
        page.get_by_role('button', name='Create draft').click()
        expect(page.get_by_role('heading', name='Line items')).to_be_visible()
        quote_url = page.url
        assert re.search(r'/quotes/[\da-f-]{36}$', quote_url)
        for name, price, cost in [('Hedge shaping', '100.00', '60.00'), ('Seasonal mulch', '50.00', '15.00')]:
            page.get_by_role('button', name='Add custom item').click()
            page.get_by_label('Item name').last.fill(name)
            page.get_by_label('Unit price (USD)').last.fill(price)
            page.get_by_label('Unit cost (USD)').last.fill(cost)
        page.get_by_label('Optional item').last.check()
        page.get_by_label('Preselect for customer').check()
        page.get_by_label('Line image').first.set_input_files(PHOTO)
        expect(page.get_by_role('img', name='Image for Hedge shaping')).to_be_visible()
        page.get_by_role('button', name='Proposal', exact=True).click()
        for kind, title in [('intro', 'Yard care'), ('text', 'Site access'), ('gallery', 'Recent work'), ('items', 'Services')]:
            page.get_by_label('Add section').select_option(kind)
            page.get_by_label('Section title').last.fill(title)
            if kind == 'text':
                page.get_by_label('Section text').last.fill('Use the west gate.')
            if kind == 'gallery':
                page.get_by_label('Add gallery image').set_input_files(PHOTO)
                expect(page.get_by_role('img', name='Gallery image 1')).to_be_visible()
        page.get_by_role('button', name='Items', exact=True).click()
        page.get_by_role('combobox',name='Items section',exact=True).first.select_option(label='Services')
        page.get_by_role('button', name='Settings', exact=True).click()
        page.get_by_label('Require a signature').check()
        page.get_by_label('Deposit method').select_option('percent')
        page.get_by_label('Deposit (%)').fill('20')
        page.get_by_label('Accept cards for this deposit').uncheck()
        page.get_by_label('Accept US bank payment for this deposit').check()
        terms = page.get_by_role('group', name='Payment schedule', exact=True)
        terms.get_by_role('button', name='Add installment').click()
        terms.get_by_label('Installment name').fill('Materials reservation')
        terms.get_by_label('Calculation').select_option('fixed')
        terms.get_by_label('Amount (USD)').fill('45.00')
        terms.get_by_role('button', name='Add installment').click()
        terms.get_by_label('Installment name').last.fill('Project completion')
        page.get_by_role('button', name='Save quote').click()
        expect(page.get_by_text('Quote saved.', exact=True)).to_be_visible()
        summary = page.locator('section.summary')
        for value in ['$150.00', '$30.00', '$75.00', '50%']:
            expect(summary.get_by_text(value, exact=True).first).to_be_visible()
        page.get_by_role('link', name='Customer preview').click()
        article = page.get_by_role('article')
        expect(article.get_by_text('Use the west gate.')).to_be_visible()
        expect(article.get_by_role('heading', name='Payment schedule')).to_be_visible()
        expect(article.get_by_text('Materials reservation · $45.00', exact=True)).to_be_visible()
        expect(article.get_by_text('Project completion · Remaining balance', exact=True)).to_be_visible()
        expect(article.get_by_role('heading', name='Services')).to_be_visible()
        article.get_by_role('checkbox', name='Seasonal mulch').uncheck()
        expect(article.get_by_text('$20.00', exact=True)).to_be_visible()
        assert not article.get_by_text('Internal profit').count()
        page.get_by_role('link', name='Back to quote').click()
        page.get_by_role('button', name='Settings', exact=True).click()
        expect(page.get_by_label('Accept cards for this deposit')).not_to_be_checked()
        expect(page.get_by_label('Accept US bank payment for this deposit')).to_be_checked()
        expect(page.get_by_label('Installment name').first).to_have_value('Materials reservation')
        page.get_by_text('Quote templates',exact=True).click()
        page.get_by_label('Template name').fill('Spring service ' + uuid4().hex[:8])
        page.get_by_role('button', name='Save as template').click()
        expect(page.get_by_text('Template saved.')).to_be_visible()
        page.get_by_text('Send quote', exact=True).click()
        recipient = page.get_by_role('combobox',name='Recipient',exact=True)
        expect(recipient.locator('option')).not_to_have_count(1)
        recipient.select_option(index=1)
        page.get_by_label('Customer follow-up days').fill('7, 14')
        page.get_by_role('button', name='Send to customer').click()
        expect(page.get_by_text('Quote queued for delivery.')).to_be_visible()
        expect(page.locator('.quote-status')).to_contain_text('Awaiting response')
        assert not errors, errors
        browser.close()


if __name__ == '__main__':
    main()
