"""Smoke-test authenticated enterprise panels against a disposable workspace."""
import os
from uuid import uuid4

from playwright.sync_api import expect, sync_playwright


def main():
    origin = os.environ["FSM_WEB_ORIGIN"]
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=os.getenv("FSM_CHROMIUM"))
        page = browser.new_page()
        errors = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        expect.set_options(timeout=15000)

        def visit(path):
            response = page.goto(origin + path, wait_until="domcontentloaded")
            assert response and response.ok, path

        visit("/login")
        page.get_by_label("Workspace ID").fill(os.environ["FSM_TEST_TENANT"])
        page.get_by_label("Email", exact=True).fill(os.environ["FSM_TEST_EMAIL"])
        page.get_by_label("Password").fill(os.environ["FSM_TEST_PASSWORD"])
        with page.expect_response(lambda r: r.url.endswith("/api/staff/login")) as login:
            page.get_by_role("button", name="Sign in").click()
        assert login.value.status == 200, f"Staff login returned {login.value.status}"
        page.wait_for_url("**/today", wait_until="domcontentloaded")

        visit("/communications/phone")
        page.get_by_text("Phone settings and numbers", exact=True).click()
        page.get_by_label("Area code").fill("617")
        page.get_by_role("button", name="Search available numbers").click()
        provision = page.get_by_role("button", name="Provision number").first
        expect(provision).to_be_visible()
        number = provision.locator("..").inner_text().split()[0]
        provision.click()
        expect(page.get_by_label("Workspace number").locator("option").filter(has_text=number)).to_have_count(1)
        page.get_by_text("IVR phone menu", exact=True).click()
        page.locator("select[name='action#']").select_option("ring_group")
        expect(page.locator("select[name='group#']")).to_be_visible()

        visit("/communications/phone/qa")
        expect(page.get_by_role("heading", name="Review a call")).to_be_visible()
        inbound = page.evaluate("""async fields => (await (await fetch('/api/staff/graphql', {
            method:'POST',headers:{'content-type':'application/json'},
            body:JSON.stringify({query:'mutation($i:IncomingCallInput!){receiveInboundVoipCall(input:$i)}',variables:{i:fields}})
        })).json())""", {"fromE164":"+16175550829", "toE164":number, "providerCallSid":"CA"+uuid4().hex})
        assert "errors" not in inbound, inbound.get("errors")
        banner = page.get_by_role("status").filter(has=page.get_by_role("button", name="Answer", exact=True))
        expect(banner).to_contain_text("Unknown caller")
        banner.get_by_role("button", name="Answer", exact=True).click()
        expect(banner).to_have_count(0)
        visit("/projects")
        page.get_by_text("Create project", exact=True).first.click()
        page.get_by_label("Project number").fill("P-" + uuid4().hex[:7])
        page.get_by_label("Project name").fill("Enterprise inspection")
        page.locator("select[name=client]").select_option(index=1)
        page.get_by_label("Contract value").fill("1200")
        page.get_by_role("button", name="Create project", exact=True).click()
        expect(page.get_by_role("heading", name="Schedule of values")).to_be_visible()
        page.get_by_label("Item code").fill("L1")
        page.locator("input[name=description]").fill("Site inspection")
        page.locator("input[name=scheduled]").fill("1200")
        page.locator("input[name=percent]").fill("25")
        page.get_by_role("button", name="Save line", exact=True).click()
        expect(page.get_by_label("Line item").locator("option").last).to_contain_text("25.00%")

        visit("/settings/documents")
        panel = page.locator("section").filter(has=page.get_by_role("heading", name="Service agreements and waivers")).last
        title = "Service terms " + uuid4().hex[:8]
        panel.get_by_label("Title", exact=True).fill(title)
        panel.get_by_label("Agreement text").fill("I authorize the work described in my service order.")
        panel.get_by_role("button", name="Save template").click()
        expect(panel.get_by_label("Agreement template").locator("option:checked")).to_have_text(title)

        jobs = page.evaluate("""async () => (await (await fetch('/api/staff/graphql', {
            method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({query:'{jobs(limit:1){id}}'})
        })).json()).data.jobs""")
        visit("/jobs/" + jobs[0]["id"] + "/agreements")
        expect(page.get_by_label("Agreement template").locator("option").last).to_have_text(title)
        expect(page.get_by_role("button", name="Send for signature")).to_be_visible()

        visit("/automations/new")
        page.get_by_label("Document", exact=True).select_option("membership")
        page.get_by_label("When status changes to").select_option("active")
        page.get_by_label("Timing direction").select_option("before")
        expect(page.get_by_label("Days before visit or renewal")).to_be_visible()

        visit("/settings/security")
        expect(page.get_by_role("button", name="Set up authenticator")).to_be_visible()
        visit("/website")
        page.get_by_role("button", name="Generate a site", exact=True).click()
        page.get_by_label("Business story").fill("Local contractors offering commercial site inspections.")
        page.get_by_label("Subdomain", exact=True).fill("field-" + uuid4().hex[:7])
        page.get_by_label("Services, one per line").fill("Site inspection")
        page.get_by_role("button", name="Generate draft").click()
        expect(page.get_by_role("heading", name="Home", exact=True)).to_be_visible()
        page.get_by_label("New section").select_option("text")
        page.get_by_role("button", name="Add section", exact=True).click()
        heading = page.get_by_label("Heading", exact=True).first
        heading.fill("Unsaved inspection services")
        page.get_by_text("Live page preview", exact=True).click()
        page.get_by_label("Preview size").select_option("tablet")
        frame = page.frame_locator('iframe[title="Live page preview"]')
        expect(frame.get_by_role("heading", name="Unsaved inspection services")).to_be_visible()
        sections = page.locator("article[draggable=true]")
        sections.first.drag_to(sections.last)
        expect(sections.last.get_by_label("Heading", exact=True)).to_have_value("Unsaved inspection services")

        visit("/settings/language")
        page.get_by_label("Language for your account").select_option("es")
        page.get_by_role("button", name="Save language").click()
        expect(page.locator("html")).to_have_attribute("lang", "es")
        visit("/communications/phone/qa")
        expect(page.get_by_role("heading", name="Calidad de llamadas")).to_be_visible()
        visit("/projects")
        expect(page.get_by_role("heading", name="Proyectos comerciales")).to_be_visible()
        for path, heading in [
            ("/memberships", "Membresías y planes"),
            ("/inventory", "Inventario"),
            ("/inventory/replenishment", "Reposición de vehículos"),
            ("/workforce/business-units", "Unidades de negocio"),
            ("/workforce/dispatch-pro", "Despacho Pro"),
            ("/workforce/commissions", "Comisiones de técnicos"),
        ]:
            visit(path)
            expect(page.get_by_role("heading", name=heading, exact=True).first).to_be_visible()
        assert not errors, errors
        browser.close()


if __name__ == "__main__":
    main()
