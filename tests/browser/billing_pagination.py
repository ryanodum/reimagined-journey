"""Exercise off-page invoices, customer choices, allocations and batch print through the staffed office."""
import os
from datetime import date
from uuid import uuid4

from playwright.sync_api import expect, sync_playwright
from staff_transport import staff_graph

expect.set_options(timeout=30000)
origin = os.environ['FSM_WEB_ORIGIN'].rstrip('/')
today = date.today().isoformat()
uid = lambda: str(uuid4())
with sync_playwright() as playwright:
    browser = playwright.chromium.launch(executable_path=os.environ.get('FSM_CHROMIUM'))
    page = browser.new_page(viewport={'width': 1320, 'height': 900})
    page.set_default_timeout(30000)
    page.goto(origin + '/login')
    for label, key in [('Workspace ID', 'TENANT'), ('Email', 'EMAIL'), ('Password', 'PASSWORD')]:
        page.get_by_label(label, exact=True).fill(os.environ['FSM_TEST_' + key])
    page.get_by_role('button', name='Sign in').click()
    page.wait_for_url('**/today')

    # Set up the minimum two pages of invoices, plus an off-page customer for the picker.
    group = uid()[:7]
    for n in range(26):
        customer_name = f'Page {group} customer {n:02d}'
        client_id = staff_graph(page, 'mutation($i:CreateClientInput!){createClient(input:$i){id}}',
            {'i': {'requestId': uid(), 'displayName':customer_name, 'kind':'person'}})['createClient']['id']
        if n==0:
            other_id,other_name=client_id,customer_name
    withdrawn_name='Withdrawn draft '+group
    withdrawn=staff_graph(page,'mutation($i:CreateClientInput!){createClient(input:$i){id revision}}',
        {'i':{'requestId':uid(),'kind':'person','displayName':withdrawn_name}})['createClient']
    other=staff_graph(page,'mutation($i:FinancialIssue!){issueFinancialInvoice(input:$i)}',{'i':{
        'commandId':uid(),'clientId':other_id,'issuedOn':today,'currency':'USD','lines':[
            {'description':'Separate account','quantity':'1','unitPriceMinor':'2800','taxable':False}]}})['issueFinancialInvoice']
    prop=staff_graph(page,'mutation($i:CreatePropertyInput!){createProperty(input:$i){id}}',{'i':{
        'requestId':uid(),'clientId':client_id,'addressLine':'14 Example Street','city':'Portland','countryCode':'US'}})['createProperty']['id']
    invoices = {}
    for n in range(27):
        result = staff_graph(page,'mutation($i:FinancialIssue!){issueFinancialInvoice(input:$i)}',
            {'i': {'commandId':uid(), 'clientId':client_id, 'propertyId':prop, 'issuedOn':today, 'currency':'USD',
                   'lines':[{'description':f'Page repair {n}', 'quantity':'1','unitPriceMinor':'1500','taxable':False}]}})['issueFinancialInvoice']
        invoices[result['number']] = result['id']
    # A newer invoice for another fixture customer sorts first when searching this cohort.
    unrelated=staff_graph(page,'mutation($i:FinancialIssue!){issueFinancialInvoice(input:$i)}',{'i':{
        'commandId':uid(),'clientId':other_id,'issuedOn':today,'currency':'USD',
        'lines':[{'description':'Unrelated newer delivery','quantity':'1','unitPriceMinor':'4700','taxable':False}]
    }})['issueFinancialInvoice']
    hub_queries = []
    def observe(req):
        if '/api/staff/graphql' in req.url:
            hub_queries.append((req.post_data_json or {}).get('query', ''))
    page.on('request', observe)
    page.goto(origin + '/billing')
    listing = page.locator('.invoice-list')
    listing.get_by_label('Find invoice').fill(customer_name)
    expect(listing.locator('.billing-range')).to_have_text('1–25 / 27')
    first = listing.locator('tbody button').first.inner_text()
    listing.get_by_role('button', name=first, exact=True).click()
    list_pages = page.get_by_role('navigation', name='Invoice pages', exact=True)
    list_pages.get_by_role('button', name='Next', exact=True).click()
    expect(listing.locator('.billing-range')).to_have_text('26–27 / 27')
    focus = page.locator('.invoice-focus > small')
    expect(focus).to_contain_text(first)
    last = listing.locator('tbody button').last.inner_text()
    listing.get_by_role('button', name=last, exact=True).click()
    listing.get_by_label('Find invoice').fill(last)
    expect(listing.locator('.billing-range')).to_have_text('1–1 / 1')
    listing.get_by_label('Find invoice').fill(customer_name)
    expect(listing.locator('.billing-range')).to_have_text('1–25 / 27')
    expect(focus).to_contain_text(last)
    page.reload()
    expect(focus).to_contain_text(last)
    expect(listing.locator('.billing-range')).to_have_text('1–25 / 27')
    listing.get_by_label('Find invoice').fill(first)
    expect(listing.locator('.billing-range')).to_have_text('1–1 / 1')
    expect(focus).to_contain_text(last)
    expect(page.get_by_text('The selected invoice is outside the current filters.')).to_be_visible()
    expect(page.get_by_role('heading',name='Record a received payment',exact=False)).to_contain_text(last)
    assert ('invoice=' + invoices[last]) in page.url
    assert first not in page.get_by_role('heading',name='Record a received payment',exact=False).inner_text()
    listing.get_by_label('Find invoice').fill(customer_name)
    expect(focus).to_contain_text(last)
    expect(listing.locator('.billing-range')).to_have_text('1–25 / 27')
    # A bookmarked A filtered to a distinct customer B must never silently receive B's financial controls.
    page.goto(origin+'/billing?invoice='+invoices[last]+'&search='+other['number'])
    expect(listing.locator('.billing-range')).to_have_text('1–1 / 1')
    expect(listing.locator('tbody')).to_contain_text(other_name)
    expect(focus).to_contain_text(last)
    cash=page.get_by_role('heading',name='Record a received payment',exact=False)
    expect(cash).to_contain_text(customer_name)
    expect(cash).not_to_contain_text(other_name)
    expect(page.get_by_role('heading',name='Invoice history',exact=False)).to_contain_text(last)
    expect(page.get_by_text('The selected invoice is outside the current filters.')).to_be_visible()
    page.get_by_role('button',name='Clear selected invoice').click()
    expect(focus).to_contain_text(other['number'])
    expect(cash).to_contain_text(other_name)
    assert 'invoice=' not in page.url
    page.goto(origin+'/billing?invoice='+uid()+'&search='+other['number'])
    expect(listing.locator('tbody')).to_contain_text(other_name)
    expect(page.get_by_text('Invoice unavailable.',exact=True)).to_be_visible()
    expect(cash).to_have_count(0)
    listing.get_by_role('button',name=other['number'],exact=True).click()
    expect(cash).to_contain_text(other_name)
    form = page.locator('form#new-invoice')
    form.get_by_label('Search · Customer', exact=True).fill(customer_name)
    form.get_by_label('Customer', exact=True).select_option(client_id)
    form.get_by_label('Item description').fill('Keep draft contents')
    search_customer=form.get_by_label('Search · Customer',exact=True)
    search_customer.fill('')
    expect(search_customer).to_be_focused()
    expect(form.get_by_label('Customer',exact=True).locator('option')).to_have_count(26)
    expect(search_customer).to_be_focused()
    search_customer.fill(group)
    expect(form.get_by_label('Item description')).to_have_value('Keep draft contents')
    expect(form.get_by_label('Customer', exact=True)).to_have_value(client_id)

    search_customer.fill(withdrawn_name)
    form.get_by_label('Customer',exact=True).select_option(withdrawn['id'])
    form.get_by_label('Item description').fill('Draft for withdrawn customer')
    form.get_by_label('Unit price',exact=False).fill('48.75')
    staff_graph(page,'mutation($i:SetClientArchivedInput!){setClientArchived(input:$i){id}}',
        {'i':{'requestId':uid(),'clientId':withdrawn['id'],'expectedRevision':withdrawn['revision'],'archived':True}})
    search_customer.fill(customer_name)
    expect(form.get_by_text('The selected record is no longer available. Choose another.')).to_be_visible()
    expect(form.get_by_label('Customer',exact=True)).to_have_value('')
    expect(form.get_by_label('Item description')).to_have_value('Draft for withdrawn customer')
    expect(form.get_by_label('Unit price',exact=False)).to_have_value('48.75')
    expect(form.get_by_role('button',name='Issue invoice',exact=True)).to_be_disabled()
    form.get_by_label('Customer',exact=True).select_option(client_id)
    expect(form.get_by_role('button',name='Issue invoice',exact=True)).to_be_enabled()
    page.get_by_role('button', name='Batches', exact=True).click()
    delivery = page.locator('section.wf-card').filter(has=page.get_by_role('heading', name='Invoice delivery', exact=True))
    def scoped_delivery(response, after, search=customer_name):
        req=response.request
        if '/api/staff/graphql' not in response.url or req.method!='POST': return False
        body=req.post_data_json or {}; inputs=body.get('variables',{}).get('input',{})
        return ('financialInvoicePage' in body.get('query','') and inputs.get('status')=='delivery'
                and inputs.get('search')==search and bool(inputs.get('after'))==after)
    search_delivery = delivery.get_by_label('Find invoices to deliver')
    broad_search = f'Page {group} customer'
    with page.expect_response(lambda response: scoped_delivery(response, False, broad_search)) as broad_delivery:
        search_delivery.fill(broad_search)
    broad_result = broad_delivery.value.json()
    assert not broad_result.get('errors'), broad_result.get('errors')
    assert broad_result['data']['result']['items'][0]['id'] == unrelated['id']
    expect(delivery.get_by_label(unrelated['number'], exact=False)).to_be_visible()
    # Capture the first rendered interaction state after real user input. Previous
    # customer rows and their cursor must become unavailable while lookup settles.
    search_delivery.evaluate('''input => {
        input.addEventListener('input', () => requestAnimationFrame(() => {
            const container = input.closest('section');
            const next = [...container.querySelectorAll('button')].find(button => button.textContent.trim() === 'Next');
            window.deliverySearchState = { cursorEnabled: !!next && !next.disabled,
                selectableRows: container.querySelectorAll('form input[name=invoice]:not(:disabled)').length };
        }), { once: true });
    }''')
    with page.expect_response(lambda response: scoped_delivery(response,False)) as filtered_delivery:
        search_delivery.fill(customer_name)
    initial_result=filtered_delivery.value.json()
    assert not initial_result.get('errors'),initial_result.get('errors')
    initial=initial_result['data']['result']
    assert len(initial['items'])==25 and initial['nextCursor']
    assert all(row['clientId']==client_id for row in initial['items'])
    assert initial['items'][0]['id']==invoices[first]
    page.wait_for_function('window.deliverySearchState !== undefined')
    observed_search=page.evaluate('window.deliverySearchState')
    assert observed_search=={'cursorEnabled':False,'selectableRows':0}, f'Stale invoice delivery controls after filter input: {observed_search}'
    expect(delivery.get_by_label(unrelated['number'], exact=False)).to_have_count(0)
    first_row = delivery.get_by_label(first, exact=False).locator('xpath=../..')
    expect(first_row).to_contain_text('Email delivery needs a billing contact')
    expect(first_row.get_by_role('link', name='Review client contacts')).to_have_attribute('href', f'/clients/{client_id}#contacts')
    delivery.get_by_label(first, exact=False).check()
    with page.expect_response(lambda response: scoped_delivery(response,True)) as second_delivery:
        delivery.get_by_role('button', name='Next', exact=True).click()
    second_result=second_delivery.value.json()
    assert not second_result.get('errors'),second_result.get('errors')
    second=second_result['data']['result']
    assert len(second['items'])==2 and second['nextCursor'] is None
    assert all(row['clientId']==client_id for row in second['items'])
    assert {row['id'] for row in initial['items']+second['items']}==set(invoices.values())
    delivery.get_by_label(last, exact=False).check()
    expect(delivery.get_by_text('2 selected across pages',exact=True)).to_be_visible()
    delivery.get_by_role('button',name='Clear selection').click()
    expect(delivery.get_by_label(last,exact=False)).not_to_be_checked()
    delivery.get_by_role('button',name='Previous',exact=True).click()
    expect(delivery.get_by_label(first,exact=False)).not_to_be_checked()
    delivery.get_by_label(first,exact=False).check()
    delivery.get_by_role('button',name='Next',exact=True).click()
    delivery.get_by_label(last,exact=False).check()
    with page.expect_response(lambda r:'printInvoiceBatch' in (r.request.post_data or '') and '/api/staff/graphql' in r.url) as printed:
        delivery.get_by_role('button', name='Prepare print files').click()
    print_result = printed.value.json()
    assert not print_result.get('errors'), print_result.get('errors')
    result = print_result['data']['printInvoiceBatch']
    assert set(result['invoiceIds']) == {invoices[first], invoices[last]}
    expect(delivery.get_by_role('button',name='Download invoices')).to_be_visible()

    allocation = page.locator('section.wf-card').filter(has=page.get_by_role('heading', name='Allocate one payment'))
    allocation.get_by_label('Search · Paying customer', exact=True).fill(customer_name)
    allocation.get_by_label('Paying customer', exact=True).select_option(client_id)
    allocation.get_by_label(first+' allocation', exact=False).fill('2')
    allocation.get_by_role('navigation',name='Customer invoice allocation pages').get_by_role('button',name='Next').click()
    allocation.get_by_label(last+' allocation', exact=False).fill('3')
    expect(allocation.get_by_text('2 selected across pages',exact=True)).to_be_visible()
    allocation.get_by_label('Principal received').fill('5')
    with page.expect_response(lambda r:'allocateInvoicePayment' in (r.request.post_data or '') and '/api/staff/graphql' in r.url) as paid:
        allocation.get_by_role('button',name='Record allocated payment').click()
    assert paid.value.json()['data']['allocateInvoicePayment']['creditMinor']=='0'
    for number, expected in [(first,'1300'),(last,'1200')]:
        detail=staff_graph(page,'query($id:ID!){financialInvoiceDetail(invoiceId:$id)}',{'id':invoices[number]})['financialInvoiceDetail']
        assert detail['outstandingMinor'] == expected
    # Customer proof and direct delivery retain an invoice outside the initial options.
    for path in ['invoice-content','invoice-delivery']:
        page.goto(origin+'/'+path)
        page.get_by_label('Search · Invoice',exact=True).fill(last)
        page.get_by_label('Invoice',exact=True).select_option(invoices[last])
        if path=='invoice-content':
            expect(page.get_by_role('heading',name='Customer-visible attachments')).to_be_visible()
        else:
            expect(page.get_by_role('heading',name=last,exact=True)).to_be_visible()
            page.get_by_role('button',name='Payment terms',exact=True).click()
            page.get_by_label('Apply to').select_option('client')
            page.get_by_label('Search · Client',exact=True).fill(customer_name)
            page.get_by_label('Client',exact=True).select_option(client_id)
            page.get_by_label('Payment term',exact=True).select_option('45')
            page.get_by_role('button',name='Save payment terms').click()
            expect(page.get_by_text('Payment terms saved.',exact=True)).to_be_visible()
            expect(page.locator('li').filter(has_text=customer_name)).to_contain_text('45')
    assert not any('financialWorkspace' in q or 'billingBatchWorkspace' in q for q in hub_queries)
    browser.close()
print('Bounded invoice search, filtered totals, persistent off-page selection, customer choice, two-page print and allocated payment passed.')
