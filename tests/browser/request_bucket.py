"""Verify inbox URLs and pagination recovery with a genuinely multi-page staff request inbox."""
import os
from urllib.parse import urlsplit
from uuid import uuid4

from playwright.sync_api import expect, sync_playwright

from office_design import command
from staff_transport import staff_graph


def main():
    origin = os.environ["FSM_WEB_ORIGIN"]
    assert urlsplit(origin).hostname in ("127.0.0.1", "localhost", "::1")
    with sync_playwright() as runner:
        browser = runner.chromium.launch(executable_path=os.getenv("FSM_CHROMIUM"))
        page = browser.new_page(viewport={"width": 1440, "height": 950})
        errors = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        expect.set_options(timeout=25000)
        page.set_default_timeout(60000)
        page.goto(origin + "/login")
        page.get_by_label("Workspace ID", exact=True).fill(os.environ["FSM_TEST_TENANT"])
        page.get_by_label("Email", exact=True).fill(os.environ["FSM_TEST_EMAIL"])
        page.get_by_label("Password").fill(os.environ["FSM_TEST_PASSWORD"])
        page.get_by_role("button", name="Sign in", exact=True).click()
        page.wait_for_url("**/today")
        client = command(page, "createClient", "CreateClientInput", {
            "requestId": str(uuid4()), "displayName": "Request navigation", "kind": "company"
        }, "{id}")["id"]
        inputs = {f"r{i}": {"commandId": str(uuid4()), "clientId": client, "summary": f"Inspect gate {i}"}
                  for i in range(26)}
        arguments = ",".join("$" + name + ":RecordInquiryInput!" for name in inputs)
        fields = " ".join(name + ":recordInquiry(input:$" + name + "){id}" for name in inputs)
        staff_graph(page, "mutation(" + arguments + "){" + fields + "}", inputs)
        page.goto(origin + "/requests?bucket=open")
        open_filter = page.get_by_role("button", name="Open", exact=True)
        handled = page.get_by_role("button", name="Handled", exact=True)
        more = page.get_by_role("button", name="Load more requests")
        inbox = page.get_by_role("navigation", name="Request inbox")
        expect(open_filter).to_have_attribute("aria-pressed", "true")
        expect(more).to_be_visible()
        for width in (1440, 390):
            page.set_viewport_size({"width": width, "height": 900})
            row = inbox.get_by_role("link").first
            href = row.get_attribute("href")
            assert urlsplit(href).query == "bucket=open"
            title = row.locator("strong").inner_text()
            row.click()
            page.wait_for_url(origin + href)
            expect(page.locator(".request-reader").get_by_role("heading", name=title, exact=True)).to_be_visible()
            expect(open_filter).to_have_attribute("aria-pressed", "true")
            page.reload()
            expect(open_filter).to_have_attribute("aria-pressed", "true")
            if width == 390:
                page.locator(".request-reader").get_by_role("link", name="Request inbox").click()
            else:
                page.go_back()
            expect(inbox).to_be_visible()
            assert urlsplit(page.url).query == "bucket=open"
            expect(more).to_be_visible()

        failed = []
        def fail_handled(route):
            payload = route.request.post_data_json or {}
            if "intakeRequests(" in payload.get("query", "") and payload.get("variables", {}).get("bucket") == "handled":
                failed.append(True)
                route.fulfill(status=200, json={"errors": [{"message": "Queue temporarily unavailable."}]})
            else:
                route.continue_()
        page.route("**/api/staff/graphql", fail_handled)
        handled.click()
        expect(page.get_by_role("button", name="Retry", exact=True)).to_be_visible()
        expect(more).to_have_count(0)
        assert failed and urlsplit(page.url).query == "bucket=handled"
        page.unroute("**/api/staff/graphql", fail_handled)
        page.get_by_role("button", name="Retry", exact=True).click()
        empty = page.get_by_role("heading", name="No requests in this view")
        expect(inbox.get_by_role("link").first.or_(empty)).to_be_visible()
        expect(page.get_by_role("button", name="Retry", exact=True)).to_have_count(0)
        expect(handled).to_have_attribute("aria-pressed", "true")
        open_filter.click()
        expect(more).to_be_visible()
        more.click()
        expect(inbox.get_by_role("link").nth(25)).to_be_visible()
        assert not errors, errors
        browser.close()


if __name__ == "__main__":
    main()
