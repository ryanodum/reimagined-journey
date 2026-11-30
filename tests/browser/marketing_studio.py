"""Exercise brand, consent, draft creation, and the quarterly planner in the staff workspace."""
import os
from uuid import uuid4
from playwright.sync_api import sync_playwright, expect

with sync_playwright() as engine:
    browser = engine.chromium.launch(executable_path=os.environ.get("FSM_CHROMIUM"))
    try:
        page = browser.new_page(viewport={"width": 1280, "height": 900})
        page.set_default_navigation_timeout(120000)
        expect.set_options(timeout=45000)
        page.goto(os.environ["FSM_WEB_ORIGIN"] + "/marketing", wait_until="domcontentloaded")
        page.get_by_label("Workspace ID").fill(os.environ["FSM_TEST_TENANT"])
        page.get_by_label("Email", exact=True).fill(os.environ["FSM_TEST_EMAIL"])
        page.get_by_label("Password", exact=True).fill(os.environ["FSM_TEST_PASSWORD"])
        page.get_by_role("button", name="Sign in").click()
        page.wait_for_url("**/clients")
        page.get_by_role("link", name="Marketing", exact=True).click()
        expect(page.get_by_role("heading", name="Brand Center")).to_be_visible()
        page.get_by_label("Style", exact=True).select_option("friendly")
        page.get_by_label("Brand instructions").fill("Clearly explain seasonal garden work.")
        page.get_by_role("button", name="Save brand settings").click()
        expect(page.get_by_text("Brand settings saved.")).to_be_visible()
        page.get_by_role("button", name="Preview styles").click()
        expect(page.get_by_text("Voice previews ready.")).to_be_visible()
        page.get_by_role("button", name="Social publishing", exact=True).click()
        page.get_by_role("button", name="Connect Facebook and Instagram").click()
        page.get_by_role("button", name="Authorize local connection").click()
        page.wait_for_url("**/marketing?tab=social")
        page.get_by_role("button", name="Social publishing", exact=True).click()
        page.get_by_label("Post text").fill("Spring irrigation inspection")
        page.get_by_role("button", name="Save social draft").click()
        expect(page.get_by_text("Social draft saved.")).to_be_visible()
        page.get_by_role("button", name="Marketing calendar", exact=True).click()
        page.get_by_label("Line name").fill("Irrigation " + uuid4().hex[:6])
        page.get_by_role("button", name="Save business line").click()
        expect(page.get_by_text("Business line saved.")).to_be_visible()
        page.get_by_label("Content idea (optional)").fill("Winter irrigation maintenance")
        page.get_by_role("button", name="Generate quarterly plan").click()
        expect(page.get_by_text("Quarterly suggestions ready.")).to_be_visible()
        expect(page.locator(".studio-chip").first).to_be_visible()
        print("Brand settings, OAuth consent, social draft and quarterly calendar passed.")
    finally:
        browser.close()
