"""Record external funds on mobile and web, email a receipt, and request an instant payout."""
from datetime import date, timedelta
import os
import re
import time
from uuid import uuid4

from playwright.sync_api import expect, sync_playwright
from expenses import login, ROOT
from payment_retry import check_cash, check_treasury
import sys
sys.path.insert(0, str(ROOT/'tests/browser'))
from staff_transport import staff_graph


def main():
    today = date.today()
    origin = os.environ["FSM_WEB_ORIGIN"]
    expect.set_options(timeout=45000)
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=os.environ.get("FSM_CHROMIUM"))
        staff = browser.new_page()
        login(staff, origin + "/login", False)
        staff.wait_for_url("**/today")

        def graph(query, variables=None):
            return staff_graph(staff, query, variables)

        def command(name, typename, values):
            return graph("mutation($i:" + typename + "!){"+name+"(input:$i)}", {"i": values})[name]

        client = graph('{clientDirectory(search:"Avery Morgan",limit:5){id}}')["clientDirectory"][0]["id"]
        details = graph("query($c:ID!){clientDetail(clientId:$c){contacts{id} properties{id}}}", {"c": client})["clientDetail"]
        prop = details["properties"][0]["id"]
        command("assignPropertyContact", "AssignPropertyContactInput", {
            "requestId": str(uuid4()), "clientId": client, "propertyId": prop,
            "contactId": details["contacts"][0]["id"], "billingContact": True})
        invoice = command("issueFinancialInvoice", "FinancialIssue", {
            "commandId": str(uuid4()), "clientId": client, "propertyId": prop, "issuedOn": today.isoformat(),
            "dueOn": (today+timedelta(days=10)).isoformat(), "currency": "USD", "allowPartial": True,
            "lines": [{"description": "Pump service", "quantity": "1", "unitPriceMinor": "8000", "taxable": False}]})
        deposit = command("prepareProcessorDeposit", "ProcessorDepositInput", {
            "commandId": str(uuid4()), "clientId": client, "amountMinor": "30000", "currency": "USD"})
        command("simulateProcessorSettlement", "SimSettlementInput", {
            "commandId": str(uuid4()), "kind": "deposit", "orderId": deposit["orderId"], "day": today.isoformat()})

        mobile = browser.new_page(viewport={"width": 390, "height": 844})
        login(mobile, os.environ["FSM_MOBILE_ORIGIN"], True)
        button = lambda page, name: page.get_by_role("button", name=name, exact=True)
        for name in ["Invoices", invoice["number"], "Record a received payment", "Venmo"]:
            mobile.get_by_role("button",name=re.compile("^"+re.escape(name)+" · ") if name==invoice["number"] else name,exact=name!=invoice["number"]).click()
        mobile.get_by_label("Amount", exact=True).fill("20.00")
        mobile.get_by_label("Reference", exact=True).fill("VENMO-756")
        button(mobile, "Record payment").click()
        expect(mobile.get_by_text("Payment recorded.", exact=True)).to_be_visible()

        staff.goto(origin + "/billing")
        button(staff, invoice["number"]).click()
        form = staff.locator("form").filter(has=staff.get_by_role("heading", name="Record a received payment · "+invoice["number"]))
        form.get_by_label("Amount received").fill("60.00")
        form.get_by_role('combobox', name=re.compile(r'^Payment method')).select_option('zelle')
        form.get_by_label("Reference").fill("ZELLE-779")
        button(form, "Record payment").click()
        expect(staff.get_by_text("Payment recorded.", exact=True)).to_be_visible()
        expect(button(staff, "Email receipt")).to_have_count(2)
        button(staff, "Email receipt").first.click()
        expect(staff.get_by_text("Receipt queued for email.", exact=True)).to_be_visible()
        settled_invoice = next(i for i in graph("{financialWorkspace}")["financialWorkspace"]["invoices"] if i["id"]==invoice["id"])
        assert (settled_invoice["outstandingMinor"], settled_invoice["state"]) == ("0", "paid")

        deadline = time.monotonic() + 60
        while time.monotonic() < deadline:
            if graph("{payoutWorkspace}")["payoutWorkspace"]["cards"]:
                break
            time.sleep(.5)
        staff.get_by_role("link", name="Payouts", exact=True).click()
        expect(staff.get_by_role("heading", name="Instant payout", exact=True)).to_be_visible()
        staff.get_by_label("Amount to debit card").fill("100.00")
        expect(staff.get_by_text(re.compile(r"Fee \(1%\).*1\.00.*101\.00"))).to_be_visible()
        button(staff, "Request instant payout").click()
        expect(staff.get_by_text(re.compile(r"^Payout submitted · "))).to_be_visible()
        deadline = time.monotonic() + 60
        while time.monotonic() < deadline:
            rows = graph("{payoutWorkspace}")["payoutWorkspace"]["orders"]
            if rows and rows[0]["state"] == "paid":
                break
            time.sleep(.5)
        assert rows and (rows[0]["state"], rows[0]["netMinor"], rows[0]["actualFeeMinor"]) == ("paid","10000","100")
        button(staff, "Refresh").click()
        expect(staff.get_by_text(re.compile(r"100\.00 · paid"))).to_be_visible()
        browser.close()
        check_cash(pw)
        check_treasury(pw)
    print("Passed mobile Venmo, staff Zelle, paid invoice receipts and reconciled debit-card payout through the signed local simulator.")


if __name__ == "__main__":
    main()
