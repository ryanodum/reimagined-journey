"""Trace AP-106 through AP-109 through the staff UI and an image indexing worker."""
import os
import uuid
from pathlib import Path
from playwright.sync_api import expect, sync_playwright

fixture = Path(__file__).resolve().parents[1] / "runtime" / "fixtures" / "inspection-flower.jpg"
origin = os.environ["FSM_WEB_ORIGIN"]
filename = "inspection-" + uuid.uuid4().hex[:8] + ".jpg"
with sync_playwright() as runtime:
    browser = runtime.chromium.launch(executable_path=os.environ.get("FSM_CHROMIUM"))
    try:
        expect.set_options(timeout=30000)
        page = browser.new_page(accept_downloads=True)
        page.set_default_navigation_timeout(120000)
        page.goto(origin + "/clients", wait_until="domcontentloaded")
        page.get_by_label("Workspace ID").fill(os.environ["FSM_TEST_TENANT"])
        page.get_by_label("Email", exact=True).fill(os.environ["FSM_TEST_EMAIL"])
        page.get_by_label("Password", exact=True).fill(os.environ["FSM_TEST_PASSWORD"])
        page.get_by_role("button", name="Sign in").click()
        page.wait_for_url("**/today")
        page.get_by_role("link", name="Clients", exact=True).click()
        page.get_by_role("link").filter(has_text="Avery Morgan").first.click()
        page.get_by_role("link", name="Files & media").click()
        expect(page.get_by_role("heading", name="Files & media")).to_be_visible()
        page.get_by_text("Add a file", exact=True).click()
        page.get_by_label("Choose file").set_input_files({"name": filename, "mimeType": "image/jpeg", "buffer": fixture.read_bytes()})
        page.get_by_role("button", name="Upload file", exact=True).click()
        expect(page.get_by_text("File added to the library.")).to_be_visible()
        page.get_by_label("Source", exact=True).select_option("upload")
        page.get_by_label("File type").select_option("image")
        card = page.get_by_role("button", name="View " + filename, exact=True)
        expect(card).to_be_visible()
        card.locator("img").evaluate("(img) => img.decode()")
        card.click()
        with page.expect_download() as pending:
            page.get_by_role("link", name="Download original").click()
        downloaded = pending.value
        assert downloaded.suggested_filename == filename
        assert Path(downloaded.path()).read_bytes() == fixture.read_bytes()
        page.get_by_label("Search files and photos").fill("green plant")
        # Wait for the asynchronous image worker and for the requested search response.
        for _ in range(30):
            with page.expect_response(lambda resp: "/api/staff/graphql" in resp.url and b"searchClientMedia" in (resp.request.post_data_buffer or b"")) as pending_search:
                page.get_by_role("button", name="Search", exact=True).click()
            payload = pending_search.value.json()
            assert not payload.get("errors"), payload.get("errors")
            if any(row["name"] == filename for row in payload["data"]["page"]["items"]):
                break
            page.wait_for_timeout(750)
        else:
            raise AssertionError("Photo was not returned by the pixel-content search.")
        expect(card).to_be_visible()
        page.get_by_label("File type").select_option("document")
        expect(card).to_have_count(0)
        print("Media library upload, filters, scoped download and pixel-content search passed.")
    finally:
        browser.close()
