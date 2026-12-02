"""Verify the live Office directory, request reader, report arithmetic and settings at two widths."""
import os
from decimal import Decimal
from pathlib import Path
from urllib.parse import urlparse
from uuid import uuid4

from playwright.sync_api import expect, sync_playwright

from staff_transport import staff_graph


def command(page, name, input_type, values, fields=""):
    operation = f"mutation($i:{input_type}!){{{name}(input:$i){fields}}}"
    return staff_graph(page, operation, {"i": values})[name]


def overview(page, period):
    return staff_graph(page, "query($p:String!){staffReportOverview(period:$p)}", {"p": period})["staffReportOverview"]


def revenue(data, currency):
    return sum(int(r["minor"]) for r in data["revenue"] if r["currency"] == currency)


def fixture(page):
    token = uuid4().hex[:9]
    name = "Birch service " + token
    street = "42 Juniper " + token + " Lane"
    title = "Inspect the west gate " + token
    source = command(page, "saveLeadSource", "SaveLeadSourceInput",
                     {"requestId": str(uuid4()), "name": "Birch referral " + token}, "{id}")
    client = command(page, "createClient", "CreateClientInput", {
        "requestId": str(uuid4()), "displayName": name, "kind": "company",
        "lifecycle": "client", "leadSourceId": source["id"]
    }, "{id}")["id"]
    prop = command(page, "createProperty", "CreatePropertyInput", {
        "clientId": client, "requestId": str(uuid4()), "label": "West gate",
        "addressLine": street, "city": "Burlington", "countryCode": "US"
    }, "{id}")["id"]
    request = command(page, "recordInquiry", "RecordInquiryInput", {
        "commandId": str(uuid4()), "clientId": client, "propertyId": prop, "summary": title
    }, "{id}")["id"]
    baseline = {period: overview(page, period) for period in ("week", "month", "year")}
    currency = baseline["week"]["currency"]
    amount = 13729
    invoice = command(page, "issueFinancialInvoice", "FinancialIssue", {
        "commandId": str(uuid4()), "clientId": client, "propertyId": prop, "currency": currency,
        "issuedOn": baseline["week"]["last"],
        "lines": [{"description": "West gate inspection", "quantity": "1",
                   "unitPriceMinor": str(amount), "taxable": False}]
    })
    assert invoice["id"]
    for period in baseline:
        added = revenue(overview(page, period), currency) - revenue(baseline[period], currency)
        assert added == (0 if period == "month" else amount), (period, added)
    return {"name": name, "street": street, "client": client, "currency": currency,
            "amount": amount, "title": title, "request": request}


def money(page, minor, currency):
    return page.evaluate("""([minor, currency]) =>
      new Intl.NumberFormat(document.documentElement.lang || 'en', {
        style:'currency', currency
      }).format(Number(minor)/100)""", [str(minor), currency])


def capture(page, label, width):
    page.evaluate("document.fonts.ready")
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), (label, width)
    heading = page.locator(".office-heading h1").first
    expect(heading).to_be_visible()
    font = heading.evaluate("e => getComputedStyle(e).fontFamily.split(',')[0].replace(/['\"]/g,'').trim()")
    assert font == "Barlow", (label, font)
    assert page.evaluate("""() => ['Barlow','Inter'].every(family =>
      [...document.fonts].some(face => face.family.replace(/['"]/g,'')===family && face.status==='loaded'))""")
    directory = os.getenv("FSM_BROWSER_ARTIFACTS") or os.getenv("FSM_SCREENSHOT_DIR")
    if directory:
        Path(directory).mkdir(parents=True, exist_ok=True)
        page.screenshot(path=str(Path(directory) / f"office-{label}-{width}.png"), animations="disabled")


def directory(page, origin, data, width):
    page.goto(origin + "/clients", wait_until="domcontentloaded")
    search = page.get_by_role("searchbox", name="Search clients")
    with page.expect_response(lambda r: r.url.endswith("/api/staff/graphql")
                              and "staffClientDirectory" in (r.request.post_data or "")
                              and r.request.post_data_json["variables"]["search"] == data["street"]):
        search.fill(data["street"])
    expect(page.locator("tr.client-row")).to_have_count(1)
    row = page.locator("tr.client-row").filter(has_text=data["name"])
    expect(row).to_be_visible()
    expect(row).to_contain_text(data["street"])
    expect(row).to_contain_text(money(page, data["amount"], data["currency"]))
    page.get_by_role("button", name="Owes money", exact=False).click()
    expect(page.get_by_role("button", name="Owes money", exact=False)).to_have_attribute("aria-pressed", "true")
    expect(row).to_be_visible()
    capture(page, "clients", width)
    page.get_by_role("button", name="Archived", exact=True).click()
    expect(row).to_have_count(0)
    page.get_by_role("button", name="All", exact=True).click()
    search.fill(data["name"])
    row.get_by_role("link").click()
    expect(page.get_by_role("heading", name=data["name"], exact=True)).to_be_visible()
    assert urlparse(page.url).path == "/clients/" + data["client"]


def requests(page, origin, data, width):
    page.goto(origin + "/requests", wait_until="domcontentloaded")
    label = "Open" if width == 1440 else "Handled"
    active = page.get_by_role("button", name=label, exact=True)
    active.click()
    expect(active).to_have_attribute("aria-pressed", "true")
    inbox = page.get_by_role("navigation", name="Request inbox")
    inbox.get_by_role("link").filter(has_text=data["title"]).click()
    page.wait_for_url(origin + "/requests/" + data["request"] + "?bucket=" + label.lower())
    reader = page.locator(".request-reader")
    expect(reader.get_by_role("heading", name=data["title"], exact=True)).to_be_visible()
    expect(reader.get_by_role("heading", name="Review and next steps")).to_be_visible()
    expect(active).to_have_attribute("aria-pressed", "true")
    assert urlparse(page.url).query == "bucket=" + label.lower()
    capture(page, "requests", width)
    if width == 1440:
        expect(inbox).to_be_visible()
        reader.get_by_role("button", name="Approve request", exact=True).click()
        expect(reader.locator(".meta .status")).to_have_text("Assessed")
    else:
        expect(inbox).not_to_be_visible()
        reader.get_by_role("button", name="Convert to quote", exact=True).click()
        expect(reader.locator(".meta .status")).to_have_text("Converted")
        reader.get_by_role("link", name="Request inbox").click()
        expect(active).to_have_attribute("aria-pressed", "true")
        assert urlparse(page.url).query == "bucket=handled"
        expect(inbox.get_by_role("link").filter(has_text=data["title"])).to_be_visible()
    persisted = staff_graph(page, "query($i:ID!){intakeRequest(requestId:$i){status}}", {"i": data["request"]})
    assert persisted["intakeRequest"]["status"] == ("assessed" if width == 1440 else "converted")


def reports(page, origin, width):
    page.goto(origin + "/reports", wait_until="domcontentloaded")
    region = page.get_by_role("region", name="Reporting overview")
    expect(region.locator(".report-kpis")).to_be_visible()
    for label, period in [("This week", "week"), ("Last month", "month"), ("This year", "year")]:
        wanted = overview(page, period)
        currency = wanted["currency"]
        with page.expect_response(lambda r: r.url.endswith("/api/staff/graphql")
                                  and "staffReportOverview" in (r.request.post_data or "")
                                  and r.request.post_data_json["variables"]["p"] == period):
            region.get_by_role("button", name=label, exact=True).click()
        expect(region.get_by_role("button", name=label, exact=True)).to_have_attribute("aria-pressed", "true")
        values = region.locator(".report-kpis")
        expected = revenue(wanted, currency)
        invoices = sum(row["invoices"] for row in wanted["revenue"] if row["currency"] == currency)
        for text, val in [("Pre-tax invoiced", money(page, expected, currency)), ("Jobs closed", str(wanted["jobs"])),
                          ("Average invoice", money(page, Decimal(expected)/invoices, currency) if invoices else "—"),
                          ("New clients", str(wanted["clients"]))]:
            expect(values.locator("div").filter(has=page.get_by_text(text, exact=True)).locator("dd")).to_have_text(val)
        source_total = sum(row["n"] for row in wanted["sources"])
        listed = region.locator(".source-list li")
        expect(listed).to_have_count(len(wanted["sources"][:5]) if source_total else 0)
        for item in wanted["sources"][:5]:
            row = listed.filter(has=page.get_by_text(item["label"], exact=True))
            progress = row.get_by_role("progressbar", name=item["label"], exact=True)
            expect(progress).to_have_attribute("max", str(source_total))
            expect(progress).to_have_attribute("value", str(item["n"]))
            expect(row.locator("strong")).to_have_text(f"{(item['n']*200 + source_total)//(source_total*2)}%")
        if period == "year":
            assert source_total > 0 and invoices > 0
            populated = next(row for row in wanted["revenue"] if row["currency"] == currency and int(row["minor"]) > 0)
            amount = money(page, populated["minor"], currency)
            bars = region.locator(".revenue-bars")
            bar = bars.get_by_role("button", name=amount, exact=False).first
            bar.focus()
            expect(bar).to_have_attribute("aria-pressed", "true")
            expect(region.locator(".revenue-chart output strong")).to_have_text(amount)
            capture(page, "reports", width)


def settings(page, origin, width):
    page.goto(origin + "/settings", wait_until="domcontentloaded")
    search = page.get_by_role("searchbox", name="Find a setting")
    expect(page.get_by_role("heading", name="Running the business")).to_be_visible()
    capture(page, "settings", width)
    search.fill("unmatched setting name")
    expect(page.get_by_role("status")).to_have_text("No matching settings")
    search.fill("Language")
    links = page.locator(".setting-card")
    expect(links).to_have_count(1)
    links.click()
    expect(page.get_by_role("heading", name="Workspace language")).to_be_visible()
    previous = page.get_by_label("Language for your account").input_value()
    assert previous == "en", "The disposable browser fixture should start in English"
    with page.expect_response(lambda r: r.url.endswith("/api/staff/graphql") and "setWebLanguage" in (r.request.post_data or "")) as saved:
        page.get_by_role("button", name="Save language").click()
    assert saved.value.json()["data"]["setWebLanguage"] == previous
    page.reload(wait_until="domcontentloaded")
    expect(page.get_by_label("Language for your account")).to_have_value(previous)


def main():
    origin = os.environ["FSM_WEB_ORIGIN"].rstrip("/")
    assert urlparse(origin).hostname in ("127.0.0.1", "localhost", "::1"), "Use a disposable local workspace"
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=os.environ.get("FSM_CHROMIUM"))
        context = browser.new_context(viewport={"width": 1440, "height": 1000}, locale="en-US", reduced_motion="reduce")
        page = context.new_page()
        page.set_default_timeout(60000)
        page.set_default_navigation_timeout(120000)
        expect.set_options(timeout=60000)
        errors = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.goto(origin + "/login", wait_until="domcontentloaded")
        for label, key in [("Workspace ID","FSM_TEST_TENANT"),("Email","FSM_TEST_EMAIL"),("Password","FSM_TEST_PASSWORD")]:
            page.get_by_label(label, exact=True).fill(os.environ[key])
        page.get_by_role("button", name="Sign in", exact=True).click()
        page.wait_for_url("**/today")
        data = fixture(page)
        for width, height in [(1440,1000),(390,844)]:
            page.set_viewport_size({"width":width,"height":height})
            directory(page, origin, data, width)
            requests(page, origin, data, width)
            reports(page, origin, width)
            settings(page, origin, width)
        assert not errors, errors
        browser.close()
    print("Office directory, persisted request review, filtered report totals and settings passed at 1440 and 390 pixels.")


if __name__ == "__main__":
    main()
