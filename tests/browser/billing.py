"""Issue and revise a staged project through the staff billing workspace."""
import os
from uuid import uuid4
from playwright.sync_api import sync_playwright, expect

uid = lambda: str(uuid4())
origin=os.environ["FSM_WEB_ORIGIN"].rstrip("/")
with sync_playwright() as p:
    browser=p.chromium.launch(executable_path=os.environ.get("FSM_CHROMIUM"))
    page=browser.new_page(viewport={"width":1320,"height":900})
    page.set_default_timeout(30000)
    page.goto(origin+"/login")
    page.get_by_label("Workspace ID").fill(os.environ["FSM_TEST_TENANT"])
    page.get_by_label("Email",exact=True).fill(os.environ["FSM_TEST_EMAIL"])
    page.get_by_label("Password").fill(os.environ["FSM_TEST_PASSWORD"])
    page.get_by_role("button",name="Sign in").click()
    page.wait_for_url("**/clients")
    def create(name, kind, values):
        response=page.request.post(origin+"/api/staff/graphql",headers={"Origin":origin},data={"query":"mutation($i:"+kind+"!){"+name+"(input:$i){id}}","variables":{"i":{"requestId":uid(),**values}}})
        data=response.json()
        assert "errors" not in data, data
        return data["data"][name]["id"]
    customer=create("createClient","CreateClientInput",{"displayName":"Billing project "+uid()[:6],"kind":"person"})
    prop=create("createProperty","CreatePropertyInput",{"clientId":customer,"addressLine":"10 Brook Way","city":"Portland","countryCode":"US","label":"Main office"})
    job=create("createJob","CreateJobInput",{"clientId":customer,"propertyId":prop,"kind":"one_off","title":"Warehouse repair "+uid()[:8],"lines":[{"description":"Scope","quantity":"1","unitPriceMinor":"100000","unitCostMinor":"0"}]})
    page.goto(origin+"/billing")
    page.get_by_role("button",name="Progress billing").click()
    page.get_by_label("One-off job").select_option(job)
    deposit=page.locator("form").filter(has=page.get_by_role("heading",name="Record a collected deposit"))
    deposit.get_by_label("Amount (USD)").fill("200.00")
    deposit.get_by_label("Receipt reference").fill("Project deposit")
    deposit.get_by_role("button",name="Record deposit").click()
    expect(page.get_by_text("Deposit recorded.",exact=True)).to_be_visible()
    schedule=page.locator("form").filter(has=page.get_by_role("heading",name="Create a payment schedule"))
    schedule.get_by_label("Apply a collected deposit").select_option(index=1)
    schedule.get_by_label("Amount (USD)").fill("300.00")
    schedule.get_by_role("button",name="Create schedule").click()
    expect(page.get_by_text("Progress schedule created.",exact=True)).to_be_visible()
    page.get_by_role("button",name="Issue installment").click()
    expect(page.get_by_text("Installment issued.",exact=True)).to_be_visible()
    scope=page.locator("form").filter(has=page.get_by_role("heading",name="Revise approved scope"))
    scope.get_by_label("Price change before tax (USD)").fill("200")
    scope.get_by_label("Reason").fill("Approved extended scope")
    scope.get_by_role("button",name="Apply scope revision").click()
    expect(page.get_by_text("Approved scope revised.",exact=True)).to_be_visible()
    expect(page.get_by_role("heading",name="Approved scope $1,200.00")).to_be_visible()
    completion=page.get_by_role("row").filter(has_text="Completion")
    expect(completion.get_by_role("cell",name="$700.00",exact=True)).to_be_visible()
    completion.get_by_role("button",name="Issue installment").click()
    expect(completion.get_by_role("cell",name="issued",exact=True)).to_be_visible()
    page.get_by_role("button",name="Statements").click()
    page.get_by_label("Customer",exact=True).select_option(customer)
    expect(page.get_by_role("heading",name="Balance $1,000.00")).to_be_visible()
    page.get_by_role("button",name="Check trial balance").click()
    expect(page.get_by_text("USD · Debits",exact=False)).to_be_visible()
    with page.expect_download() as statement_download:
        page.get_by_role("button",name="Export statement PDF").click()
    assert statement_download.value.suggested_filename.startswith("Statement-")
    from pathlib import Path
    assert Path(statement_download.value.path()).read_bytes().startswith(b"%PDF-")
    names=["Batch replacement "+uid()[:8],"Batch inspection "+uid()[:8]]
    for title in names:
        batch_job=create("createJob","CreateJobInput",{"clientId":customer,"propertyId":prop,"kind":"one_off","title":title,"lines":[{"description":"Inspection","quantity":"1","unitPriceMinor":"3000","unitCostMinor":"0"}]})
        create("setJobStatus","JobStatusInput",{"jobId":batch_job,"expectedVersion":1,"status":"requires_invoicing"})
    page.get_by_role("button",name="Batches",exact=True).click()
    for title in names:
        page.get_by_label(title,exact=False).check()
    page.get_by_label("Combine selected jobs",exact=False).check()
    page.get_by_role("button",name="Create drafts").click()
    saved=page.get_by_text("saved as draft.",exact=False)
    expect(saved).to_be_visible()
    import re
    number=re.search(r"INV-[0-9]+",saved.inner_text()).group(0)
    page.get_by_label(number,exact=False).check()
    page.get_by_role("button",name="Prepare print files").click()
    for label in ["Download invoices","Download mailing labels"]:
        with page.expect_download() as printed:
            page.get_by_role("button",name=label).click()
        assert Path(printed.value.path()).read_bytes().startswith(b"%PDF-")
    print("Staff billing browser passed deposit, scope revision, frozen installment and balanced statement.")
    browser.close()
