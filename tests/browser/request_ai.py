"""Exercise reviewable intake quote drafts and explicit automation configuration."""
import os
from uuid import uuid4
from playwright.sync_api import sync_playwright, expect

with sync_playwright() as pw:
    browser=pw.chromium.launch(executable_path=os.environ.get("FSM_CHROMIUM"))
    try:
        p=browser.new_page(viewport={"width":1360,"height":900})
        expect.set_options(timeout=45000)
        p.set_default_timeout(45000)
        origin=os.environ["FSM_WEB_ORIGIN"]; marker=uuid4().hex[:7]
        p.goto(origin+"/clients",wait_until="domcontentloaded")
        p.get_by_label("Workspace ID").fill(os.environ["FSM_TEST_TENANT"])
        p.get_by_label("Email",exact=True).fill(os.environ["FSM_TEST_EMAIL"])
        p.get_by_label("Password",exact=True).fill(os.environ["FSM_TEST_PASSWORD"])
        p.get_by_role("button",name="Sign in").click()
        p.wait_for_url("**/today")
        p.get_by_role("link", name="Clients", exact=True).click()
        p.get_by_role("link",name="Add client",exact=True).click()
        p.get_by_label("Name",exact=True).fill("Drafting Garden "+marker)
        p.get_by_label("Contact name").fill("Garden office")
        p.get_by_label("Email",exact=True).fill(marker+"@example.test")
        p.get_by_role("button",name="Create client",exact=True).click()
        p.wait_for_url("**/clients/*")
        p.get_by_role("button",name="Add property").click()
        p.get_by_label("Property label").fill("Garden studio")
        p.get_by_label("Street address").fill("21 Park Avenue")
        p.get_by_label("City").fill("Eugene")
        p.get_by_role("button",name="Save property").click()
        expect(p.get_by_text("Garden studio",exact=True)).to_be_visible()
        p.get_by_role("button",name="Record request",exact=True).click()
        summary="Seasonal pruning "+marker
        p.get_by_label("Summary").fill(summary)
        p.get_by_label("Property",exact=True).select_option(label="Garden studio")
        p.get_by_role("button",name="Save request").click()
        p.goto(origin+"/requests",wait_until="domcontentloaded")
        p.get_by_role("link",name=summary).click()
        p.get_by_role("button",name="Draft quote for review").click()
        p.get_by_role("link",name="Open quote for review").click()
        p.wait_for_url("**/quotes/*")
        p.goto(origin+"/requests/ai",wait_until="domcontentloaded")
        p.get_by_label("Draft quotes when new requests arrive").check()
        expect(p.get_by_role("button",name="Save request automation")).to_be_disabled()
        p.get_by_label("Request age in days").fill("30")
        p.get_by_label("I approve the selected drafting, notification and archive rules.").check()
        p.get_by_role("button",name="Save request automation").click()
        expect(p.get_by_text("Request automation settings saved.",exact=True)).to_be_visible()
        print("Request draft, quote review and opt-in automation settings passed.")
    finally:
        browser.close()
