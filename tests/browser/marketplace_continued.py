"""Exercise the ordinary staff marketplace and asynchronous project-photo imports."""
from staff_transport import staff_bytes

import os
import time
from urllib.parse import urlsplit
from uuid import uuid4
from playwright.sync_api import expect, sync_playwright

origin = os.environ["FSM_WEB_ORIGIN"].rstrip("/")
assert urlsplit(origin).hostname in ("127.0.0.1", "localhost", "::1")
expect.set_options(timeout=60000)
with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=os.environ.get("FSM_CHROMIUM"))
    page = browser.new_page(viewport={"width": 1050, "height": 800})
    page.goto(origin + "/login")
    page.get_by_label("Workspace ID").fill(os.environ["FSM_TEST_TENANT"])
    page.get_by_label("Email", exact=True).fill(os.environ["FSM_TEST_EMAIL"])
    page.get_by_label("Password", exact=True).fill(os.environ["FSM_TEST_PASSWORD"])
    page.get_by_role("button", name="Sign in", exact=True).click()
    page.wait_for_url("**/clients")

    def connect(key):
        page.goto(origin + "/marketplace")
        page.locator('a[href="/integrations/' + key + '"]').click()
        page.get_by_role("button", name="Review connection").click()
        page.get_by_role("button", name="Authorize connection").click()
        expect(page.get_by_text("Provider connected.", exact=True)).to_be_visible()

    def refresh_until(locator):
        deadline = time.monotonic() + 60
        while time.monotonic() < deadline and not locator.is_visible():
            page.get_by_role("button", name="Refresh photo history").click()
            page.get_by_text("Photo history refreshed.", exact=True).wait_for()
            if not locator.is_visible():
                time.sleep(0.5)
        expect(locator).to_be_visible()

    connect("zapier")
    page.get_by_role("button", name="Issue connection key").click()
    expect(page.locator('input[type="password"]')).to_have_count(1)
    page.get_by_label("Find a client").fill("Avery")
    page.get_by_role("button", name="Test client search").click()
    expect(page.get_by_role("link", name="Avery Morgan")).to_be_visible()

    connect("mailchimp")
    page.get_by_role("button", name="Sync consenting contacts").click()
    expect(page.get_by_text("Audience sync queued.", exact=False)).to_be_visible()

    title = "Camera inspection " + uuid4().hex[:12]
    page.goto(origin + "/jobs/new")
    page.get_by_label("Job title").fill(title)
    page.get_by_label("Find customer").fill("Avery Morgan")
    page.get_by_label("Customer", exact=True).select_option(label="Avery Morgan")
    service_property = page.get_by_label("Service property")
    expect(service_property.locator("option")).not_to_have_count(1)
    property_id = service_property.locator("option").evaluate_all(
        "(options) => options.find(option => option.value).value"
    )
    service_property.select_option(value=property_id)
    page.get_by_role("button", name="Create job").click()
    expect(page.get_by_role("heading", name=title)).to_be_visible()
    job_path = urlsplit(page.url).path
    connect("companycam")
    page.get_by_label("Service property").select_option(value=property_id)
    page.get_by_role("button", name="Sync project photos").click()
    expect(page.get_by_text("Photo sync queued.", exact=False)).to_be_visible()
    summary = page.get_by_text("Simulate a project photo", exact=True)
    refresh_until(summary)
    summary.click()
    caption = "Recorded irrigation inspection"
    page.get_by_label("Photo caption").fill(caption)
    page.get_by_label("Capture latitude").fill("44.478")
    page.get_by_label("Capture longitude").fill("-73.211")
    page.get_by_label("Include an annotated copy").check()
    page.get_by_role("button", name="Deliver photo event").click()
    expect(page.get_by_text("Signed photo event received.", exact=False)).to_be_visible()
    refresh_until(page.get_by_role("heading", name=caption))
    original = page.get_by_role("link", name="Original photo").get_attribute("href")
    annotated = page.get_by_role("link", name="Annotated photo").get_attribute("href")
    photos = [staff_bytes(page,path) for path in (original, annotated)]
    assert all(r.startswith(b"\xff\xd8\xff") for r in photos)
    assert photos[0] != photos[1]
    assert page.get_by_role("img",name=caption).evaluate("(e) => e.complete && e.naturalWidth > 0")
    path = original.split("/")
    assert path[3] == "job" and job_path == "/jobs/" + path[4]
    page.goto(origin + job_path)
    page.get_by_role("link", name="Project photos").click()
    expect(page.get_by_role("heading", name=caption)).to_be_visible()
    browser.close()
