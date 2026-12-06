"""Apply account terms, issue an invoice, deliver it and enable the two overdue rules."""
import os
from uuid import uuid4
from staff_transport import staff_graph, drop_read_after_commit
from playwright.sync_api import expect, sync_playwright

origin = os.environ["FSM_WEB_ORIGIN"]
with sync_playwright() as p:
    browser = p.chromium.launch(executable_path=os.environ.get("FSM_CHROMIUM"))
    owner = browser.new_page()
    owner.set_default_timeout(90000)
    owner.goto(origin + "/login", wait_until="domcontentloaded")
    owner.get_by_label("Workspace ID").fill(os.environ["FSM_TEST_TENANT"])
    owner.get_by_label("Email", exact=True).fill(os.environ["FSM_TEST_EMAIL"])
    owner.get_by_label("Password").fill(os.environ["FSM_TEST_PASSWORD"])
    owner.get_by_role("button", name="Sign in", exact=True).click()
    owner.wait_for_url("**/today")
    suffix = uuid4().hex[:10]
    client_name = "Delivery client " + suffix
    recipient = "billing-" + suffix + "@example.test"
    result = staff_graph(owner, "mutation($input:CreateClientInput!){createClient(input:$input){id}}", {
        "input": {"requestId": str(uuid4()), "displayName": client_name, "kind": "person",
                  "contact": {"displayName": "Billing recipient", "billingContact": True,
                              "hubAccess": True, "emailAllowed": True,
                              "methods": [{"kind": "email", "value": recipient}]}}
    })
    assert result["createClient"]["id"]
    owner.goto(origin + "/invoice-delivery", wait_until="domcontentloaded")
    owner.get_by_role("button", name="Payment terms", exact=True).click()
    owner.get_by_label("Apply to").select_option("residential")
    owner.locator("form select").last.select_option("15")
    owner.get_by_role("button", name="Save payment terms").click()
    expect(owner.get_by_role("status")).to_have_text("Payment terms saved.")
    owner.get_by_role("button", name="Overdue reminders", exact=True).click()
    owner.locator('[name=first]').fill("7")
    owner.locator('[name=second]').fill("21")
    owner.get_by_role("button", name="Save reminders").click()
    expect(owner.get_by_role("status")).to_have_text("Overdue reminders saved.")
    owner.goto(origin + "/billing", wait_until="domcontentloaded")
    form = owner.locator("form").filter(has=owner.get_by_role("heading", name="New invoice", exact=True))
    form.locator("select").first.select_option(label=client_name)
    form.get_by_label("Item description", exact=True).fill("Irrigation inspection")
    form.get_by_label("Unit price", exact=False).fill("190")
    with owner.expect_response(lambda r: "/api/staff/graphql" in r.url and
                               "issueFinancialInvoice" in (r.request.post_data or "")) as issued:
        form.get_by_role("button", name="Issue invoice").click()
    invoice = issued.value.json()["data"]["issueFinancialInvoice"]
    assert invoice["id"]
    expect(owner.get_by_text("Invoice issued.", exact=True)).to_be_visible()
    owner.get_by_role("link", name="Delivery and payment terms").click()
    picker = owner.get_by_label("Invoice",exact=True)
    picker.select_option(invoice["id"])
    contacts = owner.get_by_label("Billing recipient")
    expect(contacts.locator('option').filter(has_text=recipient)).to_have_count(1)
    value = contacts.locator('option').filter(has_text=recipient).get_attribute("value")
    contacts.select_option(value)
    owner.get_by_label("Customer message").fill("Your irrigation inspection is complete.")
    owner.get_by_label("Attach a PDF copy").check()
    calls, intercept = drop_read_after_commit(owner, "deliverInvoice", "invoiceDeliveryWorkspace(")
    send = owner.get_by_role("button", name="Send invoice", exact=True)
    send.click()
    expect(owner.get_by_role("status")).to_have_text("Invoice queued for delivery.")
    expect(owner.get_by_role("alert").filter(has_text="latest financial activity")).to_be_visible()
    expect(send).to_be_disabled()
    expect(contacts).to_have_value("")
    owner.get_by_role("button",name="Refresh financial activity").click()
    expect(owner.locator('td').filter(has_text=recipient)).to_have_count(1)
    assert calls == {"writes": 1, "reads": 2}, calls
    owner.unroute("**/api/staff/graphql",intercept)
    browser.close()
print("Owner configured terms, issued a standalone invoice, queued a customized PDF delivery and set two reminders.")
