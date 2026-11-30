"""Staff Pricebook assembly authoring and reversible historical quote CSV via the running workspace."""
import os
from uuid import uuid4
from playwright.sync_api import sync_playwright, expect

origin = os.environ["FSM_WEB_ORIGIN"].rstrip("/")
suffix = uuid4().hex[:8]
with sync_playwright() as p:
    browser = p.chromium.launch(executable_path=os.environ.get("FSM_CHROMIUM"))
    page = browser.new_page(viewport={"width": 1360, "height": 900})
    page.set_default_timeout(30000)
    page.goto(origin + "/login")
    page.get_by_label("Workspace ID").fill(os.environ["FSM_TEST_TENANT"])
    page.get_by_label("Email", exact=True).fill(os.environ["FSM_TEST_EMAIL"])
    page.get_by_label("Password").fill(os.environ["FSM_TEST_PASSWORD"])
    page.get_by_role("button", name="Sign in").click()
    page.wait_for_url("**/clients")
    page.goto(origin + "/pricebook")
    names = []
    for kind, cost in [("material", "10.00"), ("labor", "30.00")]:
        name = kind.title() + " " + suffix
        names.append(name)
        page.get_by_role("button", name="New item").click()
        page.get_by_label("Item name").fill(name)
        page.get_by_label("Type", exact=True).select_option(kind)
        page.get_by_label("Unit cost (USD)").fill(cost)
        page.get_by_role("button", name="Save item").click()
        expect(page.get_by_text(name + " saved.")).to_be_visible()
    page.get_by_role("button", name="New item").click()
    page.get_by_label("Item name").fill("Installation " + suffix)
    page.get_by_label("Type", exact=True).select_option("assembly")
    page.get_by_label("Default markup (%)").fill("20")
    for index, (name, quantity) in enumerate(zip(names, ["2", "1"])):
        page.get_by_role("button", name="Add component").click()
        page.get_by_label("Component", exact=True).nth(index).select_option(label=name)
        page.get_by_label("Quantity", exact=True).nth(index).fill(quantity)
    expect(page.get_by_text("60.00 USD · Cost 50.00 USD")).to_be_visible()
    page.get_by_role("button", name="Save item").click()
    expect(page.get_by_text("Installation " + suffix + " saved.")).to_be_visible()
    page.set_viewport_size({"width": 390, "height": 844})
    page.get_by_role("button", name="Quote imports").click()
    csv = "quoteNumber,clientEmail,currency,itemName,quantity,unitPriceMinor\nQ-" + suffix + ",avery@example.test,USD,Install,1,6000\n"
    page.get_by_label("Quote CSV").set_input_files({"name":"history.csv","mimeType":"text/csv","buffer":csv.encode()})
    page.get_by_role("button", name="Validate CSV").click()
    expect(page.get_by_text("Validated 1 row. Review the batch before importing.")).to_be_visible()
    row = page.locator(".quote-import-item").first
    row.get_by_role("button", name="Import quotes").click()
    expect(row.get_by_text("Committed · 1 quote")).to_be_visible()
    row.get_by_role("button", name="Revert batch").click()
    row.get_by_role("button", name="Confirm revert").click()
    expect(row.get_by_text("Reverted · 1 quote")).to_be_visible()
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    browser.close()
