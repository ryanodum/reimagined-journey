"""Run against the disposable workspace started by pnpm dev:workspace."""
import asyncio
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
                await page.get_by_role("button", name="Continue").click()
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
