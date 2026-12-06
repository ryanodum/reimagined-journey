"""Retry committed billing commands through Chromium and merge two regional-settings edits."""
import os
import re
from uuid import uuid4
from playwright.sync_api import expect, sync_playwright
from staff_transport import staff_graph

origin = os.environ["FSM_WEB_ORIGIN"]
pattern = "**/api/staff/graphql"


def drop_first_reply(page, operation):
    calls = []

    def inspect(route):
        payload = route.request.post_data_json
        if operation + "(" not in payload["query"]:
            return route.continue_()
        response = route.fetch()
        data = response.json()
        assert response.ok and not data.get("errors"), data.get("errors")
        calls.append((payload["variables"]["i"]["commandId"], data["data"][operation]))
        if len(calls) == 1:
            return route.abort()
        route.fulfill(response=response)
    page.route(pattern, inspect)
    return calls, inspect


with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=os.environ.get("FSM_CHROMIUM"))
    context = browser.new_context()
    page = context.new_page()
    page.set_default_timeout(30000)
    page.goto(origin + "/login")
    for caption, key in [("Workspace ID", "TENANT"), ("Email", "EMAIL"), ("Password", "PASSWORD")]:
        page.get_by_label(caption, exact=True).fill(os.environ["FSM_TEST_" + key])
    page.get_by_role("button", name="Sign in").click()
    page.wait_for_url("**/today")
    customer = "Acknowledgement " + uuid4().hex[:8]
    client = staff_graph(page, "mutation($i:CreateClientInput!){createClient(input:$i){id}}", {
        "i": {"requestId": str(uuid4()), "kind": "company", "displayName": customer},
    })["createClient"]["id"]
    page.goto(origin + "/billing")

    def select_customer(container, label):
        select = container.get_by_label(label, exact=True)
        expect(select).to_be_visible()
        if not select.locator('option[value="' + client + '"]').count():
            search = container.get_by_label("Search · " + label, exact=True)
            if search.is_visible():
                search.fill(customer)
        select.select_option(client)

    form = page.locator("#new-invoice")
    def fill_invoice():
        select_customer(form, "Customer")
        form.get_by_label("Item description").fill("Controlled repair")
        form.get_by_label("Unit price", exact=False).fill("120")
    fill_invoice()
    issue = form.get_by_role("button", name="Issue invoice", exact=True)
    invoices, intercept = drop_first_reply(page, "issueFinancialInvoice")
    issue.click()
    expect(page.get_by_text("Connection interrupted.", exact=False)).to_be_visible()
    expect(form.get_by_label("Unit price", exact=False)).to_have_value("120")
    storage_keys = page.evaluate("Object.keys(sessionStorage).filter(k => k.startsWith('fsm.billing.command.'))")
    assert len(storage_keys) == 1 and re.fullmatch(r"fsm\.billing\.command\.[a-f0-9]{64}", storage_keys[0])
    assert page.evaluate("k => sessionStorage.getItem(k)", storage_keys[0]) == invoices[0][0]
    # A real reload creates a new JS realm; the reconstructed unchanged intent must still replay.
    page.reload()
    fill_invoice()
    issue.click()
    expect(page.get_by_text("Invoice issued.", exact=True)).to_be_visible()
    assert len(invoices) == 2 and invoices[0] == invoices[1], invoices
    assert page.evaluate("k => sessionStorage.getItem(k)", storage_keys[0]) is None
    page.unroute(pattern, intercept)
    find = page.locator(".invoice-list").get_by_label("Find invoice")
    find.fill(customer)
    expect(page.locator(".invoice-list tbody tr")).to_have_count(1)
    expect(page.locator(".invoice-list tbody tr").first).to_contain_text(invoices[0][1]["number"])

    deposit = page.locator("form").filter(has=page.get_by_role("heading", name="Customer deposit", exact=True))
    select_customer(deposit, "Billing customer")
    def fill_deposit():
        deposit.get_by_label("Amount received").fill("35")
        deposit.get_by_label("Reference", exact=True).fill("Counter receipt")
    fill_deposit()
    credits, intercept = drop_first_reply(page, "recordFinancialDeposit")
    record = deposit.get_by_role("button", name="Record customer deposit")
    record.click()
    expect(page.get_by_text("Connection interrupted.", exact=False)).to_be_visible()
    expect(deposit.get_by_label("Amount received")).to_have_value("35")
    record.click()
    expect(page.get_by_text("Deposit recorded.", exact=True)).to_be_visible()
    expect(deposit.get_by_label("Amount received")).to_have_value("")
    expect(deposit.get_by_label("Reference", exact=True)).to_have_value("")
    assert len(credits) == 2 and credits[0] == credits[1]
    # An explicitly re-entered identical payment after receipt is a fresh intent.
    fill_deposit()
    record.click()
    expect(deposit.get_by_label("Amount received")).to_have_value("")
    assert len(credits) == 3 and credits[2][0] != credits[0][0] and credits[2][1] != credits[0][1]
    page.unroute(pattern, intercept)
    page.get_by_role("button", name=invoices[0][1]["number"], exact=True).click()
    expect(page.locator("select[name=credit] option").filter(has_text="$35.00")).to_have_count(2)

    # A payment split across the invoice and customer credit must return the same posting on replay.
    page.get_by_role("button", name="Batches", exact=True).click()
    batch = page.locator("section.wf-card").filter(has=page.get_by_role("heading", name="Allocate one payment"))
    select_customer(batch, "Paying customer")
    batch.get_by_label(invoices[0][1]["number"] + " allocation",exact=False).fill("8")
    batch.get_by_label("Principal received").fill("10")
    batch.get_by_label("Reference").fill("Partial allocation")
    allocated, intercept = drop_first_reply(page, "allocateInvoicePayment")
    post = batch.get_by_role("button",name="Record allocated payment")
    post.click()
    expect(page.get_by_text("Connection interrupted.",exact=False)).to_be_visible()
    post.click()
    expect(batch.get_by_label("Principal received")).to_have_value("")
    assert len(allocated) == 2 and allocated[0] == allocated[1] and allocated[0][1]["creditMinor"] == "200"
    page.unroute(pattern,intercept)
    invoice = staff_graph(page,"query($id:ID!){financialInvoiceDetail(invoiceId:$id)}",{"id":invoices[0][1]["id"]})["financialInvoiceDetail"]
    assert invoice["outstandingMinor"] == "11200"

    # Both tabs edit the same tenant settings under ordinary authenticated sessions.
    a = page
    b = context.new_page()
    a.goto(origin + "/settings/regional")
    b.goto(origin + "/settings/regional")
    week_a = a.get_by_label("First day of week")
    week_b = b.get_by_label("First day of week")
    clock_b = b.get_by_label("Clock", exact=False)
    original_week = week_a.input_value()
    original_clock = clock_b.input_value()
    next_week, stale_week = [str(n) for n in range(1, 8) if str(n) != original_week][:2]
    next_clock = "12" if original_clock == "24" else "24"
    def save(tab):
        tab.get_by_role("button", name="Save regional settings").click()
        expect(tab.get_by_text("Regional settings saved.", exact=True)).to_be_visible()
    week_a.select_option(next_week)
    save(a)
    clock_b.select_option(next_clock)
    save(b)
    expect(week_b).to_have_value(next_week)
    a.reload()
    expect(a.get_by_label("Clock", exact=False)).to_have_value(next_clock)
    expect(week_a).to_have_value(next_week)
    week_a.select_option(original_week)
    save(a)
    week_b.select_option(stale_week)
    b.get_by_role("button", name="Save regional settings").click()
    expect(b.get_by_role("alert").filter(has_text="Another administrator changed")).to_be_visible()
    b.get_by_role("button",name="Reload latest settings").click()
    expect(week_b).to_have_value(original_week)
    clock_b.select_option(original_clock)
    save(b)
    b.close()
    browser.close()
    print("Browser verified single issuance/credit after lost replies, fresh intentional deposits, and concurrent settings merge/conflict recovery.")
