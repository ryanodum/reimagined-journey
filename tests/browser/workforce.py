"""Exercise the staff time, payroll and job-cost surfaces over real authenticated GraphQL."""
import os
from uuid import uuid4
from playwright.sync_api import sync_playwright, expect

origin = os.environ["FSM_WEB_ORIGIN"].rstrip("/")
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
    page.goto(origin + "/workforce")
    # Use distinct years when run more than once against a shared local test workspace.
    year = 2030 + int(uuid4().hex[:6],16) % 4000
    d = str(year) + "-04-10"
    entry = page.locator("form").filter(has=page.get_by_role("heading",name="Log time"))
    entry.get_by_label("Start (device time)").fill(d+"T08:00")
    entry.get_by_label("End (device time)").fill(d+"T12:00")
    entry.get_by_label("Note").fill("Morning installation")
    entry.get_by_role("button", name="Save time").click()
    expect(page.get_by_text("Time saved.",exact=True)).to_be_visible()
    page.get_by_label("Select General for approval").check()
    page.get_by_role("button",name="Approve selected entries").click()
    expect(page.get_by_text("Time approved.",exact=True)).to_be_visible()
    page.get_by_role("button",name="Payroll",exact=True).click()
    page.get_by_label("First day").fill(d)
    page.get_by_role("button",name="Create period").click()
    expect(page.get_by_text("Period created.",exact=True)).to_be_visible()
    page.get_by_role("button",name="Prepare payroll").click()
    expect(page.get_by_text("Pay period prepared.",exact=True)).to_be_visible()
    expect(page.get_by_role("cell",name="4 h",exact=True)).to_be_visible()
    page.once("dialog", lambda dialog: dialog.accept())
    page.get_by_role("button",name="Confirm payroll paid").click()
    expect(page.get_by_text("Payroll marked paid.",exact=True)).to_be_visible()
    page.get_by_role("button",name="Job costs",exact=True).click()
    expect(page.get_by_role("heading",name="Job profitability")).to_be_visible()
    category = page.locator("form").filter(has=page.get_by_role("heading", name="New expense category"))
    category.get_by_label("Name",exact=True).fill("Work consumables")
    category.get_by_label("Accounting code").fill("work-"+uuid4().hex[:7])
    category.get_by_role("button", name="Add category").click()
    expect(page.get_by_text("Expense category saved.",exact=True)).to_be_visible()
    browser.close()
