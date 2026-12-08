"""Phone regression for ambiguous money writes and acknowledged writes with a failed readback."""
from datetime import date, timedelta
import os
import re
from tempfile import TemporaryDirectory
from uuid import uuid4

from playwright.sync_api import expect, sync_playwright

from expenses import login


def graph(page, query, variables=None):
    response = page.evaluate("""async payload => {
      const response = await fetch('/mobile-api/api/graphql/2026-11-01', {
        method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify(payload)
      });
      return response.json();
    }""", {"query": query, "variables": variables or {}})
    assert not response.get("errors"), response.get("errors")
    return response["data"]


def check_cash(pw):
    """Restart the Chromium process using the same on-device database and sign back in."""
    with TemporaryDirectory() as profile:
        def launch():
            return pw.chromium.launch_persistent_context(
                profile, executable_path=os.environ.get("FSM_CHROMIUM"),
                viewport={"width": 390, "height": 844},
            )

        def open_workspace(context):
            page = context.pages[0]
            page.goto(os.environ["FSM_MOBILE_ORIGIN"])
            # A persistent profile may keep the authenticated cookie across relaunch.
            more = page.get_by_role("tab", name="More", exact=True)
            user = page.get_by_label("Email", exact=True)
            expect(user.or_(more).first).to_be_visible()
            if user.is_visible():
                login(page, os.environ["FSM_MOBILE_ORIGIN"], True)
            else:
                more.click()
            return page

        context = launch()
        try:
            page = open_workspace(context)
            client = graph(page, '{clientDirectory(search:"Avery Morgan",limit:5){id}}')["clientDirectory"][0]["id"]
            prop = graph(page, "query($c:ID!){clientDetail(clientId:$c){properties{id}}}",
                         {"c":client})["clientDetail"]["properties"][0]["id"]
            invoice = graph(page, "mutation($i:FinancialIssue!){issueFinancialInvoice(input:$i)}", {"i":{
                "commandId":str(uuid4()), "clientId":client, "propertyId":prop,
                "issuedOn":str(date.today()), "dueOn":str(date.today()+timedelta(days=7)),
                "currency":"USD", "allowPartial":True,
                "lines":[{"description":"Separate cash receipts","quantity":"1","unitPriceMinor":"12000","taxable":False}],
            }})["issueFinancialInvoice"]
            calls = []
            faults = {"lose_confirmation":True, "fail_refresh":False}
            def intercept(route):
                payload = route.request.post_data_json
                query = payload.get("query", "")
                if "recordExternalPayment" in query:
                    response = route.fetch()
                    result = response.json()
                    assert not result.get("errors"), result
                    calls.append((payload["variables"]["i"]["commandId"], result["data"]["recordExternalPayment"]["paymentId"]))
                    if faults.pop("lose_confirmation", False):
                        route.abort("failed")
                    else:
                        route.fulfill(response=response)
                elif "MobilePaymentBalance" in query and faults.pop("fail_refresh", False):
                    route.abort("failed")
                else:
                    route.continue_()

            def button(label):
                return page.get_by_role("button", name=label, exact=True)
            def invoice_view():
                button("Invoices").click()
                page.get_by_role("button", name=re.compile("^"+re.escape(invoice["number"])+" · ")).click()
            def second_form():
                other = context.new_page()
                other.route("**/mobile-api/api/graphql/**", intercept)
                other.goto(os.environ["FSM_MOBILE_ORIGIN"])
                other.get_by_role("tab", name="More",exact=True).click()
                for name in ("Invoices", invoice["number"], "Record a received payment"):
                    other.get_by_role("button", name=re.compile("^"+re.escape(name)+" · ") if name==invoice["number"] else name, exact=name!=invoice["number"]).click()
                other.get_by_label("Amount",exact=True).fill("35.00")
                other.get_by_label("Reference",exact=True).fill("Cash desk 35")
                return other

            def enter():
                button("Record a received payment").click()
                page.get_by_label("Amount",exact=True).fill("35.00")
                page.get_by_label("Reference",exact=True).fill("Cash desk 35")
                button("Record payment").click()
            def check_posted(count, balance):
                data = graph(page, """query RecordedReceipts($id:ID!){
                  row:financialInvoiceDetail(invoiceId:$id) receipts:invoiceReceipts(invoiceId:$id){id totalMinor}
                }""", {"id":invoice["id"]})
                assert data["row"]["availableMinor"] == balance, data
                assert len(data["receipts"]) == count and all(r["totalMinor"] == "3500" for r in data["receipts"]), data

            page.route("**/mobile-api/api/graphql/**", intercept)
            invoice_view()
            competing = second_form()
            enter()
            expect(page.get_by_role("alert").filter(has_text="fetch")).to_be_visible()
            competing.get_by_role("button", name="Record payment", exact=True).click()
            expect(competing.get_by_role("button", name="Check payment confirmation", exact=True)).to_be_visible()
            assert len(calls) == 1, calls
            check_posted(1, "8500")
            competing.close()
            context.close()
            context = launch()
            page = open_workspace(context)
            page.route("**/mobile-api/api/graphql/**", intercept)
            invoice_view()
            expect(page.get_by_text("Cash desk 35", exact=True)).to_be_visible()
            expect(button("Record a received payment")).to_have_count(0)
            button("Start a separate payment").click()
            expect(button("I checked the invoice history")).to_be_visible()
            button("Cancel").click()
            faults["fail_refresh"] = True
            button("Check payment confirmation").click()
            expect(page.get_by_text("Payment recorded.", exact=True)).to_be_visible()
            expect(page.get_by_text("Invoice balance could not be refreshed.",exact=True)).to_be_visible()
            assert len(calls) == 2 and calls[0] == calls[1], calls
            button("Refresh invoice balance").click()
            expect(button("Refresh invoice balance")).to_have_count(0)
            check_posted(1, "8500")
            assert len(calls) == 2
            older = second_form()
            enter()
            expect(page.get_by_text("Payment recorded.",exact=True)).to_be_visible()
            check_posted(2, "5000")
            older.get_by_role("button", name="Record payment", exact=True).click()
            expect(older.get_by_text("The invoice payments changed. Review the current balance before recording another payment.",exact=True)).to_be_visible()
            assert len(calls) == 3 and all(a != b for a,b in zip(calls[1],calls[2]))
            check_posted(2, "5000")
            older.close()
            print("Two concurrently open forms sent one command while unresolved; a stale form submitted after acknowledgement sent zero additional writes.", flush=True)
            print("Cash: $35 committed once across process relaunch; replay reused command and receipt, $85 remained. "
                  "A read-only refresh sent zero writes; an intentional identical second payment left $50.", flush=True)
        finally:
            context.close()


def check_treasury(pw):
    browser = pw.chromium.launch(executable_path=os.environ.get("FSM_CHROMIUM"))
    try:
        page = browser.new_page(viewport={"width":390, "height":844})
        login(page, os.environ["FSM_MOBILE_ORIGIN"], True)
        button = lambda name: page.get_by_role("button", name=name, exact=True)
        button("Money").click()
        before = graph(page, "{moneyServicesWorkspace}")["moneyServicesWorkspace"]
        calls = []
        faults = {"after_write":False}
        def intercept(route):
            payload = route.request.post_data_json
            query = payload.get("query","")
            if "requestTreasuryTransfer" in query:
                response = route.fetch()
                result = response.json()
                assert not result.get("errors"), result
                calls.append(payload["variables"]["i"]["commandId"])
                faults["after_write"] = True
                route.fulfill(response=response)
            elif "moneyServicesWorkspace" in query and faults.pop("after_write",False):
                route.abort("failed")
            else:
                route.continue_()
        page.route("**/mobile-api/api/graphql/**", intercept)
        page.get_by_label("Transfer amount",exact=True).fill("2.22")
        page.get_by_label("Owner password",exact=True).fill(os.environ["FSM_TEST_PASSWORD"])
        button("Request transfer").click()
        expect(page.get_by_text("Transfer requested.",exact=True)).to_be_visible()
        expect(page.get_by_text("Account balances could not be refreshed.",exact=True)).to_be_visible()
        expect(button("Request transfer")).to_be_disabled()
        button("Refresh account").click()
        expect(page.get_by_text("Account balances could not be refreshed.",exact=True)).to_have_count(0)
        after = graph(page, "{moneyServicesWorkspace}")["moneyServicesWorkspace"]
        new = [row for row in after["transfers"] if row["id"] not in {t["id"] for t in before["transfers"]}]
        assert len(calls) == 1 and len(new) == 1 and new[0]["amountMinor"] == "222"
        print("Treasury: confirmed $2.22 transfer remained visible after a failed read; refreshing sent zero writes.",flush=True)
    finally:
        browser.close()


def run():
    expect.set_options(timeout=24000)
    with sync_playwright() as pw:
        check_cash(pw)
        check_treasury(pw)


if __name__ == "__main__":
    run()
