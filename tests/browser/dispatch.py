"""Use the staff schedule to move, resize, bulk edit and dispatch work on a real property."""
import json
import os
from urllib.request import Request, urlopen
from uuid import uuid4
from playwright.sync_api import expect, sync_playwright

def main():
    tenant, email, password = [os.environ[x] for x in ('FSM_TEST_TENANT','FSM_TEST_EMAIL','FSM_TEST_PASSWORD')]
    api, web = [os.environ[x].rstrip('/') for x in ('FSM_API_ORIGIN','FSM_WEB_ORIGIN')]
    def post(path, data, token=None):
        headers = {'Content-Type': 'application/json'}
        if token:
            headers['Authorization'] = 'Bearer ' + token
        with urlopen(Request(api + path, json.dumps(data).encode(), headers), timeout=20) as res:
            return json.load(res)
    token = post('/v1/session/login', {'tenantId':tenant,'email':email,'password':password})['accessToken']
    def gql(query, variables=None):
        data = post('/api/graphql/2026-11-01', {'query':query,'variables':variables or {}}, token)
        assert not data.get('errors'), data.get('errors')
        return data['data']
    fixture = gql('{clientDirectory(search:"Avery Morgan",archived:false,limit:10){id displayName} dispatchResources{members{id name}} regionalSettings{timezone}}')
    customer = fixture['clientDirectory'][0]['id']
    prop = gql('query($id:ID!){clientDetail(clientId:$id){properties{id}}}',{'id':customer})['clientDetail']['properties'][0]['id']
    owner = fixture['dispatchResources']['members'][0]
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=os.getenv('FSM_CHROMIUM'))
        page = browser.new_page(viewport={'width':1440,'height':960})
        errors = []
        page.on('pageerror', lambda e:errors.append(str(e)))
        expect.set_options(timeout=15000)
        page.goto(web+'/login')
        page.get_by_label('Workspace ID').fill(tenant)
        page.get_by_label('Email',exact=True).fill(email)
        page.get_by_label('Password').fill(password)
        page.get_by_role('button',name='Sign in').click()
        page.wait_for_url('**/today')
        page.get_by_role('link',name='Schedule',exact=True).click()
        page.get_by_role('button',name='Add work').wait_for()
        day = page.get_by_label('Schedule date').input_value()
        suffix = uuid4().hex[:7]
        names = ['Service van check '+suffix,'Parts pickup '+suffix]
        job = 'Pump service '+suffix
        gql('mutation($i:CreateJobInput!){createJob(input:$i){id}}',{'i':{'requestId':str(uuid4()),'title':job,'kind':'one_off','clientId':customer,'propertyId':prop,'memberIds':[owner['id']],'visits':[{'day':day,'durationMinutes':60,'memberIds':[owner['id']]}]}})
        page.get_by_role('button',name='Day',exact=True).click()
        for idx,title in enumerate(names):
            page.get_by_role('button',name='Add work').click()
            panel=page.get_by_role('region',name='Add scheduled work')
            panel.get_by_label('Title',exact=True).fill(title)
            panel.get_by_label('Start time',exact=False).fill('09:00' if idx==0 else '11:00')
            panel.get_by_role('checkbox',name=owner['name']).check()
            panel.get_by_role('button',name='Create scheduled item').click()
            expect(page.get_by_role('button',name='Open '+title)).to_be_visible()
        lane=page.locator('.dc-timelane[data-day="'+day+'"]')
        first=lane.locator('.dc-item').filter(has_text=names[0])
        first.drag_to(lane,target_position={'x':160,'y':225})
        expect(page.get_by_text('Schedule updated.',exact=True)).to_be_visible()
        open_first=page.get_by_role('button',name='Open '+names[0])
        open_first.click()
        expect(page.get_by_label('Start time',exact=False)).not_to_have_value('09:00')
        page.get_by_role('button',name='Close '+names[0]).click()
        before=first.get_attribute('data-version')
        first.locator('.dc-resize').drag_to(lane,target_position={'x':160,'y':320})
        expect(first).not_to_have_attribute('data-version',before)
        open_first.click()
        expect(page.get_by_label('Duration',exact=False)).not_to_have_value('30')
        page.get_by_role('button',name='Close '+names[0]).click()
        for name in names:
            page.get_by_role('checkbox',name='Select '+name).check()
        edit_selected = page.get_by_role('button',name='Edit selected work')
        edit_selected.click()
        page.get_by_label('Timing',exact=True).select_option('anytime')
        # A second session touches one row while this editor holds the old version.
        rows = gql('query($d:String!){schedule(fromDay:$d,toDay:$d){id title version durationMinutes}}', {'d': day})['schedule']
        raced = next(row for row in rows if row['title'] == names[0])
        gql('mutation($i:DispatchBulkInput!){bulkChangeSchedule(input:$i){id version}}', {
            'i': {'commandId': str(uuid4()), 'changes': [{'itemId': raced['id'],
                  'expectedVersion': raced['version'], 'durationMinutes': raced['durationMinutes']}]},
        })
        page.get_by_role('button',name='Apply changes').click()
        expect(page.get_by_role('region',name='Recent operations')).to_contain_text('Failed')
        expect(first).to_have_attribute('data-version', str(raced['version'] + 1))
        for name in names:
            expect(page.get_by_role('checkbox',name='Select '+name)).to_be_checked()
        edit_selected.click()
        page.get_by_label('Timing',exact=True).select_option('anytime')
        page.get_by_role('button',name='Apply changes').click()
        for name in names:
            expect(page.get_by_label('Anytime on '+day).get_by_role('button',name='Open '+name)).to_be_visible()
        page.get_by_role('button',name='Week',exact=True).click()
        expect(page.get_by_role('region',name='Week calendar')).to_be_visible()
        page.get_by_role('button',name='Month',exact=True).click()
        expect(page.get_by_role('button',name='Open '+names[0]).first).to_be_visible()
        page.get_by_role('button',name='Map',exact=True).click()
        pin=page.get_by_role('button',name='Locate '+job,exact=False).first
        pin.click()
        expect(page.locator('.dc-map-focus')).to_contain_text(job)
        page.get_by_role('button',name='Plan routes').click()
        endpoint=page.get_by_label('Endpoint for '+job,exact=False).first
        endpoint.select_option('first')
        expect(page.get_by_text('Route endpoint saved.')).to_be_visible()
        page.get_by_label('Days to optimize').select_option('7')
        page.get_by_role('button',name='Optimize route').click()
        expect(page.get_by_text('Route order saved.')).to_be_visible()
        page.get_by_label('Route worker').select_option(label='Entire team')
        with page.expect_response(lambda r: r.request.method=='POST' and 'optimizeAnytimeRoutes' in (r.request.post_data or '')) as entire:
            page.get_by_role('button',name='Optimize team routes',exact=True).click()
        assert entire.value.request.post_data_json['variables']['input']['memberId'] is None
        assert not entire.value.json().get('errors')
        page.get_by_role('button',name='Close Route planning').click()
        page.get_by_role('button',name='Crews',exact=True).click()
        page.get_by_label('Crew name').fill('North '+suffix)
        page.get_by_role('button',name='Create crew').click()
        expect(page.get_by_text('Crew saved.')).to_be_visible()
        page.get_by_label('Crew for '+owner['name']).select_option(label='North '+suffix)
        expect(page.get_by_text('Crew assignments updated.')).to_be_visible()
        assert not errors, errors
        browser.close()

if __name__ == '__main__':
    main()
