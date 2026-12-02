"""Check the staff operational layouts with real records and tenant-scoped totals."""
import os
from uuid import uuid4
from pathlib import Path
from datetime import date, timedelta
from playwright.sync_api import expect, sync_playwright
from staff_transport import staff_graph

origin = os.environ['FSM_WEB_ORIGIN']
key = lambda: str(uuid4())
with sync_playwright() as playwright:
    browser = playwright.chromium.launch(executable_path=os.environ.get('FSM_CHROMIUM'))
    page = browser.new_page(viewport={'width':1440,'height':1000})
    def screenshot(name):
        output=os.environ.get('FSM_BROWSER_ARTIFACT_DIR')
        if output:
            folder=Path(output); folder.mkdir(parents=True,exist_ok=True)
            page.screenshot(path=folder/(name+'.png'),animations='disabled')
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.set_default_timeout(45000)
    expect.set_options(timeout=30000)
    page.goto(origin+'/login')
    page.get_by_label('Workspace ID').fill(os.environ['FSM_TEST_TENANT'])
    page.get_by_label('Email',exact=True).fill(os.environ['FSM_TEST_EMAIL'])
    page.get_by_label('Password').fill(os.environ['FSM_TEST_PASSWORD'])
    page.get_by_role('button',name='Sign in').click()
    page.wait_for_url('**/today')
    def graph(query, variables=None):
        return staff_graph(page,query,variables or {})
    data=graph('{clientDirectory(search:"Avery Morgan",archived:false,limit:5){id} dispatchResources{members{id name}} financialWorkspace}')
    client=data['clientDirectory'][0]['id']
    prop=graph('query($id:ID!){clientDetail(clientId:$id){properties{id}}}',{'id':client})['clientDetail']['properties'][0]['id']
    preferences=graph('{calendarPreferences{layout workKinds visibleMembers colors{key color} revision}}')['calendarPreferences']
    allowed=preferences['visibleMembers']
    members=data['dispatchResources']['members']
    member=next((m for m in members if m['id'] in allowed), members[0])
    def save_filters(kinds, visible, revision):
        query='mutation($input:CalendarPreferencesInput!){saveCalendarPreferences(input:$input){revision}}'
        return graph(query,{'input':{'layout':preferences['layout'],'colors':preferences['colors'],
                                      'workKinds':kinds,'visibleMembers':visible,
                                      'expectedRevision':revision}})['saveCalendarPreferences']['revision']
    # The same operator may have just saved a task-only calendar. Preserve that preference
    # while making this test's real visit and assigned worker visible in the team view.
    restored_revision=None
    if 'visit' not in preferences['workKinds'] or (allowed and member['id'] not in allowed):
        kinds=list(dict.fromkeys([*preferences['workKinds'],'visit']))
        visible=list(dict.fromkeys([*allowed,member['id']])) if allowed else []
        restored_revision=save_filters(kinds, visible, preferences['revision'])
    today=data['financialWorkspace']['today']
    dates=[str(date.fromisoformat(today)+timedelta(days=n)) for n in range(14, 42)]
    occupied=graph('query($from:String!,$to:String!,$member:ID){schedule(fromDay:$from,toDay:$to,memberId:$member){day startsAt}}',
                   {'from':dates[0],'to':dates[-1],'member':member['id']})['schedule']
    day=next(d for d in dates if not any(i['day']==d and i['startsAt'] for i in occupied))
    title='Heating inspection '+key()[:6]
    job=graph('mutation($input:CreateJobInput!){createJob(input:$input){id}}',{'input':{
        'requestId':key(),'kind':'one_off','title':title,'clientId':client,'propertyId':prop,'memberIds':[member['id']],
        'instructions':'Call before entering the mechanical room.','visits':[{'day':day,'localTime':'09:00','durationMinutes':90,'memberIds':[member['id']]}],
        'lines':[{'description':'Heating inspection','quantity':'1','unitPriceMinor':'12500','unitCostMinor':'2000'}]
    }})['createJob']['id']
    try:
        page.goto(origin+'/schedule?view=team&date='+day)
        board=page.get_by_role('region',name='Daily team timeline')
        expect(board).to_be_visible()
        work=board.get_by_role('button',name='Open appointment '+title,exact=False)
        expect(work).to_be_visible()
        screenshot('schedule')
        work.click()
        expect(page.get_by_role('complementary').filter(has_text=title)).to_be_visible()
        page.set_viewport_size({'width':390,'height':844})
        page.goto(origin+'/schedule?view=team&date='+day)
        route=page.locator('.team-route').filter(has=page.get_by_role('button',name=member['name'],exact=False)).first
        toggle=route.locator('.team-route-head')
        if toggle.get_attribute('aria-expanded')!='true':toggle.click()
        expect(route.get_by_text(title,exact=False)).to_be_visible()
        screenshot('compact-schedule')
        toggle.click()
        expect(toggle).to_have_attribute('aria-expanded','false')
        assert page.evaluate('document.documentElement.scrollWidth <= window.innerWidth + 1')
    finally:
        if restored_revision is not None:
            save_filters(preferences['workKinds'], allowed, restored_revision)
    page.set_viewport_size({'width':1440,'height':1000})
    page.goto(origin+'/jobs/'+job)
    expect(page.locator('.job-visit-summary')).to_contain_text('90')
    expect(page.locator('.job-crew-note')).to_contain_text('mechanical room')
    screenshot('job')
    quote=graph('mutation($input:CreateQuoteInput!){createQuote(input:$input){id}}',{'input':{
        'requestId':key(),'clientId':client,'propertyId':prop,'lines':[{'id':key(),'name':'Heating service','quantity':'1','unitPriceMinor':'12500'}]
    }})['createQuote']['id']
    page.goto(origin+'/quotes/'+quote)
    phone=page.get_by_role('region',name='Customer mobile layout')
    expect(phone).to_contain_text('Heating service')
    page.get_by_label('Item name').first.fill('Furnace service')
    expect(phone).to_contain_text('Furnace service')
    expect(phone).not_to_contain_text('Internal profit')
    screenshot('quote')
    invoice=graph('mutation($input:FinancialIssue!){issueFinancialInvoice(input:$input)}',{'input':{
        'commandId':key(),'clientId':client,'currency':data['financialWorkspace']['currency'],'issuedOn':today,
        'lines':[{'description':'Heating inspection','quantity':'1','unitPriceMinor':'12500','taxable':False}]
    }})['issueFinancialInvoice']
    page.goto(origin+'/billing')
    page.get_by_label('Find invoice').fill(invoice['number'])
    expect(page.get_by_label('Invoice totals').get_by_text('$125.00',exact=True)).to_be_visible()
    expect(page.get_by_label('Selected invoice')).to_contain_text(invoice['number'])
    screenshot('billing')
    page.get_by_label('Find invoice').fill('Missing '+key())
    expect(page.get_by_text('No invoices match the current filters.')).to_be_visible()
    page.goto(origin+'/workforce')
    week=page.get_by_role('region',name='Weekly team timesheets')
    expect(week.get_by_role('button',name=member['name'],exact=False)).to_be_visible()
    screenshot('team-time')
    previous=week.locator('.period-step strong').inner_text()
    week.get_by_label('Previous timesheet week').click()
    expect(week.locator('.period-step strong')).not_to_have_text(previous)
    week.get_by_role('button',name=member['name'],exact=False).click()
    expect(page.get_by_role('combobox',name='Team member',exact=True).first).to_have_value(member['id'])
    assert not errors, errors
    browser.close()
print('Verified live staff team scheduling, compact expansion, job context, customer quote preview, filtered invoice totals and weekly time.')
