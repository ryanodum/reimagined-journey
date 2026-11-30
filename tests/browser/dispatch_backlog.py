"""Exercise backlog pagination, persisted manual order, and the master property route on a local staff workspace."""
import json
import os
from datetime import date, timedelta
from urllib.parse import urlparse
from urllib.request import Request, urlopen
from uuid import uuid4

from playwright.sync_api import expect, sync_playwright

api = os.environ["FSM_API_ORIGIN"].rstrip("/")
web = os.environ["FSM_WEB_ORIGIN"].rstrip("/")
assert all(urlparse(url).hostname in ("localhost", "127.0.0.1", "::1") for url in (web, api))
tenant = os.environ["FSM_TEST_TENANT"]
email, password = os.environ["FSM_TEST_EMAIL"], os.environ["FSM_TEST_PASSWORD"]
suffix = uuid4().hex[:8]
start = (date.today() + timedelta(days=4)).isoformat()


def post(path, body, token=None):
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = "Bearer " + token
    req = Request(api + path, json.dumps(body).encode(), headers, method="POST")
    with urlopen(req, timeout=35) as response:
        return json.loads(response.read() or "null")


token = post("/v1/session/login", dict(tenantId=tenant, email=email, password=password))["accessToken"]


def gql(doc, variables=None):
    result = post("/api/graphql/2026-11-01", {"query": doc, "variables": variables or {}}, token)
    assert "errors" not in result, result.get("errors")
    return result["data"]


def mutation(name, typename, data, fields="id"):
    return gql("mutation($i:" + typename + "!){" + name + "(input:$i){" + fields + "}}", {"i": data})[name]


def fixture():
    members = gql("{dispatchResources{members{id name}}}")["dispatchResources"]["members"]
    member = next((m for m in members if m["name"] == "Local owner"), members[0])
    customer = mutation("createClient", "CreateClientInput", dict(requestId=str(uuid4()), displayName="Backlog Gardens " + suffix, kind="company"))
    stops = []
    for n in range(2):
        address = f"{n+1} Dispatch Lane {suffix}"
        prop = mutation("createProperty", "CreatePropertyInput", dict(requestId=str(uuid4()), clientId=customer["id"], addressLine=address, city="Boston", countryCode="US", latitude=42.0+n*0.005, longitude=-71))
        job = mutation("createJob", "CreateJobInput", dict(requestId=str(uuid4()), clientId=customer["id"], propertyId=prop["id"], title=f"Dispatch route {n+1} {suffix}",
            kind="one_off", visits=[{"day":start,"durationMinutes":30,"memberIds":[member["id"]]}]), "id visits{id}")
        stops.append((prop["id"], address, job["visits"][0]["id"]))
    for n in range(14):
        mutation("createCalendarItem", "DispatchCreateInput", dict(commandId=str(uuid4()), kind="task", title=f"Backlog task {suffix} {n:02d}", day=None, durationMinutes=30, timezone="Etc/UTC"))
    return member, stops


def run():
    member, stops = fixture()
    with sync_playwright() as runner:
        browser = runner.chromium.launch(executable_path=os.environ.get("FSM_CHROMIUM"))
        page = browser.new_page(viewport={"width":1460, "height":970})
        errors=[]
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.set_default_timeout(45000)
        page.goto(web + "/login")
        page.get_by_label("Workspace ID").fill(tenant)
        page.get_by_label("Email", exact=True).fill(email)
        page.get_by_label("Password").fill(password)
        page.get_by_role("button", name="Sign in", exact=True).click()
        page.wait_for_url(lambda url: "/login" not in url)
        page.goto(web + "/schedule")
        expect(page.get_by_role("heading", name="Schedule", exact=True)).to_be_visible()
        backlog = page.get_by_role("region", name="Dispatch backlog")
        select = backlog.get_by_label("Sort backlog")
        select.select_option("value")
        expect(backlog.get_by_role("list", name="Backlog work").locator("li").first).to_be_visible()
        select.select_option("client")
        select.select_option("manual")
        tasks = backlog.get_by_role("list", name="Backlog work").locator("li")
        expect(tasks.first).to_be_visible()
        expect(backlog.get_by_role("button",name="Load more work")).to_be_visible()
        backlog.get_by_role("button",name="Load more work").click()
        expect(tasks.nth(12)).to_be_visible()
        first = tasks.nth(0).locator(".dc-card-open strong").inner_text()
        second = tasks.nth(1).locator(".dc-card-open strong").inner_text()
        backlog.get_by_role("button",name="Move "+second+" up",exact=True).click()
        expect(tasks.first.locator(".dc-card-open strong")).to_have_text(second)
        expect(tasks.nth(1).locator(".dc-card-open strong")).to_have_text(first)
        # Reload the staff workspace to prove the keyboard move persists in PostgreSQL.
        page.reload()
        backlog.get_by_label("Sort backlog").select_option("manual")
        expect(tasks.first.locator(".dc-card-open strong")).to_have_text(second)
        page.get_by_label("Schedule date").fill(start)
        page.get_by_role("button",name="Plan routes",exact=True).click()
        page.get_by_label("Route worker").select_option(member["id"])
        panel=page.get_by_role("region",name="Master property route")
        panel.get_by_role("button",name="Edit master route").click()
        for prop,address,_ in stops:
            panel.get_by_label("Find master route property").fill(address)
            panel.get_by_label("Property to add").select_option(prop)
            panel.get_by_role("button",name="Add property",exact=True).click()
        order=panel.get_by_role("list",name="Master property order").locator("li")
        panel.get_by_role("button",name="Move "+stops[1][1]+", Boston earlier",exact=True).click()
        expect(order.first).to_contain_text(stops[1][1])
        panel.get_by_role("button",name="Save property order").click()
        expect(panel.get_by_role("status")).to_have_text("Property order saved.")
        panel.get_by_role("button",name="Reorder remaining stops").click()
        expect(panel.get_by_role("status")).to_have_text("Remaining stops reordered.")
        routes=gql("query($d:String!,$m:ID!){dispatchRoutes(fromDay:$d,toDay:$d,memberId:$m){stops{visitId}}}",{"d":start,"m":member["id"]})["dispatchRoutes"]
        ids=[s["visitId"] for s in routes[0]["stops"]]
        assert ids.index(stops[1][2]) < ids.index(stops[0][2])
        assert "Fieldwork" in page.title() or "Schedule" in page.title()
        assert not errors,errors
        browser.close()


try:
    run()
finally:
    post("/v1/session/logout", {}, token)
