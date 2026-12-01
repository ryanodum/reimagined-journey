import os,re
from playwright.sync_api import expect,sync_playwright
with sync_playwright() as pw:
    b=pw.chromium.launch(executable_path=os.environ.get('FSM_CHROMIUM'));p=b.new_page(viewport={'width':1280,'height':860})
    expect.set_options(timeout=30000);p.goto(os.environ['FSM_WEB_ORIGIN']+'/login')
    for label,key in [('Workspace ID','FSM_TEST_TENANT'),('Email','FSM_TEST_EMAIL'),('Password','FSM_TEST_PASSWORD')]:
        p.get_by_label(label,exact=True).fill(os.environ[key])
    p.get_by_role('button',name='Sign in').click();p.wait_for_url('**/today')
    p.get_by_role("link", name="Clients", exact=True).click()
    p.get_by_label('Search clients').fill('Avery Morgan');expect(p.get_by_text('Avery Morgan',exact=True)).to_be_visible()
    p.get_by_role('button',name='Analyze visible records').click();expect(p.get_by_role('heading',name='List insights')).to_be_visible()
    panel=p.get_by_role('region',name='List insights');expect(panel.get_by_text('1 of 1 selected records',exact=False)).to_be_visible()
    expect(panel.get_by_text('Avery Morgan',exact=False)).to_be_visible()
    p.get_by_label('Search clients').fill('no matching clients x775');expect(p.get_by_text('No matching clients',exact=True)).to_be_visible();expect(panel).to_have_count(0)
    p.locator('[data-office-tools]:visible').click();p.get_by_role('link',name='Assistant',exact=True).click();p.get_by_label('Workspace',exact=True).select_option('Business coaching');p.get_by_label('Question').fill('Write a seasonal maintenance marketing email.')
    p.get_by_role('button',name='Send question').click();field=p.get_by_label('Editable coaching response');expect(field).to_have_value(re.compile('Plan your next maintenance visit'))
    field.fill('An edited invitation for a maintenance visit.');expect(field).to_have_value('An edited invitation for a maintenance visit.')
    b.close()
print('Verified list-scoped recommendations, changing customer filters, editable marketing advice and coaching through the staff app.')
