"""Replay one customer's request through approval, field completion and payment on local simulators.

Run pnpm test:service-lifecycle from the repository root for a disposable, seeded workspace.
To run on an existing local test workspace, supply its origins and role logins.
Set FSM_TEST_DISPATCH_EMAIL and FSM_TEST_FIELD_EMAIL to those members. The test uses the standard
demo password unless FSM_TEST_DISPATCH_PASSWORD or FSM_TEST_FIELD_PASSWORD is supplied.
"""
import hashlib
import json
import os
import re
import subprocess
import time
from datetime import datetime, timedelta
from pathlib import Path
from urllib.parse import parse_qs, urlsplit
from uuid import UUID, uuid4
from zoneinfo import ZoneInfo

from playwright.sync_api import expect, sync_playwright

tenant = str(UUID(os.environ['FSM_TEST_TENANT']))
web, sites, hub, mobile = (os.environ[f'FSM_{app}_ORIGIN'].rstrip('/')
                           for app in ('WEB', 'SITES', 'PORTAL', 'MOBILE'))
container = os.environ['FSM_TEST_MAIL_CONTAINER']
assert re.fullmatch(r'[a-f0-9]{12,64}', container)
assert all(urlsplit(origin).hostname in ('127.0.0.1', 'localhost', '::1') for origin in (web, sites, hub, mobile))
run_id = uuid4().hex[:12]
name = 'Garden lifecycle ' + run_id
email = 'garden-' + run_id + '@example.test'
title = 'Tap repair ' + run_id
line = 'Garden tap replacement'
photo = Path(__file__).resolve().parents[2] / 'tests/runtime/fixtures/inspection-flower.jpg'


def sql(statement, **params):
    args = ['docker', 'exec', '-i', container, 'psql', '-XqAt', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1']
    for key, value in {'tenant': tenant, 'email': email, **params}.items():
        args.extend(['-v', key + '=' + value])
    return subprocess.run(args, input=statement, text=True, capture_output=True, check=True).stdout.strip()


def mailbox(query, **params):
    deadline = time.monotonic() + 60
    while time.monotonic() < deadline:
        body = sql(query, **params)
        match = re.search(r'https?://[^\s]+', body)
        if match:
            url = match.group()
            assert url.startswith(hub + '/'), 'Simulator email pointed outside this Client Hub.'
            return url
        time.sleep(.25)
    raise AssertionError('No matching email arrived in the local mailbox.')


def sign_in(page, origin, role, field=False):
    page.goto(origin if field else origin + '/login')
    address = (os.getenv('FSM_TEST_ADMIN_EMAIL', os.environ['FSM_TEST_EMAIL']) if role == 'ADMIN'
               else os.environ['FSM_TEST_' + role + '_EMAIL'])
    button(page, 'Company code').click()
    page.get_by_role('textbox', name='Company code', exact=True).fill(tenant)
    for label, value in [('Email', address),
                         ('Password', os.getenv('FSM_TEST_' + role + '_PASSWORD', os.environ['FSM_TEST_PASSWORD']))]:
        page.get_by_label(label, exact=True).fill(value)
    button(page, 'Sign in').click()
    if field:
        expect(page.get_by_role('heading', name='Your day', exact=True)).to_be_visible()
    else:
        page.wait_for_url('**/today')


def button(page, name):
    return page.get_by_role('button', name=name, exact=True)


def verify_lifecycle():
    label = subprocess.check_output(['docker', 'inspect', '--format', '{{index .Config.Labels "fsm.disposable.mode"}}',
                                     container], text=True).strip()
    assert label == 'workspace', 'A disposable local workspace database is required.'
    assert all(os.getenv(key) != 'production' for key in ('FSM_HUB_MAIL_MODE', 'FSM_QUOTE_MESSAGES_MODE'))
    assert sql("""SELECT coalesce(bool_and(credential_ref LIKE 'simulator:%'),false)
                  FROM payment_gateways WHERE tenant_id=:'tenant' AND enabled""") == 't'
    assessment = sql("""SELECT l.public_token FROM intake_links l JOIN booking_forms f
                         ON (l.tenant_id,l.form_id)=(f.tenant_id,f.id)
                         WHERE l.tenant_id=:'tenant' AND f.slug='request-an-assessment' LIMIT 1""")
    assert assessment, 'Seed the public assessment form.'
    tech = sql("""SELECT m.display_name FROM members m JOIN identities i ON m.identity_id=i.id
                  WHERE m.tenant_id=:'tenant' AND i.email=:'tech' AND m.role_key='field_crew' AND m.state='active'""",
               tech=os.environ['FSM_TEST_FIELD_EMAIL'])
    assert tech, 'Seed an active field crew member.'
    today = datetime.now(ZoneInfo('Etc/UTC')).date()
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=os.getenv('FSM_CHROMIUM'))
        expect.set_options(timeout=30000)
        errors = []
        server_errors = []
        def record_response(response):
            if 500 <= response.status < 600:
                server_errors.append(f'{response.status} {urlsplit(response.url).path}')

        def persona(phone=False):
            ctx = browser.new_context(viewport={'width': 390 if phone else 1440, 'height': 900},
                                      locale='en-US', timezone_id='Etc/UTC')
            ctx.on('weberror', lambda event: errors.append(str(event.error)))
            ctx.on('response', record_response)
            return ctx.new_page()

        customer, dispatch, field, admin = persona(True), persona(), persona(True), persona()
        customer.goto(sites + '/book/' + assessment)
        customer.get_by_label('Full name').fill(name)
        customer.get_by_label('Email', exact=True).fill(email)
        customer.get_by_label('Search for your address').fill('1 Main')
        customer.get_by_role('button', name='1 Main Street', exact=False).click()
        button(customer, 'Continue').click()
        expect(customer.get_by_role('heading', name='Site details', exact=True)).to_be_visible()
        button(customer, 'Continue').click()  # Optional property photos on the published assessment.
        expect(customer.get_by_role('heading', name='Choose an appointment', exact=True)).to_be_visible()
        customer.get_by_label('Appointment date').fill((today + timedelta(days=2)).isoformat())
        customer.get_by_role('radio').first.check()
        with customer.expect_response(lambda r: r.url.endswith('/requests')) as submission:
            button(customer, 'Send request').click()
        assert submission.value.status == 201
        request_id = str(UUID(submission.value.json()['requestId']))
        reference = 'REQ-' + UUID(request_id).hex[:10].upper()
        receipt = customer.get_by_text(reference, exact=True)
        expect(receipt).to_be_visible()
        customer.reload()
        expect(receipt).to_be_visible()
        print('Customer submitted assessment and reopened receipt', request_id, flush=True)

        sign_in(dispatch, web, 'DISPATCH')
        dispatch.goto(web + '/requests/' + request_id)
        client_href = dispatch.get_by_role('link', name='Open client').get_attribute('href')
        client_id = str(UUID(client_href.rsplit('/', 1)[1]))
        button(dispatch, 'Confirm assessment').click()
        expect(button(dispatch, 'Complete assessment')).to_be_visible()
        button(dispatch, 'Draft quote for review').click()
        dispatch.get_by_role('link', name='Open quote for review').click()
        expect(dispatch.get_by_role('heading', name='Line items')).to_be_visible()
        while button(dispatch, 'Remove item').count():
            button(dispatch, 'Remove item').first.click()
        button(dispatch, 'Add custom item').click()
        dispatch.get_by_label('Item name').fill(line)
        dispatch.get_by_label('Unit price (USD)').fill('125')
        button(dispatch, 'Settings').click()
        dispatch.get_by_label('Require a signature').check()
        button(dispatch, 'Save quote').click()
        expect(dispatch.get_by_text('Quote saved.', exact=True)).to_be_visible()
        dispatch.get_by_text('Send quote', exact=True).click()
        recipient = dispatch.get_by_role('combobox', name='Recipient', exact=True)
        recipient.select_option(index=1)
        button(dispatch, 'Send to customer').click()
        expect(dispatch.get_by_text('Quote queued for delivery.')).to_be_visible()
        quote_link = mailbox("""SELECT body FROM quote_delivery_sim_mailbox
                                WHERE tenant_id=:'tenant' AND recipient=:'email' ORDER BY received_at DESC LIMIT 1""")
        customer.goto(quote_link)
        proposal = customer.get_by_role('article')
        expect(proposal).to_contain_text(line)
        button(proposal, 'Approve quote').click()
        customer.get_by_label('Full name').fill(name)
        customer.get_by_role('checkbox', name='I approve this quote and agree to its terms.').check()
        button(proposal, 'Confirm approval').click()
        expect(proposal.get_by_text('Your approval has been sent.')).to_be_visible()
        print('Customer approved delivered $125 proposal', flush=True)

        dispatch.reload()
        dispatch.get_by_text('Convert to job', exact=True).click()
        button(dispatch, 'Create job').click()
        created_job = dispatch.get_by_role('link', name='Open created job')
        expect(created_job).to_be_visible()
        job_id = str(UUID(created_job.get_attribute('href').rsplit('/', 1)[1]))
        created_job.click()
        dispatch.get_by_text('Edit job details', exact=True).click()
        dispatch.get_by_label('Job title').fill(title)
        dispatch.get_by_role('checkbox', name=tech, exact=True).check()
        button(dispatch, 'Save job').click()
        expect(dispatch.get_by_role('heading', name=title, exact=True)).to_be_visible()
        dispatch.get_by_role('link', name='Schedule work').click()
        dispatch.get_by_label('Service date').fill(today.isoformat())
        expect(dispatch.get_by_label(re.compile(r'Start time \(.+\)'))).to_be_visible()
        button(dispatch, 'Add visit').click()
        expect(dispatch.get_by_text('Changes saved.', exact=True)).to_be_visible()
        dispatch.goto(web + '/schedule')
        dispatch.get_by_label('Schedule date').fill(today.isoformat())
        button(dispatch, 'Day').click()
        expect(button(dispatch, 'Open ' + title).first).to_be_visible()
        print('Dispatcher opened converted job, assigned field technician and scheduled visit', job_id, flush=True)

        sign_in(field, mobile, 'FIELD', field=True)
        button(field, 'Open ' + title).click()
        field.get_by_label('Visit note', exact=True).fill('Garden tap replaced and tested.')
        with field.expect_file_chooser() as chooser:
            button(field, 'Add photo').click()
        chooser.value.set_files(photo)
        expect(field.get_by_text('1 photos selected', exact=True)).to_be_visible()
        button(field, 'Save note').click()
        button(field, 'Finish visit').click()
        expect(field.get_by_text(re.compile(r'office can (review billing|issue an invoice)', re.I))).to_be_visible()
        button(field, 'Complete visit').click()
        expect(field.get_by_text('Visit completed', exact=True).first).to_be_visible()
        print('Field technician saved note and photo and completed assigned visit', flush=True)

        sign_in(admin, web, 'ADMIN')
        admin.goto(web + '/jobs/' + job_id)
        expect(admin.get_by_text('1 / 1 completed', exact=True)).to_be_visible()
        admin.goto(web + '/billing?section=batches')
        admin.get_by_role('checkbox', name=re.compile(re.escape(title))).check()
        button(admin, 'Create drafts').click()
        saved = admin.get_by_text(re.compile(r'INV-[0-9]+ saved as draft\.'))
        expect(saved).to_be_visible()
        number = re.search(r'INV-[0-9]+', saved.inner_text()).group()
        delivery = admin.locator('section.wf-card').filter(has=admin.get_by_role('heading', name='Invoice delivery', exact=True))
        delivery.get_by_label('Find invoices to deliver').fill(number)
        invoice_check = delivery.get_by_role('checkbox', name=re.compile(re.escape(number)))
        expect(invoice_check).to_be_visible()
        invoice_id = str(UUID(invoice_check.input_value()))
        contact = delivery.get_by_role('link', name='Review client contacts')
        expect(contact).to_be_visible()
        assert contact.get_attribute('href') == client_href + '#contacts'
        contact.click()
        row = admin.locator('#contacts .detail-row').filter(has_text=email)
        row.get_by_role('button', name='Edit', exact=True).click()
        admin.get_by_role('checkbox', name='Billing contact', exact=True).check()
        button(admin, 'Save contact').click()
        expect(row).to_contain_text('Billing contact')
        admin.go_back()
        delivery.get_by_label('Find invoices to deliver').fill(number)
        expect(delivery.get_by_text('Billing contacts without Client Hub access', exact=False)).to_be_visible()
        contact.click()
        row.get_by_role('button', name='Edit', exact=True).click()
        admin.get_by_role('checkbox', name='Client Hub access', exact=True).check()
        button(admin, 'Save contact').click()
        expect(row).to_contain_text('Hub access')
        admin.go_back()
        expect(button(admin, 'Batches')).to_have_attribute('aria-current', 'page')
        delivery.get_by_label('Find invoices to deliver').fill(number)
        invoice_check.check()
        button(delivery, 'Email selected invoices').click()
        expect(admin.get_by_text('1 billing contacts selected for delivery. 0 invoices skipped.')).to_be_visible()
        invoice_link = mailbox("""SELECT body_text FROM fsm_hub_mail.local_mailbox
                                  WHERE tenant_id=:'tenant' AND recipient=:'email' AND subject LIKE '%'||:'number'
                                  ORDER BY delivered_at DESC LIMIT 1""", number=number)
        params = parse_qs(urlsplit(invoice_link).query)
        assert params == {'tenant': [tenant], 'kind': ['invoice'], 'document': [invoice_id]}
        print('Batch posted invoice and delivered scoped link', number, flush=True)

        # A fresh context makes the account-level sign-in and document return mandatory.
        payer = persona(True)
        payer.goto(invoice_link)
        payer.get_by_label('Email address', exact=True).fill(email)
        button(payer, 'Email my sign-in link').click()
        expect(payer.get_by_text('If your email is on file, your sign-in link is on its way.')).to_be_visible()
        payer.goto(mailbox("""SELECT body_text FROM fsm_hub_mail.local_mailbox
                              WHERE tenant_id=:'tenant' AND recipient=:'email' AND subject ILIKE '%sign-in%'
                              ORDER BY delivered_at DESC LIMIT 1"""))
        expect(payer.get_by_role('heading', name='Invoice ' + number, exact=True)).to_be_visible()
        expect(payer.get_by_role('region', name='Invoice details')).to_contain_text(line)
        button(payer, 'Continue to card payment').click()
        button(payer, 'Approve payment').click()
        expect(payer.get_by_role('status', name='Payment confirmed')).to_be_visible()
        payer.reload()
        expect(payer.get_by_role('status', name='Payment confirmed')).to_be_visible()
        payer.get_by_role('button', name='All documents', exact=False).click()
        receipt_list = payer.locator('section').filter(
            has=payer.get_by_role('heading', name='Payment receipts', exact=True))
        receipt_list.get_by_role('button', name=re.compile(r'R-.*125\.00')).click()
        expect(payer.get_by_role('heading', name=re.compile(r'Payment receipt R-', re.I))).to_be_visible()
        printable = payer.get_by_role('link', name='Open printable PDF')
        href = printable.get_attribute('href')
        pdf_query = parse_qs(urlsplit(href).query)
        assert pdf_query.get('kind') == ['receipt']
        receipt_id = str(UUID(pdf_query['id'][0]))
        with payer.context.expect_event('response', predicate=lambda r: r.url == hub + href) as opened:
            printable.click()
        assert opened.value.ok and opened.value.headers['content-type'].startswith('application/pdf')
        pdf_bytes = bytes(payer.evaluate('''async href => {
          const res = await fetch(href);
          if (!res.ok) throw new Error('Receipt download failed');
          return Array.from(new Uint8Array(await res.arrayBuffer()));
        }''', href))
        receipt_text = subprocess.run(['pdftotext', '-', '-'], input=pdf_bytes, capture_output=True,
                                      check=True).stdout.decode()
        assert all(label in receipt_text for label in ('Payment receipt', name, number, '125.00'))
        receipt_sha = hashlib.sha256(pdf_bytes).hexdigest()
        payer.goto(hub + '/?tenant=' + tenant)
        button(payer, 'Account menu').click()
        button(payer, 'Appointments').click()
        past = payer.locator('section').filter(has=payer.get_by_role('heading', name='Past appointments'))
        expect(past.locator('article').filter(has_text=title)).to_be_visible()
        admin.goto(web + '/billing?search=' + number)
        expect(admin.get_by_role('row').filter(has_text=number)).to_contain_text(re.compile(r'\$125\.00.*\$0\.00.*paid', re.I))
        admin.goto(web + '/reports/payment-transactions')
        admin.get_by_label('Find client').fill(name)
        admin.get_by_role('combobox', name='Client', exact=True).select_option(client_id)
        button(admin, 'Apply filters').click()
        expect(admin.get_by_text('1 matching row', exact=True)).to_be_visible()
        expect(admin.get_by_role('row').filter(has_text=name)).to_contain_text('125.00')
        admin.goto(web + '/history/invoice/' + invoice_id)
        expect(admin.get_by_text(re.compile('issued → paid')).first).to_be_visible()
        proof = sql("""SELECT count(DISTINCT a.id),count(l.id),min(a.amount_minor),sum(l.debit_minor),sum(l.credit_minor)
                       FROM payment_allocations a JOIN payments p ON (p.tenant_id,p.id)=(a.tenant_id,a.payment_id)
                       JOIN journal_entries e ON (e.tenant_id,e.id)=(p.tenant_id,p.posted_entry_id)
                       JOIN journal_lines l ON (l.tenant_id,l.entry_id)=(e.tenant_id,e.id)
                       WHERE a.tenant_id=:'tenant' AND a.invoice_id=:'invoice' AND a.client_id=:'client'
                         AND e.event_type='payment.settled' AND e.posted""", invoice=invoice_id, client=client_id)
        assert proof == '1|2|12500|12500|12500', proof
        linked = sql('''SELECT p.id,e.id FROM payment_allocations a
                        JOIN payments p ON (p.tenant_id,p.id)=(a.tenant_id,a.payment_id)
                        JOIN journal_entries e ON (e.tenant_id,e.id)=(p.tenant_id,p.posted_entry_id)
                        JOIN payment_receipts r ON (r.tenant_id,r.payment_id)=(p.tenant_id,p.id)
                        JOIN financial_receipt_files f ON (f.tenant_id,f.receipt_id)=(r.tenant_id,r.id)
                        WHERE a.tenant_id=:'tenant' AND a.invoice_id=:'invoice' AND p.client_id=:'client'
                          AND r.id=:'receipt' AND f.refund_id IS NULL AND encode(digest(f.pdf,'sha256'),'hex')=:'sha' ''',
                     invoice=invoice_id, client=client_id, receipt=receipt_id, sha=receipt_sha)
        payment_id, journal_id = (str(UUID(x)) for x in linked.split('|'))
        browser.close()
        assert not errors and not server_errors, (errors, server_errors)
        print(json.dumps({'requestId':request_id, 'jobId':job_id, 'invoice':number, 'invoiceId':invoice_id,
                          'receiptId':receipt_id,'paymentId':payment_id,'journalId':journal_id,'receiptPdfBytes':len(pdf_bytes),
                          'settlementAllocations':1,'journalLines':2,'debitMinor':12500,'creditMinor':12500,
                          'browserPageErrors':errors, 'http5xx':server_errors}), flush=True)


if __name__ == '__main__':
    verify_lifecycle()
