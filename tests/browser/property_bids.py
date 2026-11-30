"""Order an EagleView report and transfer an incoming ResponsiBid package using staff surfaces."""
from staff_transport import staff_graph

import os
import re
import subprocess
import time
from pathlib import Path
from uuid import uuid4
from playwright.sync_api import expect, sync_playwright

origin = os.environ["FSM_WEB_ORIGIN"]
with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=os.environ.get("FSM_CHROMIUM"))
    page = browser.new_page()
    page.set_default_timeout(90000)
    page.goto(origin + "/login", wait_until="domcontentloaded")
    page.get_by_label("Workspace ID").fill(os.environ["FSM_TEST_TENANT"])
    page.get_by_label("Email",exact=True).fill(os.environ["FSM_TEST_EMAIL"])
    page.get_by_label("Password").fill(os.environ["FSM_TEST_PASSWORD"])
    page.get_by_role("button",name="Sign in",exact=True).click()
    page.wait_for_url("**/clients")
    def graph(query, variables):
        return list(staff_graph(page,query,variables).values())[0]
    def command(op,type_,i,fields=None):
        return graph("mutation($i:"+type_+"!){"+op+"(input:$i)"+("{"+fields+"}" if fields else "")+"}",{"i":i})
    suffix=uuid4().hex[:8]
    title="Hale "+suffix
    bid_ref="bid-"+suffix
    contact_ref="contact-"+suffix
    address="18 "+title+" Street"
    client=command("createClient","CreateClientInput",{"requestId":str(uuid4()),"displayName":title,"kind":"person","contact":{"displayName":title,"methods":[{"kind":"email","value":"partner-"+uuid4().hex[:10]+"@example.test"}]}},"id")
    prop=command("createProperty","CreatePropertyInput",{"requestId":str(uuid4()),"clientId":client["id"],"addressLine":address,"region":"MA","postalCode":"02108","countryCode":"US","city":"Boston"},"id")
    for provider in ("eagleview","responsibid"):
        active=graph("query($p:String!){providerWorkspace(provider:$p)}",{"p":provider})["connection"]
        if active:
            assert active["mode"]=="simulator"
            continue
        auth=command("beginProviderConsent","ProviderConsentInput",{"provider":provider,"mode":"simulator"})
        command("completeProviderConsent","ProviderInstallInput",{"provider":provider,"state":auth["state"]})
    page.goto(origin+"/properties/"+prop["id"]+"/measurements")
    expect(page.get_by_role("heading",name="Roof measurements")).to_be_visible()
    page.wait_for_function("document.querySelector('select[aria-label=\"Roof report\"]')||document.querySelector('[role=\"alert\"]')")
    if not page.get_by_label("Roof report",exact=True).count():
        raise AssertionError(page.locator("body").inner_text()[:1500])
    page.get_by_label("Roof report",exact=True).select_option(label="Residential roof measurement")
    page.get_by_label("Delivery service").select_option(label="Standard delivery")
    page.get_by_role("button",name="Get estimate").click()
    expect(page.get_by_text("estimate · $58.00–$85.00")).to_be_visible()
    page.get_by_role("checkbox",name="I authorize the provider charge").check()
    page.get_by_role("button",name="Order roof report").click()
    expect(page.get_by_text(re.compile(r"^(ready|sending|ordered|complete) · \$58\.00–\$85\.00"))).to_be_visible()
    report = page.get_by_role("button", name="View full report")
    until = time.monotonic() + 120
    while not report.is_visible() and time.monotonic() < until:
        with page.expect_response(lambda r: "/api/staff/graphql" in r.url and
                                  "eagleviewProperty" in (r.request.post_data or "")):
            page.get_by_role("button", name="Refresh reports").click()
        if not report.is_visible():
            page.wait_for_timeout(1000)
    expect(report).to_be_visible(timeout=5000)
    with page.expect_download() as clicked:
        report.click()
    downloaded = clicked.value
    assert downloaded.suggested_filename.startswith("roof-") and downloaded.suggested_filename.endswith(".pdf")
    contents = Path(downloaded.path()).read_bytes()
    assert contents.startswith(b"%PDF-")
    extracted = subprocess.run(["pdftotext", str(downloaded.path()), "-"], check=True,
                               capture_output=True, text=True).stdout
    assert address in extracted and "roof area" in extracted and "ridge length" in extracted, extracted
    page.goto(origin+"/marketplace/responsibid")
    payload={"CompanyBid":{"status":"Pending","bidId":bid_ref,"bid_name":"Window cleaning"},"Contact":{"id":contact_ref,"first_name":"Maya","last_name":"Hale","email":"maya@example.test","phone1":"+16175550123","country":"USA"},"Property":{"id":"63","contact_id":contact_ref,"street1":address,"city":"Boston","state":"MA","zip":"02108"},"SelectedServices":"Exterior windows $125.00\nScreens $30.00","SelectedServicesTotalAmount":155}
    import json
    page.get_by_label("Simulator proposal JSON").fill(json.dumps(payload))
    page.get_by_role("button",name="Receive simulated bid").click()
    expect(page.get_by_role("status")).to_have_text("Bid received.")
    page.get_by_label("Incoming bid").select_option(label="Window cleaning · "+bid_ref)
    page.get_by_label("Local contact").select_option(label=title)
    page.get_by_label("Matching property").select_option(label=address)
    page.get_by_role("checkbox",name="Link this contact").check()
    page.get_by_role("button",name="Transfer proposal to job").click()
    expect(page.get_by_role("link",name="Open transferred job")).to_be_visible()
    browser.close()
print("Owner downloaded the completed EagleView roof PDF and transferred selected ResponsiBid service packages to a job.")
