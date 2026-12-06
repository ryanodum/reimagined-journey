"""Exercise owner reauthentication and the local lender/issuing transports through the staff workspace."""
import os
from playwright.sync_api import expect, sync_playwright
from staff_transport import drop_read_after_commit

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
    owner.wait_for_url("**/today")
    owner.goto(origin + "/financial-services", wait_until="domcontentloaded")
    owner.get_by_role("button", name="Capital", exact=True).click()
    owner.get_by_role("button", name="Check lender offers").click()
    expect(owner.get_by_text("Fixed fee", exact=False).first).to_be_visible()
    owner.get_by_role("button", name="Treasury and spend cards").click()

    # The command response must reach the browser. Fail only the first subsequent read,
    # then prove the recovery button does not issue another transfer or physical card.
    def recover(calls, intercept, action, password_input):
        expect(owner.get_by_role("alert").filter(has_text="latest financial activity")).to_be_visible()
        expect(action).to_be_disabled()
        expect(password_input).to_have_value("")
        owner.get_by_role("button", name="Refresh financial activity").click()
        expect(owner.get_by_role("alert").filter(has_text="latest financial activity")).to_have_count(0)
        assert calls == {"writes": 1, "reads": 2}, calls
        owner.unroute("**/api/staff/graphql", intercept)

    transfers = owner.locator("form").filter(has=owner.get_by_role("button", name="Request transfer"))
    transfers.get_by_label("Transfer amount (USD)").fill("125.50")
    transfers.get_by_label("Confirm owner password").fill(password)
    transfer_calls, transfer_intercept = drop_read_after_commit(owner,"requestTreasuryTransfer","{moneyServicesWorkspace}")
    transfer_action = transfers.get_by_role("button", name="Request transfer")
    transfer_action.click()
    expect(owner.get_by_role("status")).to_contain_text("Transfer requested")
    expect(transfers.get_by_label("Transfer amount (USD)")).to_have_value("")
    recover(transfer_calls, transfer_intercept, transfer_action, transfers.get_by_label("Confirm owner password"))
    expect(owner.get_by_text("$125.50 ·", exact=False)).to_have_count(1)

    card = owner.locator("form").filter(has=owner.get_by_role("heading", name="Card ending 2571"))
    card.get_by_label("Daily limit (USD)").fill("800.00")
    card.get_by_label("Freeze this card").check()
    card.get_by_label("Confirm owner password").fill(password)
    # A changed-session read calls for reloading the workspace, not retrying the committed action.
    controls, control_intercept = drop_read_after_commit(owner, "setSpendCardControls", "{moneyServicesWorkspace}", workspace_changed=True)
    card.get_by_role("button", name="Save card controls").click()
    expect(owner.get_by_role("status")).to_contain_text("Spend controls saved")
    expect(owner.get_by_text("The signed-in workspace changed.",exact=True)).to_be_visible()
    expect(card.get_by_role("button",name="Save card controls")).to_be_disabled()
    owner.get_by_role("button",name="Reload workspace",exact=True).click()
    owner.get_by_role("button",name="Treasury and spend cards").click()
    expect(card.get_by_label("Daily limit (USD)")).to_have_value("800.00")
    assert controls == {"writes": 1, "reads": 2}, controls
    owner.unroute("**/api/staff/graphql",control_intercept)
    new_card = owner.locator("form").filter(has=owner.get_by_role("button", name="Issue physical card"))
    new_card.get_by_label("Confirm owner password").fill(password)
    card_calls, card_intercept = drop_read_after_commit(owner,"issueSpendCard","{moneyServicesWorkspace}")
    issue_action = new_card.get_by_role("button", name="Issue physical card")
    issue_action.click()
    expect(owner.get_by_role("status")).to_contain_text("Physical card requested")
    recover(card_calls, card_intercept, issue_action, new_card.get_by_label("Confirm owner password"))
    owner.reload()
    owner.get_by_role("button", name="Treasury and spend cards").click()
    expect(card.get_by_label("Daily limit (USD)")).to_have_value("800.00")
    expect(card.get_by_label("Freeze this card")).to_be_checked()
    expect(owner.get_by_role("heading", name="Card ending", exact=False)).to_have_count(2)
    browser.close()
print("Owner retrieved Capital offers, transferred funds, froze a card and issued a physical card.")
