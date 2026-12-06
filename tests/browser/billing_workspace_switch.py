"""A sibling tab switches business while a deposit and regional settings form remain open."""
import os
import subprocess
from uuid import uuid4

from playwright.sync_api import expect, sync_playwright

from staff_transport import staff_graph


def sql(statement, **variables):
    command = ['docker', 'exec', '-i', os.environ['FSM_TEST_MAIL_CONTAINER'], 'psql',
               '-XqAt', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres']
    for key, value in variables.items():
        command.extend(['-v', key + '=' + value])
    return subprocess.check_output(command, input=statement, text=True).strip()


north = str(uuid4())
south = str(uuid4())
south_name = 'South office ' + south[:8]
origin = os.environ['FSM_WEB_ORIGIN']
customer = 'Workspace deposit ' + north[:8]
sql("""
    BEGIN;
    INSERT INTO tenants(id,display_name,country,currency,channel)
      VALUES (:'north','North office','US','USD','franchise'),(:'south',:'south_name','US','USD','franchise');
    INSERT INTO subscriptions(tenant_id,plan,state,commitment,valid_during,included_seats,regular_monthly_equivalent)
      SELECT id,'Plus','paid','month_to_month',tstzrange(now()-interval '1 day',NULL),5,49000
      FROM tenants WHERE id IN (:'north',:'south');
    INSERT INTO members(tenant_id,identity_id,role_key,state,display_name,activated_at)
      SELECT t.id,i.id,'owner','active','Linked owner',now() FROM tenants t CROSS JOIN identities i
      WHERE t.id IN (:'north',:'south') AND i.email=:'email';
    INSERT INTO policy_grant_scopes(tenant_id,contract_ref,capability,effective_during)
      SELECT id,:'north','linked_accounts',tstzrange(now()-interval '1 day',NULL)
      FROM tenants WHERE id IN (:'north',:'south');
    COMMIT;
""", north=north, south=south, south_name=south_name, email=os.environ['FSM_TEST_EMAIL'])


def regional_start(tenant):
    return sql("SELECT week_start FROM tenants WHERE id=:'tenant'", tenant=tenant)


def deposit_entries():
    return sql("SELECT count(*) FROM journal_entries WHERE tenant_id IN (:'a',:'b')", a=north, b=south)


def rejected(page, operation, button):
    with page.expect_response(lambda r: r.url.endswith('/api/staff/graphql')
                              and operation in (r.request.post_data or '')) as captured:
        button.click()
    response = captured.value
    assert response.status == 409 and response.json()['error']['code'] == 'WORKSPACE_CHANGED'
    expect(page.get_by_text('Your active workspace or team member changed.', exact=False)).to_be_visible()


with sync_playwright() as playwright:
    browser = playwright.chromium.launch(executable_path=os.environ.get('FSM_CHROMIUM'))
    context = browser.new_context()
    context.set_default_timeout(45000)
    expect.set_options(timeout=45000)
    region = context.new_page()
    region.goto(origin + '/login')
    for label, value in [('Workspace ID', north), ('Email', os.environ['FSM_TEST_EMAIL']),
                         ('Password', os.environ['FSM_TEST_PASSWORD'])]:
        region.get_by_label(label, exact=True).fill(value)
    region.get_by_role('button', name='Sign in', exact=True).click()
    region.wait_for_url('**/today')
    client = staff_graph(region, 'mutation($i:CreateClientInput!){createClient(input:$i){id}}', {
        'i': {'requestId': str(uuid4()), 'kind': 'company', 'displayName': customer},
    })['createClient']['id']

    region.goto(origin + '/settings/regional')
    week = region.get_by_label('First day of week')
    baseline = week.input_value()
    assert regional_start(south) == baseline
    changed = '7' if baseline != '7' else '1'
    week.select_option(changed)
    billing = context.new_page()
    billing.goto(origin + '/billing')
    deposit = billing.locator('form').filter(has=billing.get_by_role('heading', name='Customer deposit', exact=True))
    deposit.get_by_label('Billing customer', exact=True).select_option(client)
    deposit.get_by_label('Amount received').fill('12.50')
    deposit.get_by_label('Reference', exact=True).fill('Front office receipt')
    before = deposit_entries()

    switcher = context.new_page()
    switcher.goto(origin + '/accounts')
    switcher.get_by_role('button', name='Open ' + south_name, exact=True).click()
    switcher.wait_for_url('**/clients')

    rejected(region, 'updateRegionalSettings', region.get_by_role('button', name='Save regional settings'))
    rejected(billing, 'recordFinancialDeposit', deposit.get_by_role('button', name='Record customer deposit'))
    expect(deposit.get_by_label('Amount received')).to_have_value('12.50')
    assert regional_start(north) == regional_start(south) == baseline
    assert deposit_entries() == before

    # The explicit reload obtains the newly active business and its live preconditions.
    region.get_by_role('button', name='Reload latest settings').click()
    expect(week).to_have_value(baseline)
    week.select_option(changed)
    region.get_by_role('button', name='Save regional settings').click()
    expect(region.get_by_text('Regional settings saved.', exact=True)).to_be_visible()
    assert regional_start(south) == changed and regional_start(north) == baseline
    browser.close()
    print('Linked workspace switch rejected stale deposit and settings, then a refreshed edit changed only the active location.')
