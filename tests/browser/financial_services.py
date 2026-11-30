"""Exercise owner reauthentication and the local lender/issuing transports through the staff workspace."""
import os
from playwright.sync_api import expect, sync_playwright

with sync_playwright() as p:
    browser = p.chromium.launch(executable_path=os.environ.get("FSM_CHROMIUM"))
    owner = browser.new_page()
    owner.set_default_timeout(90000)
    origin = os.environ["FSM_WEB_ORIGIN"]
    password = os.environ["FSM_TEST_PASSWORD"]
    owner.goto(origin + "/login", wait_until="domcontentloaded")
    owner.get_by_label("Workspace ID").fill(os.environ["FSM_TEST_TENANT"])
    owner.get_by_label("Email", exact=True).fill(os.environ["FSM_TEST_EMAIL"])
    owner.get_by_label("Password").fill(password)
    owner.get_by_role("button", name="Sign in", exact=True).click()
    owner.wait_for_url("**/clients")
    owner.goto(origin + "/financial-services", wait_until="domcontentloaded")
    owner.get_by_role("button", name="Capital", exact=True).click()
    owner.get_by_role("button", name="Check lender offers").click()
    expect(owner.get_by_text("Fixed fee", exact=False).first).to_be_visible()
    owner.get_by_role("button", name="Treasury and spend cards").click()

    transfers = owner.locator("form").filter(has=owner.get_by_role("button", name="Request transfer"))
    transfers.get_by_label("Transfer amount (USD)").fill("125.50")
    transfers.get_by_label("Confirm owner password").fill(password)
    transfers.get_by_role("button", name="Request transfer").click()
    expect(owner.get_by_role("status")).to_contain_text("Transfer requested")
    expect(owner.get_by_text("$125.50 ·", exact=False)).to_be_visible()

    card = owner.locator("form").filter(has=owner.get_by_role("heading", name="Card ending 2571"))
    card.get_by_label("Daily limit (USD)").fill("800.00")
    card.get_by_label("Freeze this card").check()
    card.get_by_label("Confirm owner password").fill(password)
    card.get_by_role("button", name="Save card controls").click()
    expect(owner.get_by_role("status")).to_contain_text("Spend controls saved")
    new_card = owner.locator("form").filter(has=owner.get_by_role("button", name="Issue physical card"))
    new_card.get_by_label("Confirm owner password").fill(password)
    new_card.get_by_role("button", name="Issue physical card").click()
    expect(owner.get_by_role("status")).to_contain_text("Physical card requested")
    owner.reload()
    owner.get_by_role("button", name="Treasury and spend cards").click()
    expect(card.get_by_label("Daily limit (USD)")).to_have_value("800.00")
    expect(card.get_by_label("Freeze this card")).to_be_checked()
    expect(owner.get_by_role("heading", name="Card ending", exact=False)).to_have_count(2)
    browser.close()
print("Owner retrieved Capital offers, transferred funds, froze a card and issued a physical card.")
