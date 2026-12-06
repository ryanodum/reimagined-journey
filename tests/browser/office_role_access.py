"""Check that ordinary report navigation and saved Office URLs reflect actual grants."""
import os
import subprocess
from urllib.parse import urlparse
from uuid import uuid4
from playwright.sync_api import expect, sync_playwright

web = os.environ['FSM_WEB_ORIGIN'].rstrip('/')
assert urlparse(web).hostname in ('127.0.0.1', 'localhost', '::1')
tenant, password = os.environ['FSM_TEST_TENANT'], os.environ['FSM_TEST_PASSWORD']
owner = os.environ['FSM_TEST_EMAIL']
identities = [(str(uuid4()), 'manager'), (str(uuid4()), 'senior_field_crew')]
fixture = ['docker', 'exec', '-i', os.environ['FSM_TEST_MAIL_CONTAINER'], 'psql',
           '-X', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-v', 'tenant='+tenant]
seeded = []
try:
    for member, role in identities:
        subprocess.run([*fixture, '-v', 'member='+member, '-v', 'role='+role, '-v', 'owner='+owner],
            input="""BEGIN;
              INSERT INTO identities(id,email,password_hash)
                SELECT :'member', :'member'||'@office-qa.test', password_hash FROM identities WHERE email=:'owner';
              INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state,activated_at)
                VALUES (:'tenant', :'member', :'member', 'Office role regression', :'role', 'active',now());
              COMMIT;""", text=True, stdout=subprocess.DEVNULL, check=True)
        seeded.append(member)
    with sync_playwright() as playwright:
        expect.set_options(timeout=45000)
        browser = playwright.chromium.launch(executable_path=os.getenv('FSM_CHROMIUM'))
        for member, role in identities:
            page = browser.new_page()
            page.set_default_timeout(90000)
            page.goto(web+'/login')
            page.get_by_label('Workspace ID').fill(tenant)
            page.get_by_label('Email', exact=True).fill(member+'@office-qa.test')
            page.get_by_label('Password', exact=True).fill(password)
            page.get_by_role('button', name='Sign in', exact=True).click()
            page.wait_for_url('**/today')

            operations = []
            def observe(request):
                if urlparse(request.url).path == '/api/staff/graphql' and request.method == 'POST':
                    operations.append((request.post_data_json or {}).get('query', ''))
            page.on('request', observe)
            def denied(path, text, control):
                page.goto(web+path)
                expect(page.get_by_text(text, exact=True)).to_be_visible()
                expect(control).to_have_count(0)
            if role == 'manager':
                page.get_by_role('link', name='Reports', exact=True).first.click()
                expect(page.get_by_role('link', name='Revenue by postal area', exact=True)).to_be_visible()
                for name in ('Business insights', 'Scheduled emails', 'Custom reports'):
                    expect(page.get_by_role('link', name=name, exact=True)).to_have_count(0)
                page.get_by_role('link', name='Revenue by postal area', exact=True).click()
                expect(page.get_by_role('button', name='Apply filters')).to_be_visible()
                expect(page.get_by_role('link', name='Business insights', exact=True)).to_have_count(0)
                denied('/reports/insights', 'Business insights requires access to payments, invoices, requests, quotes and jobs.',
                       page.get_by_role('button', name='Apply filters'))
                denied('/reports/custom', 'Custom reports require access to the report builder and its source records.',
                       page.get_by_role('button', name='Generate'))
                denied('/reports/schedules', 'Scheduled report emails require access to the report scheduler in the App Marketplace.',
                       page.get_by_label('Schedule name'))
            else:
                denied('/quotes/new', 'Creating quotes requires quote creation permission.',
                       page.get_by_role('button', name='Create draft'))
                denied('/clients', 'Your role needs permission to view the client directory.',
                       page.get_by_role('link', name='Add client'))
                denied('/billing', 'Your role needs permission to view invoices.',
                       page.get_by_text('Overdue', exact=True))
            denied('/settings/exports', 'Workspace exports require administrator access and full access to the records being exported.',
                   page.get_by_role('button', name='Prepare workspace archive'))
            denied('/settings/security', 'Account security requires administrator access.',
                   page.get_by_role('link', name='Recover or reset your password'))
            prohibited = ['scheduledReportWorkspace', 'businessInsights(', 'securityStatus']
            if role == 'senior_field_crew':
                prohibited.extend(['staffClientDirectory', 'clientDirectory(search:'])
            for op in prohibited:
                assert all(op not in query for query in operations), (role, op)
            page.close()
        browser.close()
finally:
    for member in seeded:
        subprocess.run([*fixture, '-v', 'member='+member],
            input="UPDATE members SET state='deactivated',deactivated_at=now() WHERE tenant_id=:'tenant' AND id=:'member';",
            text=True, stdout=subprocess.DEVNULL, check=True)
