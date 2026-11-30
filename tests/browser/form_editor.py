"""Run the form editor through an authorized disposable workspace (staff-browser.py environment)."""
import os
from pathlib import Path
import re
from uuid import uuid4
from urllib.parse import urlparse
from playwright.sync_api import sync_playwright,expect
tenant=os.environ['FSM_TEST_TENANT']
origin=os.environ['FSM_WEB_ORIGIN'].rstrip('/')
name='Window cleaning intake '+uuid4().hex[:8]
with sync_playwright() as p:
 browser=p.chromium.launch(executable_path=os.environ.get('FSM_CHROMIUM'))
 page=browser.new_page(viewport={'width':1440,'height':960})
 page.set_default_timeout(30000)
 errors=[]
 page.on('pageerror',lambda err: errors.append(err))
 page.goto(origin+'/login')
 page.get_by_label('Workspace ID').fill(tenant)
 page.get_by_label('Email',exact=True).fill(os.environ['FSM_TEST_EMAIL'])
 page.get_by_label('Password').fill(os.environ['FSM_TEST_PASSWORD'])
 page.get_by_role('button',name='Sign in').click();page.wait_for_url('**/clients')
 page.goto(origin+'/forms')
 expect(page.get_by_role('button',name='New form')).to_be_enabled()
 page.get_by_role('button',name='New form').click()
 page.get_by_label('Form name').fill(name)
 image=next((Path(__file__).resolve().parents[1]/'runtime'/'fixtures').glob('*.jpg'))
 page.get_by_label('Business logo',exact=True).set_input_files(image)
 expect(page.get_by_text('Business logo selected')).to_be_visible()
 page.get_by_role('button',name='Pages & questions').click()
 page.get_by_role('button',name='Add question').click()
 page.get_by_label('Question label').fill('Glass condition')
 page.get_by_label('Answer type').select_option('single')
 page.get_by_label('Choices, one per line').fill('Clean\nStained')
 page.get_by_text('Required',exact=True).click()
 page.get_by_role('button',name='Add page',exact=True).click()
 page.get_by_label('Page heading').nth(1).fill('Access instructions')
 page.get_by_role('button',name='Services & availability').click()
 page.get_by_role('button',name='Set boundary').click()
 for field,val in [('South latitude','45'),('West longitude','-124'),('North latitude','47'),('East longitude','-122')]:page.get_by_label(field).fill(val)
 page.get_by_role('button',name='Use rectangular boundary').click()
 page.get_by_role('button',name='Publish form',exact=True).click()
 expect(page.get_by_text('Version 1 is published.')).to_be_visible()
 link=page.get_by_label('Customer link',exact=True).input_value()
 assert re.fullmatch(r'/book/[a-f0-9]{64}',urlparse(link).path)
 customer=browser.new_page()
 customer.goto(link)
 logo=customer.locator('header img.brand-logo')
 expect(logo).to_be_visible()
 customer.wait_for_function("document.querySelector('header img.brand-logo')?.naturalWidth > 0")
 customer.close()
 page.get_by_role('button',name='Booking forms',exact=True).click()
 page.get_by_role('button',name=re.compile(re.escape(name))).click()
 page.get_by_role('button',name='Pages & questions').click()
 expect(page.get_by_label('Question label')).to_have_value('Glass condition')
 page.get_by_label('Question label').fill('Glass condition today')
 page.get_by_role('button',name='Publish revision').click()
 expect(page.get_by_text('Version 2 is published.')).to_be_visible()
 assert page.get_by_label('Customer link',exact=True).input_value()==link
 page.set_viewport_size({'width':390,'height':844})
 page.get_by_role('button',name='Pages & questions').click()
 assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
 assert not errors,errors
 browser.close()
