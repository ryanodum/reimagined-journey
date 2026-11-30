"""Verify a staff mandate request, passwordless wallet consent and automatic invoice settlement."""
import json
import os
import re
import subprocess
import time
from datetime import date
from pathlib import Path
from urllib.request import Request, urlopen
from uuid import uuid4

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[2]
TENANT = os.environ["FSM_TEST_TENANT"]
TITLE = "Monthly garden care " + uuid4().hex[:8]
EMAIL = "garden-" + uuid4().hex + "@example.test"
CONTACT = "Garden billing"


def post(path, payload, token=None):
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = "Bearer " + token
    request = Request(os.environ["FSM_API_ORIGIN"] + path, json.dumps(payload).encode(), headers)
    with urlopen(request, timeout=30) as response:
        return json.loads(response.read() or "null")


def prepare_job():
    token = post("/v1/session/login", {"email": os.environ["FSM_TEST_EMAIL"],
                 "password": os.environ["FSM_TEST_PASSWORD"], "tenantId": TENANT})["accessToken"]

    def create(name, input_type, fields, **kwargs):
        data = post("/api/graphql/2026-11-01", {
            "query": "mutation($input:" + input_type + "!){" + name + "(input:$input){" + fields + "}}",
            "variables": {"input": {"requestId": str(uuid4()), **kwargs}}}, token)
        assert not data.get("errors"), data.get("errors")
        return data["data"][name]

    try:
        client = create("createClient", "CreateClientInput", "id", displayName=TITLE, kind="person",
                        contact={"displayName": CONTACT, "billingContact": True, "hubAccess": True,
                                 "emailAllowed": True, "methods": [{"kind": "email", "value": EMAIL}]})
        property_ = create("createProperty", "CreatePropertyInput", "id", clientId=client["id"],
                           addressLine="89 Garden St", city="Albany", region="NY", countryCode="US")
        job = create("createJob", "CreateJobInput", "id", kind="recurring", title=TITLE,
                     clientId=client["id"], propertyId=property_["id"],
                     billing={"mode": "periodic", "anchorDate": date.today().replace(day=1).isoformat(),
                              "frequency": "MONTHLY", "fixedAmountMinor": "9500", "tzid": "America/New_York"})
        return job["id"]
    finally:
        post("/v1/session/logout", {}, token)


def latest_mail():
    return subprocess.check_output(["bash", str(ROOT / "tools/local-hub-mail.sh"),
                                   os.environ["FSM_TEST_MAIL_CONTAINER"], EMAIL], text=True)


def check_billing():
    job_id = prepare_job()
    with sync_playwright() as engine:
        browser = engine.chromium.launch(executable_path=os.environ.get("FSM_CHROMIUM"))
        staff = browser.new_page(viewport={"width": 1360, "height": 900})
        customer = browser.new_page(viewport={"width": 390, "height": 844})
        errors = []
        for page in (staff, customer):
            page.set_default_timeout(60000)
            page.set_default_navigation_timeout(120000)
            page.on("pageerror", lambda error: errors.append(str(error)))
        expect.set_options(timeout=60000)

        staff_origin = os.environ["FSM_WEB_ORIGIN"]
        portal_origin = os.environ["FSM_PORTAL_ORIGIN"]
        staff.goto(staff_origin + "/jobs", wait_until="domcontentloaded")
        staff.get_by_label("Workspace ID").fill(TENANT)
        staff.get_by_label("Email", exact=True).fill(os.environ["FSM_TEST_EMAIL"])
        staff.get_by_label("Password", exact=True).fill(os.environ["FSM_TEST_PASSWORD"])
        staff.get_by_role("button", name="Sign in", exact=True).click()
        expect(staff.get_by_role("link", name="Jobs", exact=True)).to_be_visible()
        staff.goto(staff_origin + "/jobs/" + job_id + "/automatic-payments", wait_until="domcontentloaded")
        staff.get_by_label("Billing contact").select_option(label=CONTACT)
        staff.get_by_role("button", name="Request payment authorization").click()
        expect(staff.get_by_text("Authorization request sent.")).to_be_visible()

        mail = latest_mail()
        match = re.search(r"https?://[^\s]+/recurring\?[^\s]+", mail)
        assert match, "No recurring mandate link arrived at the billing contact"
        mandate_link = match.group(0)
        assert mandate_link.startswith(portal_origin + "/recurring?")
        customer.goto(mandate_link, wait_until="domcontentloaded")
        customer.get_by_label("Email address").fill(EMAIL)
        customer.get_by_role("button", name="Email my sign-in link").click()
        expect(customer.get_by_text("If your email is on file, your sign-in link is on its way.")).to_be_visible()
        token = re.search(r"#verify=([^\s]+)", latest_mail()).group(1)
        customer.goto(portal_origin + "/#verify=" + token)
        expect(customer.get_by_role("heading", name=TITLE)).to_be_visible()
        expect(customer.get_by_text(re.compile(r"\$95\.00 plus applicable taxes every month"))).to_be_visible()
        customer.get_by_role("link", name="Client Hub wallet").click()
        customer.get_by_role("button", name="Add a card", exact=True).click()
        customer.get_by_label("I agree to save a card for future payments.").check()
        customer.get_by_role("button", name="Continue to card setup").click()
        customer.get_by_label("Simulation result").select_option("visa")
        customer.get_by_role("button", name="Complete simulation").click()
        expect(customer.get_by_text("Your card was saved.")).to_be_visible()
        customer.goto(mandate_link)
        customer.get_by_role("combobox", name="Payment method", exact=True).select_option(index=1)
        customer.get_by_role("checkbox").check()
        customer.get_by_role("button", name="Authorize automatic payments").click()
        expect(customer.get_by_text("Automatic payments authorized.")).to_be_visible()

        staff.get_by_role("button", name="Refresh collections").click()
        expect(staff.get_by_text("Payment authorization Active")).to_be_visible()
        staff.get_by_label("Automatically collect authorized payments").check()
        staff.get_by_role("button", name="Save billing schedule").click()
        until = time.monotonic() + 60
        while not staff.get_by_text(re.compile(r"Outstanding \$0\.00")).count():
            assert time.monotonic() < until, "Worker did not settle the authorized invoice"
            staff.get_by_role("button", name="Refresh collections").click()
            staff.wait_for_timeout(500)
        expect(staff.get_by_text("Succeeded · ending in 4242")).to_be_visible()
        expect(staff.get_by_role("button", name="Retry collection")).to_have_count(0)
        customer.get_by_role("button", name="Withdraw authorization").click()
        expect(customer.get_by_text("Automatic payments withdrawn.")).to_be_visible()
        assert not errors, errors
        browser.close()


if __name__ == "__main__":
    check_billing()
