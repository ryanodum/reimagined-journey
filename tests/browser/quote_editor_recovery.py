"""Recover quote edits, reconcile a concurrent revision and return from creating a customer."""
import os
from urllib.parse import urlparse
from uuid import uuid4

from playwright.sync_api import expect, sync_playwright


def run():
    origin = os.environ['FSM_WEB_ORIGIN'].rstrip('/')
    if urlparse(origin).hostname not in ('127.0.0.1', 'localhost', '::1'):
        raise ValueError('Use the disposable local sales fixture.')
    marker = uuid4().hex[:8]
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=os.environ.get('FSM_CHROMIUM'))
        context = browser.new_context(viewport={'width': 1440, 'height': 1000})
        page = context.new_page()
        expect.set_options(timeout=20000)
        page.goto(origin + '/quotes/new')
        page.get_by_label('Workspace ID').fill(os.environ['FSM_TEST_TENANT'])
        page.get_by_label('Email', exact=True).fill(os.environ['FSM_TEST_EMAIL'])
        page.get_by_label('Password', exact=True).fill(os.environ['FSM_TEST_PASSWORD'])
        page.get_by_role('button', name='Sign in', exact=True).click()
        page.wait_for_url('**/today')
        page.goto(origin + '/quotes/new')
        search = page.get_by_label('Find a customer')
        customer = page.get_by_role('combobox', name='Customer', exact=True)
        service_property = page.get_by_role('combobox', name='Service property')
        search.fill('Avery Morgan')
        customer.select_option(label='Avery Morgan')
        expect(service_property.locator('option')).not_to_have_count(1)
        service_property.select_option(index=1)
        new_customer = 'Recovery customer ' + marker
        search.fill(new_customer)
        expect(page.get_by_role('status').filter(has_text='No customers found')).to_be_visible()
        expect(customer).to_have_value('')
        expect(service_property).to_have_value('')
        expect(service_property).to_be_disabled()
        expect(page.get_by_role('button', name='Create draft')).to_be_disabled()
        page.get_by_role('link', name='Create customer').click()
        expect(page.get_by_label('Name', exact=True)).to_have_value(new_customer)
        page.get_by_role('link', name='Cancel').click()
        expect(search).to_have_value(new_customer)
        page.get_by_role('link', name='Create customer').click()
        page.get_by_role('button', name='Create client').click()
        expect(customer.locator('option:checked')).to_have_text(new_customer)
        page.get_by_role('button', name='Create draft').click()
        expect(page.get_by_role('heading', name='Line items')).to_be_visible()
        quote_url = page.url
        page.get_by_role('button', name='Add custom item').click()
        item = page.get_by_label('Item name').first
        item.fill('Garden mowing')
        page.get_by_label('Unit price (USD)').first.fill('75.00')

        breadcrumb = page.locator('a.quote-breadcrumb')
        breadcrumb.click()
        dialog = page.get_by_role('dialog', name='Leave this quote?')
        expect(dialog).to_be_visible()
        dialog.get_by_role('button', name='Continue editing').click()
        expect(dialog).not_to_be_visible()
        expect(item).to_have_value('Garden mowing')
        expect(breadcrumb).to_be_focused()

        page.get_by_role('link', name='Customer preview').click()
        dialog.get_by_role('button', name='Save and leave').click()
        expect(page.get_by_role('article').get_by_text('Garden mowing', exact=True)).to_be_visible()
        page.get_by_role('link', name='Back to quote').click()
        expect(item).to_have_value('Garden mowing')
        item.fill('Discard this unsaved change')
        page.get_by_role('link', name='Clients', exact=True).first.click()
        dialog.get_by_role('button', name='Discard and leave').click()
        page.wait_for_url('**/clients')
        page.go_back()
        expect(item).to_have_value('Garden mowing')

        second = context.new_page()
        second.goto(quote_url)
        other_item = second.get_by_label('Item name').first
        expect(other_item).to_have_value('Garden mowing')
        item.fill('Revised mowing')
        page.get_by_label('Quantity', exact=True).first.fill('2')
        page.get_by_role('button', name='Save quote').click()
        expect(page.get_by_text('Quote saved.', exact=True)).to_be_visible()
        other_item.fill('Garden mowing and trim')
        second.get_by_role('button', name='Save quote').click()
        review = second.get_by_role('region', name='Quote revision review')
        expect(review).to_be_visible()
        expect(second.get_by_role('button', name='Save quote')).to_be_disabled()
        review.get_by_role('button', name='Compare with latest').click()
        expect(review.get_by_text('Saved revision: Revised mowing', exact=True)).to_be_visible()
        expect(review.get_by_text('Your draft: Garden mowing and trim', exact=True)).to_be_visible()
        apply = review.get_by_role('button', name='Apply reviewed changes')
        expect(apply).to_be_disabled()
        review.get_by_role('radio', name='Use my change').check()
        apply.click()
        expect(other_item).to_have_value('Garden mowing and trim')
        assert float(second.get_by_label('Quantity', exact=True).first.input_value()) == 2
        second.get_by_role('button', name='Save quote').click()
        expect(second.get_by_text('Quote saved.', exact=True)).to_be_visible()
        page.reload()
        expect(item).to_have_value('Garden mowing and trim')
        assert float(page.get_by_label('Quantity', exact=True).first.input_value()) == 2
        browser.close()


if __name__ == '__main__':
    run()
