"""Exercise a new Solo owner's launch checklist in the disposable browser lifecycle stack."""
import json
import os
import re
import subprocess
from urllib.parse import urlsplit
from uuid import uuid4

from playwright.sync_api import expect, sync_playwright


WEB = os.environ['FSM_WEB_ORIGIN'].rstrip('/')
SETUP = '10-Minute Launch Setup'
GUIDE_PATH = '/help/switching-imports'


def visit(page, path):
    response = page.goto(WEB + path)
    assert response and response.status == 200, f'{path} returned {response and response.status}'


def button(scope, name):
    return scope.get_by_role('button', name=name, exact=True)


def signup(page):
    visit(page, '/signup')
    page.get_by_label('Business name').fill('Lakeview Plumbing')
    page.get_by_label('Your name').fill('Sam Rivera')
    page.get_by_label('Email', exact=True).fill(f'lakeview-{uuid4().hex[:12]}@example.test')
    page.get_by_label('Password', exact=False).fill(uuid4().hex[:16])
    plan = page.get_by_role('combobox', name='Plan', exact=True)
    expect(plan.locator('option[value="Solo"]')).to_contain_text('Solo · $39/month')
    plan.select_option('Solo')
    button(page, 'Create workspace').click()
    expect(page).to_have_url(WEB + '/today')
    expect(page.get_by_role('heading', name=SETUP)).to_be_visible()
    print('Signed up for Solo and opened Today', flush=True)


def setup_and_import(page):
    visit(page, '/today/setup')
    wizard = page.get_by_role('region', name=SETUP)
    steps = wizard.get_by_role('listitem')
    expect(steps).to_have_count(8)
    clients = steps.filter(has=page.get_by_text('Clients and CSV import', exact=True))
    pricebook = steps.filter(has=page.get_by_text('Pricebook', exact=True))
    reviews = steps.filter(has=page.get_by_text('Google Review link', exact=True))
    for step in (clients, pricebook, reviews):
        expect(step).to_be_visible()
        expect(step).not_to_contain_text('Complete')
    button(wizard, 'Hide steps').click()
    expect(steps).to_have_count(0)
    assert page.evaluate("""() => localStorage.getItem(
        'fieldwork.setup.' + localStorage.getItem('fieldwork.workspace') + '.wizard')""") == 'true'
    page.reload()
    expect(button(wizard, 'Show steps')).to_have_attribute('aria-expanded', 'false')
    expect(steps).to_have_count(0)
    button(wizard, 'Show steps').click()
    expect(steps).to_have_count(8)

    visit(page, '/clients')
    count = page.get_by_role('heading', name='Client directory').locator('small')
    expect(count).to_have_text('0')
    page.get_by_role('link', name='Data tools').click()
    expect(page).to_have_url(WEB + '/clients/tools')
    page.get_by_label('Column preset').select_option(label='Jobber export')
    csv = (
        'Client First Name,Client Last Name,Main Email,Main Phone,Property Street 1,Property City,'
        'Property State,Property Zip Code,Property Country\r\n'
        'Alex,Moreno,alex@example.test,5185550112,48 Lake St,Albany,NY,12203,US\r\n'
        'Jordan,Chen,jordan@example.test,5185550183,20 Park Ave,Albany,NY,12208,US\r\n'
    )
    page.get_by_label('Customer file').set_input_files(
        {'name': 'jobber-clients.csv', 'mimeType': 'text/csv', 'buffer': csv.encode()})
    for name in ('Alex Moreno', 'Jordan Chen'):
        expect(page.get_by_role('row').filter(has_text=name)).to_contain_text('Ready')
    button(page, 'Import file').click()
    expect(page.get_by_role('status').filter(has_text='Import complete')).to_contain_text(
        '2 clients created and 0 updated.')
    visit(page, '/clients')
    expect(count).to_have_text('2')
    for name in ('Alex Moreno', 'Jordan Chen'):
        expect(page.get_by_role('link', name=re.compile(name))).to_be_visible()
    visit(page, '/today/setup')
    expect(clients).to_contain_text('Complete')

    visit(page, '/pricebook')
    button(page, 'New item').click()
    page.get_by_label('Item name').fill('Drain inspection')
    page.get_by_label('Type', exact=True).select_option('service')
    page.get_by_label('Unit cost (USD)').fill('65.00')
    button(page, 'Save item').click()
    expect(page.get_by_text('Drain inspection saved.', exact=True)).to_be_visible()
    visit(page, '/today/setup')
    expect(pricebook).to_contain_text('Complete')
    print('Eight setup steps persisted, imported two Jobber clients and created a service', flush=True)


def google_reviews(page):
    nav = page.get_by_role('navigation', name='Workspace navigation')
    nav.get_by_role('link', name='Google Reviews', exact=True).click()
    expect(page).to_have_url(WEB + '/marketing/retention')
    expect(page.get_by_role('heading', name='Google Reviews', exact=True, level=1)).to_be_visible()
    expect(page.get_by_role('navigation', name='Retention sections', include_hidden=True)).to_have_count(0)
    for name in ('Campaigns', 'Referrals'):
        expect(button(page, name)).to_have_count(0)
    url = page.get_by_label('Google Review link', exact=True)
    page.get_by_label('Business name', exact=True).fill('Lakeview Plumbing')
    url.fill('https://evil.example/review')
    button(page, 'Save review link').click()
    expect(page.get_by_role('alert').filter(has_text='valid HTTPS Google review link')).to_be_visible()
    url.fill('https://g.page/r/fieldwork-launch-test/review')
    button(page, 'Save review link').click()
    expect(page.get_by_text('Google Review link saved.', exact=True)).to_be_visible()
    visit(page, '/today/setup')
    step = page.get_by_role('listitem').filter(has=page.get_by_text('Google Review link', exact=True))
    expect(step).to_contain_text('Complete')
    print('Google Reviews rejected a foreign URL and saved the direct Google link', flush=True)



def set_language(page, language):
    visit(page, '/settings/language')
    page.get_by_role('combobox').select_option(language)
    button(page, 'Save language' if language == 'es' else 'Guardar idioma').click()
    expect(page.get_by_text('Idioma guardado.' if language == 'es' else 'Language saved.', exact=True)).to_be_visible()


def help_center(page):
    visit(page, '/help')
    expect(page).to_have_url(WEB + '/support')
    directory = page.locator('section[aria-labelledby="guide-directory"]')
    links = directory.get_by_role('link')
    expect(links).to_have_count(22)
    titles = links.evaluate_all('links => Object.fromEntries(links.map(a => [a.pathname, a.textContent]))')
    assert len(titles) == 22
    button(directory, 'Getting Started').click()
    expect(links).to_have_count(4)
    for row in directory.get_by_role('listitem').all():
        expect(row).to_contain_text('Getting Started')
    button(directory, 'All guides').click()
    expect(links).to_have_count(22)
    directory.get_by_role('searchbox').fill('Switch from another system')
    expect(links).to_have_count(1)
    links.click()
    expect(page).to_have_url(WEB + GUIDE_PATH)
    expect(page.get_by_role('heading', name='Import your customer list')).to_be_visible()
    article = page.get_by_role('article')
    expect(article.get_by_role('listitem')).to_have_count(4)
    expect(article.get_by_role('listitem').first).to_contain_text('Export customers')
    expect(article.locator('aside')).to_contain_text('Keep postal codes and phone numbers as text')
    expect(page.get_by_role('navigation', name='Related guides').get_by_role('link')).to_have_count(3)

    set_language(page, 'es')
    visit(page, '/support')
    expect(links).to_have_count(22)
    spanish = links.evaluate_all('links => Object.fromEntries(links.map(a => [a.pathname, a.textContent]))')
    assert spanish.keys() == titles.keys()
    assert all(spanish[path] and spanish[path] != titles[path] for path in titles), 'English guide title in Spanish directory'
    expect(button(directory, 'Primeros pasos')).to_be_visible()
    guide = directory.get_by_role('link', name='Cómo cambiar de sistema', exact=True)
    expect(guide).to_have_attribute('href', GUIDE_PATH)
    guide.click()
    expect(page).to_have_url(WEB + GUIDE_PATH)
    expect(page.get_by_role('heading', name='Importa tu lista de clientes')).to_be_visible()
    expect(page.get_by_text(re.compile(r'^Primeros pasos ·'))).to_be_visible()
    steps = article.get_by_role('listitem')
    expect(steps).to_have_count(4)
    for index, start in enumerate(('Exporta los clientes', 'En Herramientas de clientes', 'Revisa la vista previa', 'Inicia la importación')):
        expect(steps.nth(index)).to_contain_text(start)
    expect(article.locator('aside p')).to_contain_text('códigos postales y los teléfonos')
    related = page.get_by_role('navigation', name='Guías relacionadas').get_by_role('link')
    expect(related).to_have_count(3)
    for link in related.all():
        expect(link).to_have_text(spanish[link.get_attribute('href')])
    set_language(page, 'en')
    visit(page, '/support')
    expect(directory.get_by_role('link', name='Switch from another system')).to_be_visible()
    print('Help redirected to Support, filtered 22 guides and verified the Spanish directory and article', flush=True)


def settings_and_scope(page):
    destinations = {
        '/settings/payments': 'Stripe Connect',
        '/settings/subscription': 'Subscription',
        '/settings/accounting': 'Accounting connections',
        '/settings/email-routing': 'Email sender',
        '/settings/phone/routing': 'Business text messaging',
        '/marketing/retention': 'Google Reviews',
        '/today/setup': SETUP,
        '/clients/tools': 'Customer data tools',
        '/settings/imports/invoices': 'Invoice imports',
    }
    for path, heading in destinations.items():
        visit(page, '/settings')
        card = page.locator(f'.setting-card[href="{path}"]')
        expect(card).to_be_visible()
        card.click()
        expect(page).to_have_url(WEB + path)
        # Next can satisfy the click from its prefetched data. Also verify the full document.
        document = page.reload()
        assert document and document.status == 200, f'{path} returned {document and document.status}'
        expect(page.get_by_role('heading', name=heading, exact=True)).to_be_visible()
        if path == '/settings/payments':
            expect(page.get_by_text(re.compile(
                r'In addition to Stripe.s processing fees, Fieldwork charges [\d.]+%.* per card payment '
                r'and [\d.]+% per ACH payment \(capped at \$[\d.]+ per ACH payment\)'))).to_be_visible()
        elif path == '/settings/subscription':
            for plan, price in (('Solo', '39'), ('Crew', '99')):
                radio = page.get_by_role('radio', name=re.compile(rf'^{plan}\b'))
                expect(radio).to_be_visible()
                expect(page.locator('label').filter(has=radio)).to_contain_text(f'${price}/month')
        elif path == '/settings/accounting':
            provider = page.get_by_role('combobox', name='Accounting provider')
            expect(provider).to_have_value('qbo')
            expect(provider.get_by_role('option', name='QuickBooks Online')).to_have_count(1)
            expect(button(page, 'Connect organization')).to_be_enabled()
        elif path == '/settings/email-routing':
            expect(page.get_by_label('Reply-to address')).to_be_visible()
        elif path == '/settings/phone/routing':
            expect(page.get_by_text(re.compile(r'^Registration ·'))).to_be_visible()
        elif path == '/settings/imports/invoices':
            expect(page.get_by_label('Invoice CSV')).to_be_visible()

    disabled = {
        '/marketing': 'Marketing', '/bookkeeping': 'Bookkeeping', '/financial-services': 'Financial services',
        '/projects': 'Commercial projects', '/website': 'Website', '/marketplace': 'App Marketplace',
    }
    for path, heading in disabled.items():
        visit(page, path)
        expect(page.get_by_role('heading', name=heading, exact=True)).to_be_visible()
        expect(page.get_by_role('status').filter(has_text='This module is not enabled in Fieldwork.')).to_be_visible()
        expect(page.get_by_role('link', name='Back to Today')).to_have_attribute('href', '/today')
    page.set_viewport_size({'width': 390, 'height': 844})
    visit(page, '/today/setup')
    wizard = page.get_by_role('region', name=SETUP)
    expect(wizard.get_by_role('listitem')).to_have_count(8)
    button(wizard, 'Hide steps').click()
    expect(button(wizard, 'Show steps')).to_be_in_viewport()
    assert page.evaluate('document.documentElement.scrollWidth <= window.innerWidth'), 'Setup overflows the phone viewport'
    print('Opened nine Settings cards, six disabled modules and the mobile setup wizard', flush=True)


def verify_launch():
    origins = {os.environ[f'FSM_{app}_ORIGIN'].rstrip('/') for app in ('WEB', 'SITES', 'PORTAL')}
    assert all(urlsplit(origin).hostname in ('127.0.0.1', 'localhost', '::1') for origin in origins)
    assert all(os.environ[key] == 'simulator' for key in ('FSM_HUB_MAIL_MODE', 'FSM_QUOTE_MESSAGES_MODE'))
    label = subprocess.check_output(
        ['docker', 'inspect', '--format', '{{index .Config.Labels "fsm.disposable.mode"}}',
         os.environ['FSM_TEST_MAIL_CONTAINER']], text=True).strip()
    assert label == 'workspace', 'Run against the disposable browser workspace.'
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=os.getenv('FSM_CHROMIUM'))
        context = browser.new_context(viewport={'width': 1440, 'height': 900}, locale='en-US',
                                      timezone_id='Etc/UTC', service_workers='block')
        errors, server_errors, external = [], [], []
        context.on('weberror', lambda event: errors.append(str(event.error)))

        def response_seen(response):
            if 500 <= response.status < 600:
                server_errors.append(f'{response.status} {response.url.split("?")[0]}')

        def local_only(route):
            url = urlsplit(route.request.url)
            if url.scheme in ('http', 'https') and f'{url.scheme}://{url.netloc}' not in origins:
                external.append(url.netloc)
                route.abort()
            else:
                route.continue_()

        context.on('response', response_seen)
        context.route('**/*', local_only)
        page = context.new_page()
        expect.set_options(timeout=30000)
        try:
            signup(page)
            setup_and_import(page)
            google_reviews(page)
            help_center(page)
            settings_and_scope(page)
        finally:
            context.close()
            browser.close()
            print(json.dumps({'browserPageErrors': errors, 'http5xx': server_errors, 'externalRequests': external}), flush=True)
        assert not (errors or server_errors or external), (errors, server_errors, external)


if __name__ == '__main__':
    verify_launch()
