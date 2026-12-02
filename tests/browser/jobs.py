"""Staff jobs, visit recurrence, independent billing, service rounds and atomic CSV import."""
import os
from uuid import uuid4
from playwright.sync_api import expect, sync_playwright

def main():
    with sync_playwright() as engine:
        browser = engine.chromium.launch(executable_path=os.environ.get('FSM_CHROMIUM'))
        page = browser.new_page(viewport={'width': 1360, 'height': 900})
        errors = []
        page.on('pageerror', lambda err: errors.append(str(err)))
        def check_graph(route):
            # Read the real BFF response before navigation can discard Chrome's response body.
            response = route.fetch()
            try:
                if not response.ok:
                    errors.append(f'GraphQL HTTP {response.status}')
                else:
                    for error in response.json().get('errors', []):
                        errors.append((error['message'], error.get('extensions', {}).get('code')))
                route.fulfill(response=response)
            finally:
                response.dispose()
        page.route('**/api/staff/graphql', check_graph)
        origin = os.environ['FSM_WEB_ORIGIN']
        page.set_default_navigation_timeout(120000)
        page.set_default_timeout(60000)
        expect.set_options(timeout=60000)
        page.goto(origin + '/jobs', wait_until='domcontentloaded')
        page.get_by_label('Workspace ID').fill(os.environ['FSM_TEST_TENANT'])
        page.get_by_label('Email', exact=True).fill(os.environ['FSM_TEST_EMAIL'])
        page.get_by_label('Password', exact=True).fill(os.environ['FSM_TEST_PASSWORD'])
        page.get_by_role('button', name='Sign in', exact=True).click()
        page.get_by_role('link', name='Jobs', exact=True).click()
        title = 'Routine service ' + uuid4().hex[:7]
        page.get_by_role('link', name='New job', exact=True).click()
        page.get_by_label('Job title').fill(title)
        page.get_by_label('Find customer').fill('Avery Morgan')
        page.get_by_label('Customer', exact=True).select_option(label='Avery Morgan')
        expect(page.get_by_label('Service property').locator('option')).not_to_have_count(1)
        page.get_by_label('Job kind').select_option('recurring')
        page.get_by_label('Internal instructions').fill('Use the side gate.')
        page.get_by_role('button', name='Create job').click()
        expect(page.get_by_role('heading', name=title)).to_be_visible()
        job_url = page.url
        page.get_by_role('link', name='Schedule', exact=True).last.click()
        page.get_by_label('First service date').fill('2028-04-03')
        page.get_by_label('Schedule through', exact=True).fill('2028-04-17')
        page.get_by_label('Contract end', exact=True).fill('2028-06-30')
        page.get_by_role('button', name='Save visit pattern').click()
        expect(page.locator('.visit-row')).to_have_count(3)
        page.get_by_role('navigation',name='Job sections').get_by_role('link',name='Billing',exact=True).click()
        page.get_by_label('Billing mode').select_option('periodic')
        page.get_by_label('Billing anchor').fill('2028-05-01')
        page.get_by_label('Billing frequency').select_option('MONTHLY')
        page.get_by_label('Fixed amount (USD)').fill('120.00')
        page.get_by_role('button', name='Save billing schedule').click()
        expect(page.get_by_text('Next bill due May 1, 2028')).to_be_visible()
        page.get_by_role('link', name='Schedule', exact=True).last.click()
        page.get_by_label('Schedule additional visits through').fill('2028-05-01')
        page.get_by_role('button', name='Extend schedule').click()
        expect(page.locator('.visit-row')).to_have_count(5)
        page.get_by_label('Visit instructions', exact=True).first.fill('Use the loading dock.')
        page.get_by_role('button', name='Save instructions').first.click()
        expect(page.locator('.visit-row').first).to_contain_text('Use the loading dock.')
        expect(page.locator('.visit-row').nth(1)).to_contain_text('Use the side gate.')
        page.goto(job_url + '/billing')
        expect(page.get_by_text('Next bill due May 1, 2028')).to_be_visible()
        page.goto(origin + '/jobs/rounds')
        page.get_by_label('Search contracts').fill(title)
        page.get_by_role('checkbox', name=title, exact=False).check()
        page.get_by_label('Round name').fill('Storm service')
        page.get_by_label('Service date').fill('2028-04-25')
        page.get_by_role('button', name='Dispatch selected jobs').click()
        expect(page.get_by_text('1 visit dispatched.')).to_be_visible()
        page.goto(job_url + '/visits')
        expect(page.locator('.visit-row')).to_have_count(6)
        page.goto(origin + '/jobs/import')
        page.get_by_label('Jobs CSV').set_input_files({'name':'jobs.csv','mimeType':'text/csv','buffer':b'title,kind,clientName,addressLine,city,countryCode\nMailbox maintenance,one_off,File Customer,9 Lake St,Albany,US\n'})
        page.get_by_role('button', name='Import file').click()
        expect(page.get_by_text('1 job imported.')).to_be_visible()
        page.goto(origin + '/jobs', wait_until='domcontentloaded')
        page.get_by_label('Search jobs').fill('Mailbox maintenance')
        expect(page.get_by_role('link', name='Mailbox maintenance', exact=False)).to_be_visible()
        assert not errors, errors
        browser.close()

if __name__ == '__main__':
    main()
