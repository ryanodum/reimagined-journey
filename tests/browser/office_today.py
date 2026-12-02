"""Exercise the staff landing, first-day steps, workspace search and phone navigation."""
import os
from pathlib import Path
from playwright.sync_api import expect, sync_playwright
from staff_transport import staff_graph
from today_refresh import verify_today_refresh

origin = os.environ["FSM_WEB_ORIGIN"].rstrip("/")
with sync_playwright() as playwright:
    browser = playwright.chromium.launch(executable_path=os.environ.get("FSM_CHROMIUM"))
    context = browser.new_context(viewport={"width": 1440, "height": 1000}, locale="en-US")
    page = context.new_page()
    page.set_default_timeout(90000)
    expect.set_options(timeout=90000)
    page.goto(origin + "/login",wait_until="domcontentloaded",timeout=120000)
    for label, key in [("Workspace ID", "FSM_TEST_TENANT"), ("Email", "FSM_TEST_EMAIL"), ("Password", "FSM_TEST_PASSWORD")]:
        page.get_by_label(label, exact=True).fill(os.environ[key])
    page.get_by_role("button", name="Sign in", exact=True).click()
    page.wait_for_url("**/today", timeout=60000)
    data = staff_graph(page, """{
      staffWorkspaceIdentity{businessName memberName actions}
      staffWorkspaceHome{hour work{done inProgress late upcoming tomorrow} setup{account clients}}
    }""")
    home = data["staffWorkspaceHome"]
    identity = data["staffWorkspaceIdentity"]
    expect(page.locator(".office-company")).to_contain_text(identity["businessName"])
    if home["setup"] and not home["setup"]["clients"]:
        page.get_by_role("link", name="View today").click()
    hello = "Good morning" if home["hour"] < 12 else "Good afternoon" if home["hour"] < 18 else "Good evening"
    expect(page.get_by_role("heading", name=hello + ", " + identity["memberName"].split()[0])).to_be_visible()
    if home["work"]:
        for key in ("done", "late", "upcoming"):
            expect(page.locator(f'.office-stats [data-state="{key}"] dd')).to_have_text(str(home["work"][key]))
    if home["setup"]:
        page.get_by_role("link", name="Setup checklist").click()
        expect(page.get_by_role("progressbar", name="Setup progress")).to_be_visible()
        step = page.get_by_role("button", name="Invite your crew", exact=False)
        if step.get_attribute("aria-expanded") != "true":
            step.click()
        expect(page.get_by_role("link", name="Team invitations")).to_have_attribute("href", "/settings/team")
        page.get_by_role("link", name="View today").click()
        page.wait_for_url("**/today?view=work")
        expect(page.get_by_role("heading",name=hello + ", " + identity["memberName"].split()[0])).to_be_visible()
    assert verify_today_refresh(context, origin) == [5, 2, 2]
    page.get_by_role("button", name="Search workspace").click()
    page.get_by_placeholder("Search pages or clients").fill("Avery Morgan")
    expect(page.get_by_role("dialog").get_by_role("link", name="Avery Morgan")).to_be_visible()
    page.keyboard.press("Escape")
    page.get_by_role("button", name="Workspace tools").click()
    expect(page.get_by_role("dialog").get_by_role("link", name="Language", exact=True)).to_be_visible()
    page.keyboard.press("Escape")
    page.evaluate("document.fonts.ready")
    assert page.evaluate("document.fonts.check('600 24px Barlow') && document.fonts.check('400 14px Inter')")
    out=os.environ.get("FSM_SCREENSHOT_DIR")
    if out:
        Path(out).mkdir(parents=True,exist_ok=True)
        page.screenshot(path=str(Path(out)/"staff-today-desktop.png"))
    page.set_viewport_size({"width":390,"height":844})
    expect(page.get_by_role("heading", name="Today", exact=True)).to_be_visible()
    dock=page.get_by_role("navigation", name="Mobile navigation")
    expect(dock).to_be_visible()
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    if out: page.screenshot(path=str(Path(out)/"staff-today-phone.png"))
    dock.get_by_role("button", name="Work", exact=True).click()
    expect(page.get_by_role("dialog").get_by_role("link", name="Jobs", exact=True)).to_have_attribute("href","/jobs")
    page.keyboard.press("Escape")
    page.get_by_role("button", name="Create new").click()
    expect(page.get_by_role("dialog").get_by_role("link", name="New client")).to_have_attribute("href","/clients/new")
    page.keyboard.press("Escape")
    dock.get_by_role("button",name="More").click()
    page.get_by_role("dialog").get_by_role("button",name="Sign out").click()
    page.wait_for_url("**/login")
    assert not any(c["name"]=="fieldwork_staff" for c in context.cookies())
    browser.close()
print("Verified authenticated Today counts, checklist, customer search, desktop rail, mobile dock, create actions and sign-out.")
