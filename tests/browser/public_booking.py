"""Run against the disposable workspace started by pnpm dev:workspace."""
import asyncio
import base64
import os
import shutil
import unittest
from datetime import date, datetime, timedelta
from pathlib import Path
from urllib.parse import urlparse
from uuid import uuid4
from zoneinfo import ZoneInfo

from playwright.async_api import async_playwright, expect


class BookingBrowser(unittest.IsolatedAsyncioTestCase):
    async def test_find_next_day_and_multiservice_receipt(self):
        api = os.environ["FSM_API_ORIGIN"].rstrip("/")
        sites = os.environ["FSM_SITES_ORIGIN"].rstrip("/")
        for origin in (api, sites):
            self.assertIn(urlparse(origin).hostname, ("localhost", "127.0.0.1", "::1"))
        async with async_playwright() as playwright:
            api_client = await playwright.request.new_context(base_url=api)
            login = await api_client.post("/v1/session/login", data={
                "tenantId": os.environ["FSM_TEST_TENANT"], "email": os.environ["FSM_TEST_EMAIL"],
                "password": os.environ["FSM_TEST_PASSWORD"]
            })
            self.assertEqual(login.status, 200)
            session = (await login.json())["accessToken"]
            async def graph(query, variables=None):
                result = await api_client.post("/api/graphql/2026-11-01", headers={"Authorization": "Bearer "+session},
                                               data={"query":query,"variables":variables or {}})
                self.assertEqual(result.status, 200)
                doc = await result.json()
                self.assertFalse(doc.get("errors"), doc.get("errors"))
                return doc["data"]

            opening_day = datetime.now(ZoneInfo("America/New_York")).date() + timedelta(days=10)
            try:
                choices = await graph("{bookableServices{id name} teamMembers(limit:10){id state}}")
                named = {s["name"]:s["id"] for s in choices["bookableServices"]}
                member = next(m["id"] for m in choices["teamMembers"] if m["state"]=="active")
                form = await graph("mutation($i:PublishBookingFormInput!){publishBookingForm(input:$i){token}}",
                                   {"i":{"commandId":str(uuid4()),"name":"Weekly garden care","slug":"weekly-garden-"+uuid4().hex[:8],
                                         "timezone":"America/New_York","bookingType":"service","slotIntervalMinutes":30,
                                         "serviceIds":[named["Lawn care"],named["Garden maintenance"]],
                                         "workWindows":[{"memberId":member,"isoWeekday":opening_day.isoweekday(),
                                                         "localStart":"08:00","localEnd":"18:00"}],
                                         "pages":[{"heading":"Services","questions":[]}]}})
            finally:
                await api_client.post("/v1/session/logout", headers={"Authorization":"Bearer "+session}, data={})
                await api_client.dispose()
            browser = await playwright.chromium.launch(executable_path=shutil.which("chromium"))
            try:
                page = await browser.new_page(viewport={"width":390,"height":844})
                await page.goto(sites+"/book/"+form["publishBookingForm"]["token"])
                for name in ("Lawn care","Garden maintenance"):
                    await page.get_by_role("checkbox",name=name,exact=False).check()
                await page.get_by_role("button",name="Continue").click()
                await page.get_by_label("Full name").fill("Next opening customer")
                await page.get_by_label("Email",exact=True).fill(f"garden-{uuid4().hex}@example.test")
                resolving, release_resolution = asyncio.Event(), asyncio.Event()
                async def hold_resolution(route):
                    resolving.set()
                    await release_resolution.wait()
                    await route.continue_()
                await page.route("**/addresses/resolve", hold_resolution)
                await page.get_by_label("Search for your address").fill("1 Main")
                await page.get_by_role("button",name="1 Main Street",exact=False).click()
                await asyncio.wait_for(resolving.wait(), timeout=20)
                advance = page.get_by_role("button", name="Continue")
                try:
                    await expect(advance).to_be_disabled()
                finally:
                    release_resolution.set()
                async with page.expect_response(lambda r: r.url.endswith("/eligibility")) as pending:
                    await advance.click()
                self.assertEqual((await pending.value).status, 200)
                date_field = page.get_by_label("Appointment date")
                await date_field.fill('')
                await expect(page.get_by_text('Choose today or a later appointment date to see available times.')).to_be_visible()
                await expect(page.get_by_role('button',name='Find next available day')).to_have_count(0)
                await date_field.fill((opening_day-timedelta(days=1)).isoformat())
                await page.get_by_role("button",name="Find next available day").click()
                await expect(date_field).to_have_value(opening_day.isoformat())
                await page.get_by_role("radio").first.check()
                await page.get_by_role("button",name="Book appointment").click()
                await expect(page.get_by_role("heading",name="Appointment booked")).to_be_visible()
                receipt = page.locator("main dl.review")
                for text in ("Lawn care × 1 · $90.00","Garden maintenance × 1 · $145.00",
                             "150 minutes","$235.00","1 Main Street","Request reference"):
                    await expect(receipt).to_contain_text(text)
                reference = await receipt.locator('dd').last.inner_text()
                writes = []
                page.on('request',lambda request:writes.append(request.url) if request.url.endswith('/requests') else None)
                await page.reload()
                await expect(page.get_by_role('heading',name='Appointment booked')).to_be_visible()
                await expect(page.locator('main dl.review')).to_contain_text(reference)
                await expect(page.locator('main dl.review')).to_contain_text('$235.00')
                self.assertEqual(writes,[])
                await page.get_by_role('button',name='Book another service').click()
                await expect(page.get_by_role('heading',name='Choose your service')).to_be_visible()
                await expect(page.get_by_role('checkbox',name='Lawn care',exact=False)).not_to_be_checked()
                self.assertTrue(await page.evaluate("document.documentElement.scrollWidth <= innerWidth"))
            finally:
                await browser.close()

    async def test_request_with_photo_survives_reload_and_recovers_the_original_receipt(self):
        api = os.environ['FSM_API_ORIGIN'].rstrip('/')
        sites = os.environ['FSM_SITES_ORIGIN'].rstrip('/')
        self.assertIn(urlparse(api).hostname, ('localhost','127.0.0.1','::1'))
        self.assertIn(urlparse(sites).hostname, ('localhost','127.0.0.1','::1'))
        async with async_playwright() as pw:
            client = await pw.request.new_context(base_url=api)
            login = await client.post('/v1/session/login',data={
                'tenantId':os.environ['FSM_TEST_TENANT'],'email':os.environ['FSM_TEST_EMAIL'],'password':os.environ['FSM_TEST_PASSWORD']})
            headers = {'Authorization':'Bearer '+(await login.json())['accessToken']}
            try:
                published = await client.post('/api/graphql/2026-11-01',headers=headers,data={
                    'query':'mutation($i:PublishBookingFormInput!){publishBookingForm(input:$i){token}}',
                    'variables':{'i':{'commandId':str(uuid4()),'slug':'garden-photo-'+uuid4().hex[:8],
                        'name':'Garden repair assessment','bookingType':'request','timezone':'America/New_York',
                        'pages':[{'heading':'Garden photo','questions':[{'id':str(uuid4()),'label':'Site photo','kind':'images','required':True}]}]}}})
                body=await published.json();self.assertFalse(body.get('errors'),body.get('errors'))
                token=body['data']['publishBookingForm']['token']
            finally:
                await client.post('/v1/session/logout',headers=headers,data={});await client.dispose()
            browser=await pw.chromium.launch(executable_path=shutil.which('chromium'))
            try:
                context=await browser.new_context();page=await context.new_page();await page.goto(sites+'/book/'+token)
                await page.get_by_label('Full name').fill('Photo request verification')
                await page.get_by_label('Email',exact=True).fill('photo-'+uuid4().hex[:8]+'@example.test')
                await page.get_by_label('Search for your address').fill('1 Main')
                await page.get_by_role('button',name='1 Main Street',exact=False).click()
                await page.get_by_role('button',name='Continue').click()
                photo=page.get_by_label('Site photo')
                await photo.set_input_files({'name':'garden.png','mimeType':'image/png','buffer':base64.b64decode(
                    'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAFElEQVR4nGPkUpZmgAEmBiSAmwMADwMAULKkKnEAAAAASUVORK5CYII=')})
                await expect(page.get_by_text('garden.png',exact=False)).to_be_visible()
                await page.get_by_role('button',name='Continue').click()
                await page.reload()
                await expect(page.get_by_role('heading',name='Review your request')).to_be_visible()
                # window.open copies sessionStorage like a duplicated browser tab.
                async def duplicate():
                    async with page.expect_popup() as opened:
                        await page.evaluate("window.open(location.href, '_blank'); void 0")
                    tab=await opened.value
                    await expect(tab.get_by_role('heading',name='Review your request')).to_be_visible()
                    return tab
                edited=await duplicate()
                untouched=await duplicate()
                await edited.get_by_role('button',name='← Back').click()
                alternate=base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAYAAAAHCAIAAACk8qu6AAAAFElEQVR4nGOUc6tgQAVMDBiAxkIAdGIA6owI+VMAAAAASUVORK5CYII=')
                await edited.get_by_label('Site photo').set_input_files({'name':'shed.png','mimeType':'image/png','buffer':alternate})
                await edited.get_by_role('button',name='Continue').click()
                await expect(edited.get_by_role('heading',name='Review your request')).to_be_visible()
                await page.reload()
                await page.get_by_role('button',name='← Back').click()
                await expect(page.get_by_text('garden.png',exact=False)).to_be_visible()
                await page.get_by_role('button',name='Continue').click()
                submitted=[]
                async def drop_ack(route):
                    response=await route.fetch();submitted.append((response.status,await response.json(),route.request.post_data_json['submissionKey']))
                    await route.abort()
                await page.route('**/requests',drop_ack,times=1)
                await page.get_by_role('button',name='Send request').click()
                await expect(page.locator('main').get_by_role('alert')).to_be_visible()
                self.assertEqual(submitted[0][0],201,submitted[0][1])
                await page.reload()
                async with page.expect_response(lambda r:r.url.endswith('/requests')) as ack:
                    await page.get_by_role('button',name='Send request').click()
                recovered=await ack.value
                self.assertEqual((await recovered.json())['requestId'],submitted[0][1]['requestId'])
                self.assertEqual(recovered.request.post_data_json['submissionKey'],submitted[0][2])
                await expect(page.get_by_role('heading',name='Request received')).to_be_visible()
                for tab, filename in ((untouched,'garden.png'), (edited,'shed.png')):
                    await tab.reload()
                    await expect(tab.get_by_role('heading',name='Review your request')).to_be_visible()
                    await tab.get_by_role('button',name='← Back').click()
                    await expect(tab.get_by_text(filename,exact=False)).to_be_visible()
                await edited.get_by_role('button',name='Continue').click()
                async with edited.expect_response(lambda r:r.url.endswith('/requests')) as second_ack:
                    await edited.get_by_role('button',name='Send request').click()
                second=await second_ack.value
                assert second.status==201 and (await second.json())['requestId']!=submitted[0][1]['requestId']
                assert base64.b64decode(second.request.post_data_json['photos'][0]['base64'])==alternate

            finally:
                await browser.close()

    async def test_outside_area_date_switch_competition_and_receipt(self):
        origin = os.environ.get("FSM_SITES_ORIGIN", "http://127.0.0.1:3101")
        self.assertIn(urlparse(origin).hostname, ("localhost", "127.0.0.1", "::1"))
        async with async_playwright() as playwright:
            browser = await playwright.chromium.launch(executable_path=shutil.which("chromium"))
            desktop = await browser.new_page(viewport={"width": 1280, "height": 850})
            mobile = await browser.new_page(viewport={"width": 390, "height": 844}, is_mobile=True)
            await asyncio.gather(desktop.goto(origin), mobile.goto(origin))
            for page in (desktop, mobile):
                await expect(page.get_by_role("heading", name="Choose your service")).to_be_visible()
                await expect(page.get_by_text("$90.00", exact=True)).to_be_visible()
                self.assertTrue(await page.evaluate("document.documentElement.scrollWidth <= innerWidth"))
            if target := os.environ.get("FSM_BOOKING_SCREENSHOT_DIR"):
                folder = Path(target)
                folder.mkdir(exist_ok=True, parents=True)
                await desktop.screenshot(path=str(folder / "booking-desktop.png"))
                await mobile.screenshot(path=str(folder / "booking-mobile.png"))

            async def property_step(page, outside=False):
                await page.get_by_role("checkbox", name="Lawn care", exact=False).check()
                await page.get_by_role("button", name="Continue").click()
                await page.get_by_label("Full name").fill("Booking verification")
                await page.get_by_label("Email", exact=True).fill(f"test-{uuid4().hex}@example.test")

                async def choose_address(query, suggestion):
                    await page.get_by_label("Search for your address").fill(query)
                    await page.get_by_role("button", name=suggestion, exact=False).click()
                    await expect(page.get_by_label("Street address", exact=True)).to_be_visible()

                if outside:
                    await choose_address("115 State", "115 State Street")
                    await page.get_by_role("button", name="Continue").click()
                    await expect(page.get_by_role("alert").filter(has_text="outside our service area")).to_be_visible()
                    await page.get_by_role("button", name="Search again").click()
                await choose_address("1 Main", "1 Main Street")
                if outside:
                    await page.get_by_label('Street address',exact=True).fill('115 State Street')
                    await page.get_by_label('City',exact=True).fill('Montpelier')
                    await page.get_by_label('Postal code',exact=True).fill('05602')
                    await expect(page.get_by_label('Latitude')).to_have_value('')
                    await expect(page.get_by_label('Longitude')).to_have_value('')
                    await page.get_by_role('button',name='Continue').click()
                    await expect(page.get_by_role('heading',name='Your property and contact details')).to_be_visible()
                    await page.get_by_role('button',name='Search again').click()
                    await choose_address('1 Main','1 Main Street')
                    await page.reload()
                    await expect(page.get_by_role('heading',name='Your property and contact details')).to_be_visible()
                    await expect(page.get_by_label('Full name')).to_have_value('Booking verification')
                    await expect(page.get_by_label('Street address',exact=True)).to_have_value('1 Main Street')
                async with page.expect_response(lambda r: r.url.endswith("/eligibility")) as eligibility:
                    await page.get_by_role("button", name="Continue").click()
                self.assertEqual((await eligibility.value).status, 200)
                await expect(page.get_by_role("heading", name="Choose an appointment")).to_be_visible()

            await asyncio.gather(property_step(desktop, True), property_step(mobile))
            local_today = date.fromisoformat(await desktop.get_by_label("Appointment date").input_value())
            day = local_today + timedelta(days=2)
            key = day.isoformat()

            async def select_day(page):
                async with page.expect_response(lambda r: r.url.endswith("/slots") and
                        (r.request.post_data_json or {}).get("fromDay") == key) as pending:
                    await page.get_by_label("Appointment date").fill(key)
                self.assertTrue((await pending.value).ok)
                radios = page.get_by_role("radio")
                await expect(radios.first).to_be_visible()
                first = await radios.first.get_attribute("value")
                self.assertIsNotNone(first)
                scheduled_day = datetime.fromisoformat(first).astimezone(ZoneInfo("America/New_York")).date()
                self.assertEqual(scheduled_day, day)
                await radios.first.check()
                return first

            first_slot, second_slot = await asyncio.gather(select_day(desktop), select_day(mobile))
            self.assertEqual(first_slot, second_slot)

            async def submit(page):
                async with page.expect_response(lambda r: r.url.endswith("/requests")) as pending:
                    await page.get_by_role("button", name="Book appointment").click()
                response = await pending.value
                return response.status, await response.json()

            statuses = await asyncio.gather(submit(desktop), submit(mobile))
            self.assertEqual(sorted(s for s, _ in statuses), [201, 409])
            for page, (status, body) in zip((desktop, mobile), statuses):
                if status == 201:
                    await expect(page.get_by_role("heading", name="Appointment booked")).to_be_visible()
                    confirmed = datetime.fromisoformat(body["booking"]["startsAt"]).astimezone(ZoneInfo("America/New_York"))
                    self.assertEqual(confirmed.date(), day)
                    await expect(page.get_by_role("main")).to_contain_text(f"{day:%B} {day.day}, {day.year}")
                else:
                    await expect(page.get_by_role("alert").filter(has_text="no longer available")).to_be_visible()
                    await expect(page.get_by_role("radio", checked=True)).to_have_count(0)
                    await expect(page.locator(f'input[value="{first_slot}"]')).to_have_count(0)
            await browser.close()


if __name__ == "__main__":
    unittest.main()
