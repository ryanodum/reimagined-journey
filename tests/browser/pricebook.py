"""Staff Pricebook assembly authoring and reversible historical quote CSV via the running workspace."""
import os
import subprocess
from urllib.parse import urlparse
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
    page.wait_for_url("**/today")
    page.goto(origin + "/pricebook")
    names = []
    for kind, cost in [("material", "20.00"), ("labor", "20.00")]:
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
        page.get_by_label("Markup override (%)", exact=True).nth(index).fill("100" if index == 0 else "0")
        group = page.get_by_role("group", name=f"Component {index + 1}: {name}", exact=True)
        expect(group.get_by_role("button", name=f"Remove {name} (component {index + 1})", exact=True)).to_be_visible()
    first_component = page.get_by_label("Component", exact=True).first
    first_component.select_option(label=names[1])
    for ordinal in (1, 2):
        expect(page.get_by_role("button", name=f"Remove {names[1]} (component {ordinal})", exact=True)).to_have_count(1)
    first_component.select_option(label=names[0])
    expect(page.get_by_text("100.00 USD · Cost 60.00 USD")).to_be_visible()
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
    page.goto(origin + "/quotes/new")
    page.get_by_label("Find a customer").fill("Avery Morgan")
    page.get_by_role("combobox", name="Customer", exact=True).select_option(label="Avery Morgan")
    page.get_by_role("button", name="Create draft").click()
    page.get_by_role("button", name="Choose from pricebook").click()
    page.locator("label").filter(has_text="Pricebook item").locator("select").select_option(label="Installation " + suffix + " · assembly")
    price = page.get_by_label("Unit price (USD)", exact=True)
    expect(price).to_have_value("100.00")
    page.get_by_role("button", name="Save quote").click()
    expect(page.get_by_text("Quote saved.", exact=True)).to_be_visible()
    expect(price).to_have_value("100.00")
    page.reload()
    expect(price).to_have_value("100.00")
    page.get_by_label("Item name").fill("Installation " + suffix + " updated")
    page.get_by_role("button", name="Save quote").click()
    expect(page.get_by_text("Quote saved.", exact=True)).to_be_visible()
    page.get_by_role("link", name="Customer preview", exact=True).click()
    expect(page.get_by_role("article").get_by_text("$100.00", exact=True).first).to_be_visible()
    page.get_by_role("link", name="Back to quote").click()
    expect(price).to_have_value("100.00")
    quote_url = page.url
    assert urlparse(origin).hostname in ("localhost", "127.0.0.1")
    editor_email = str(uuid4()) + "@quote-editor.test"
    editor_id = str(uuid4())
    subprocess.run(["docker", "exec", "-i", os.environ["FSM_TEST_MAIL_CONTAINER"], "psql", "-U", "postgres",
                    "-v", "ON_ERROR_STOP=1", "-v", "tenant="+os.environ["FSM_TEST_TENANT"],
                    "-v", "owner_email="+os.environ["FSM_TEST_EMAIL"], "-v", "editor_email="+editor_email,
                    "-v", "editor_id="+editor_id], input="""
      INSERT INTO identities(email,password_hash) SELECT :'editor_email',password_hash FROM identities WHERE email=:'owner_email';
      INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state)
        SELECT :'tenant',:'editor_id',id,'Field quote editor','manager','active' FROM identities WHERE email=:'editor_email';
      INSERT INTO member_permissions(tenant_id,member_id,capability,action,scope,effect,changed_by)
        SELECT m.tenant_id,:'editor_id',p.capability,p.action,'all',p.effect,m.id
        FROM members m JOIN identities i ON i.id=m.identity_id
        CROSS JOIN (VALUES ('pricing','read','deny'),('quotes','read','allow'),('quotes','edit','allow')) AS p(capability,action,effect)
        WHERE m.tenant_id=:'tenant' AND i.email=:'owner_email';
    """, text=True, check=True, capture_output=True)
    editor = browser.new_page()
    editor.goto(origin + "/login")
    editor.get_by_label("Workspace ID").fill(os.environ["FSM_TEST_TENANT"])
    editor.get_by_label("Email", exact=True).fill(editor_email)
    editor.get_by_label("Password").fill(os.environ["FSM_TEST_PASSWORD"])
    editor.get_by_role("button", name="Sign in").click()
    editor.wait_for_url("**/today")
    editor.goto(quote_url)
    expect(editor.get_by_label("Item name")).to_have_value("Installation " + suffix + " updated")
    expect(editor.get_by_label("Unit price (USD)", exact=True)).to_have_count(0)
    editor.get_by_label("Item name").fill("Reviewed installation " + suffix)
    editor.get_by_role("button", name="Save quote").click()
    expect(editor.get_by_text("Quote saved.", exact=True)).to_be_visible()
    page.reload()
    expect(page.get_by_label("Item name")).to_have_value("Reviewed installation " + suffix)
    expect(price).to_have_value("100.00")
    browser.close()
