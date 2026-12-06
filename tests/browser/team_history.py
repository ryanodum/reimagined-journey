"""Verify staff account activity, CSV preferences, and a request's own history."""
from staff_transport import staff_graph

import csv
import subprocess
import os
from uuid import uuid4
from urllib.parse import urlparse
from playwright.sync_api import expect,sync_playwright

web=os.environ['FSM_WEB_ORIGIN'].rstrip('/')
assert urlparse(web).hostname in ('localhost','127.0.0.1','::1')
with sync_playwright() as p:
    browser=p.chromium.launch(executable_path=os.getenv('FSM_CHROMIUM'))
    page=browser.new_page(accept_downloads=True)
    page.set_default_timeout(60000)
    expect.set_options(timeout=60000)
    page.goto(web+'/login',wait_until='domcontentloaded')
    page.get_by_label('Workspace ID').fill(os.environ['FSM_TEST_TENANT'])
    page.get_by_label('Email',exact=True).fill(os.environ['FSM_TEST_EMAIL'])
    page.get_by_label('Password').fill(os.environ['FSM_TEST_PASSWORD'])
    page.get_by_role('button',name='Sign in').click()
    page.wait_for_url('**/today',timeout=120000)
    def graph(query,variables=None):
        return staff_graph(page,query,variables)
    customer=graph('{clientDirectory(search:"Avery Morgan",limit:5){id}}')['clientDirectory'][0]['id']
    label='Revisión Côte-du-Sud '+uuid4().hex[:8]
    record=graph('mutation($i:RecordInquiryInput!){recordInquiry(input:$i){id}}',{'i':{
        'commandId':str(uuid4()),'clientId':customer,'summary':label}})['recordInquiry']['id']
    page.goto(web+'/activity',wait_until='domcontentloaded')
    page.locator('select').select_option('request')
    link=page.get_by_role('link',name=label,exact=True).first
    expect(link).to_be_visible()
    with page.expect_download() as dl:
        page.get_by_role('button',name='Download CSV').click()
    with open(dl.value.path(), encoding='utf-8-sig',newline='') as f:
        assert any(label in row for row in csv.reader(f))
    page.get_by_text('Notification preferences',exact=True).click()
    preference=page.get_by_role('checkbox',name='Show request activity',exact=True)
    preference.click()
    expect(preference).not_to_be_checked()
    expect(link).to_have_count(0)
    preference.click()
    expect(preference).to_be_checked()
    link.click()
    page.wait_for_url('**/history/request/'+record)
    expect(page.get_by_role('heading',name='Record history')).to_be_visible()
    expect(page.get_by_text('request created',exact=True)).to_be_visible()
    expect(page.get_by_text(label,exact=True).first).to_be_visible()
    draft = graph('mutation{createDraftNote(body:"Temporary QA audit note")}')['createDraftNote']
    graph('mutation($id:ID!){deleteDraftNote(id:$id)}', {'id':draft['id']})
    audit = next(row for row in graph('{deletedRecords}')['deletedRecords'] if row['recordId']==draft['id'])
    assert audit['actorName'] and audit['actorName'] != audit['actorId']
    page.goto(web+'/settings/audit/deletions')
    expect(page.get_by_role('columnheader',name='Deleted by')).to_be_visible()
    expect(page.get_by_title(audit['actorId'],exact=True).first).to_have_text(audit['actorName'])
    # Exercise the same account controls an owner uses, restoring each original setting.
    page.goto(web+'/settings/subscription')
    additional=page.get_by_label('Additional billed seats')
    initial=int(additional.input_value())
    for quantity in (initial+1,initial):
        additional.fill(str(quantity))
        page.get_by_role('button',name='Review plan change').click()
        page.get_by_role('button',name='Confirm change').click()
        expect(page.get_by_text('Subscription updated.',exact=True)).to_be_visible()
        assert graph('{commercialAccount}')['commercialAccount']['extraSeats']==quantity
    page.goto(web+'/settings/regional')
    week=page.get_by_label('First day of week')
    original=week.input_value()
    week.select_option('7')
    page.get_by_role('button',name='Save regional settings').click()
    expect(page.get_by_text('Regional settings saved.')).to_be_visible()
    page.get_by_role('link',name='Schedule',exact=True).click()
    page.get_by_role('button',name='Week',exact=True).click()
    expect(page.locator('.dc-headrow > div span').first).to_have_text('Sun')
    page.get_by_role('button',name='Month',exact=True).click()
    expect(page.locator('.dc-month > b').first).to_have_text('Sun')
    page.goto(web+'/settings/regional')
    page.get_by_label('First day of week').select_option(original)
    page.get_by_role('button',name='Save regional settings').click()
    expect(page.get_by_text('Regional settings saved.')).to_be_visible()
    member=str(uuid4())
    subprocess.run(['docker','exec','-i',os.environ['FSM_TEST_MAIL_CONTAINER'],'psql','-X','-q','-v','ON_ERROR_STOP=1','-U','postgres',
        '-v','member='+member,'-v','tenant='+os.environ['FSM_TEST_TENANT']],check=True,text=True,input="""
        BEGIN;
        INSERT INTO identities(id,email) VALUES(:'member',:'member'||'@example.test');
        INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state,activated_at)
        VALUES(:'tenant',:'member',:'member','Roster regression technician','field_crew','active',now());
        COMMIT;
    """)
    page.goto(web+'/settings/team')
    teammate=page.get_by_role('button',name='Manage Roster regression technician',exact=True)
    expect(teammate).to_be_visible()
    teammate.click()
    role=page.get_by_label('Preset role')
    initial_role=role.input_value()
    for key in ('crew_lead' if initial_role!='crew_lead' else 'senior_field_crew',initial_role):
        role.select_option(key)
        page.get_by_role('button',name='Save role').click()
        expect(page.get_by_text('Team access updated.',exact=True)).to_be_visible()
        expect(page.get_by_role('button',name='Save role')).to_be_disabled()
    browser.close()
