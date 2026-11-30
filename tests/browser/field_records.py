"""Field records through the staff portal, including binary upload, markup and authoring."""
import os
from pathlib import Path
from uuid import uuid4
from playwright.sync_api import sync_playwright, expect

def main():
    origin = os.environ["FSM_WEB_ORIGIN"]
    unique = uuid4().hex[:9]
    note = "Inspection photo " + unique
    template = "Arrival inspection " + unique
    product = "Recorded product " + unique
    fixture = Path(__file__).resolve().parents[1] / "runtime/fixtures/inspection-flower.jpg"
    with sync_playwright() as engine:
        browser = engine.chromium.launch(executable_path=os.environ.get("FSM_CHROMIUM"))
        page = browser.new_page(viewport={"width": 1430, "height": 960})
        page.set_default_navigation_timeout(120000)
        errors = []
        page.on("pageerror", lambda err: errors.append(str(err)))
        expect.set_options(timeout=30000)
        page.goto(origin + "/field-records", wait_until="domcontentloaded")
        page.get_by_label("Workspace ID").fill(os.environ["FSM_TEST_TENANT"])
        page.get_by_label("Email", exact=True).fill(os.environ["FSM_TEST_EMAIL"])
        page.get_by_label("Password", exact=True).fill(os.environ["FSM_TEST_PASSWORD"])
        page.get_by_role("button", name="Sign in").click()
        page.wait_for_url("**/clients")
        page.goto(origin + "/field-records", wait_until="domcontentloaded")
        page.get_by_label("Record type").select_option("client")
        page.get_by_label("Search records").fill("Avery Morgan")
        page.get_by_label("Record", exact=True).select_option(label="Avery Morgan")
        page.get_by_label("Internal note").fill(note)
        page.get_by_label("Attach files").set_input_files(str(fixture))
        page.get_by_role("button", name="Add note", exact=True).click()
        card = page.locator("article.fr-panel").filter(has_text=note)
        expect(card).to_be_visible()
        card.get_by_role("button", name="Pin note").click()
        expect(card.get_by_role("button", name="Unpin")).to_be_visible()
        card.get_by_role("button", name="Mark up photo").click()
        card.get_by_label("Tool", exact=True).select_option("rectangle")
        canvas = card.get_by_label("Draw on original photo")
        expect(canvas).to_be_visible()
        card.locator(".fr-drawing img").evaluate("(img) => img.decode()")
        box = canvas.bounding_box()
        page.mouse.move(box["x"]+box["width"]*.25, box["y"]+box["height"]*.25)
        page.mouse.down()
        page.mouse.move(box["x"]+box["width"]*.7, box["y"]+box["height"]*.7, steps=4)
        page.mouse.up()
        card.get_by_role("button", name="Save marked photo").click()
        expect(card.get_by_role("link", name="Marked copy")).to_be_visible()
        card.get_by_text("Mentions and read receipts").click()
        card.get_by_label("Notify", exact=True).select_option("admins")
        card.get_by_role("button", name="Notify", exact=True).click()
        expect(card.get_by_role("status")).to_contain_text("delivered")
        page.get_by_role("button", name="My mentions").click()
        notice = page.locator("article").filter(has_text=note)
        notice.get_by_role("button", name="Mark read").click()
        expect(notice.get_by_role("button", name="Mark read")).to_have_count(0)
        page.get_by_role("button", name="Checklist templates").click()
        page.get_by_label("Template name").fill(template)
        page.get_by_label("Section", exact=True).fill("Arrival")
        page.get_by_label("Question", exact=True).fill("Measured pressure")
        page.get_by_label("Response", exact=True).select_option("number")
        page.get_by_role("button", name="Publish template").click()
        expect(page.get_by_role("status")).to_contain_text("Published revision 1")
        page.get_by_role("button", name="Chemical catalog", exact=True).click()
        page.get_by_label("Name", exact=True).fill(product)
        page.get_by_label("Registration number").fill("Registration-" + unique)
        page.get_by_label("Active ingredient").fill("Recorded label")
        page.get_by_label("Label concentration").fill("1.5")
        page.get_by_label("Unit", exact=True).fill("%")
        page.get_by_role("button", name="Save record").click()
        expect(page.get_by_role("status")).to_contain_text("saved")
        page.reload()
        page.get_by_role("button", name="Chemical catalog", exact=True).click()
        page.get_by_label("Record", exact=True).select_option(label=product)
        expect(page.get_by_label("Registration number")).to_have_value("Registration-" + unique)
        assert not errors, errors
        browser.close()

if __name__ == "__main__":
    main()
