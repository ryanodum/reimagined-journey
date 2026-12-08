"""Run the Expo app with Chromium's network actually disabled, including an offline cold reload."""
import os
from pathlib import Path
from playwright.sync_api import expect, sync_playwright
from offline_browser import reload_offline

expect.set_options(timeout=30000)
photo=Path(__file__).resolve().parents[3]/'tests/runtime/fixtures/inspection-flower.jpg'

def main():
    with sync_playwright() as pw:
        browser=pw.chromium.launch(executable_path=os.environ.get('FSM_CHROMIUM'))
        ctx=browser.new_context(viewport={'width':390,'height':844},service_workers='allow',geolocation={'latitude':44.479,'longitude':-73.212,'accuracy':5},permissions=['geolocation'])
        page=ctx.new_page()
        network = ctx.new_cdp_session(page)
        # Hold only the second authoritative read so a real dispatcher can edit the
        # selected visit after the first snapshot has become visible.
        page.add_init_script("""const fieldFetch=window.fetch;
          window.fetch=async function(url,init) {
            if(window.holdFieldConfirmation && String(url).includes('/v1/field/snapshot')
                && /[?&]contentHash=[a-f0-9]{64}/.test(String(url))) {
              window.holdFieldConfirmation=false;
              await new Promise(resolve=>window.releaseFieldConfirmation=resolve);
              const response=await fieldFetch.apply(this,arguments);
              window.fieldConfirmation=await response.clone().json();
              // Simulate losing the response after the server authorized the edited
              // route. Online writes stay locked until a successful retry.
              return new Response(JSON.stringify({error:{code:'503',message:'Confirmation interrupted'}}),
                {status:503,headers:{'Content-Type':'application/json'}});
            }
            return fieldFetch.apply(this,arguments);
          };""")
        errors=[]
        page.on('pageerror',lambda e:errors.append(str(e)))
        card_calls=[]
        page.on('request',lambda r:card_calls.append(r.method) if r.url.endswith('/card-present') else None)
        page.goto(os.environ['FSM_MOBILE_ORIGIN'])

        page.get_by_label('Email',exact=True).fill(os.environ['FSM_TEST_EMAIL'])
        page.get_by_label('Password',exact=True).fill(os.environ['FSM_TEST_PASSWORD'])
        b=lambda name:page.get_by_role('button',name=name,exact=True)
        tab=lambda name:page.get_by_role('tab',name=name,exact=True)
        shot_dir=os.environ.get('FSM_BROWSER_ARTIFACTS')
        def shot(name):
            if shot_dir:
                Path(shot_dir).mkdir(parents=True,exist_ok=True)
                page.screenshot(path=str(Path(shot_dir)/(name+'.png')))
        def phone():
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
        if os.environ.get('FSM_SEED_LEGACY_VISIT_TIMER')!='true':
            page.evaluate("window.holdFieldConfirmation=true")
        b('Sign in').click()
        expect(page.get_by_role('heading',name='Your day')).to_be_visible()
        expect(b('Open Irrigation field inspection')).to_be_visible()
        if os.environ.get('FSM_SEED_LEGACY_VISIT_TIMER')=='true':
            page.wait_for_function("navigator.serviceWorker.controller !== null",timeout=30000)
            b('Open Valve follow-up').click()
            expect(page.get_by_text('Visit completed',exact=True)).to_be_visible()
            expect(b('Stop timer')).to_be_enabled()
            expect(b('Start timer')).to_have_count(0)
            expect(b('Save note')).to_have_count(0)
            expect(b('Finish visit')).to_have_count(0)
            ctx.set_offline(True)
            expect(page.get_by_text('Offline',exact=True)).to_be_visible()
            b('Stop timer').click()
            expect(b('Stop timer')).to_have_count(0)
            expect(b('Start timer')).to_have_count(0)
            b('Sync queue').click()
            expect(page.get_by_text('1 pending',exact=False)).to_be_visible()
            ctx.set_offline(False)
            expect(page.get_by_text('0 pending',exact=False)).to_be_visible(timeout=20000)
            tab('Timesheet').click()
            expect(b('Clock in')).to_be_visible()
            assert not errors,errors
            browser.close()
            print('Passed completed visit offline clock-out, reconnect and personal Timesheet confirmation.')
            return
        page.wait_for_function("typeof window.releaseFieldConfirmation==='function'")
        b('Open Irrigation field inspection').click()
        expect(page.get_by_role('heading',name='Irrigation field inspection')).to_be_visible()
        expect(page.get_by_text('Check the irrigation valves at the service entrance.',exact=True)).to_be_visible()
        expect(b('Start timer')).to_have_count(0)
        expect(b('Finish visit')).to_have_count(0)
        expect(page.get_by_label('Visit note')).to_have_count(0)
        changed=page.evaluate("""async () => {
          const post=async (query,variables)=>{
            const response=await fetch('/mobile-api/api/graphql/2026-11-01',{method:'POST',
              headers:{'content-type':'application/json'},body:JSON.stringify({query,variables})});
            const data=await response.json();if(data.errors)throw Error(data.errors[0].message);return data.data;
          };
          const from=new Date(Date.now()-86400000).toISOString().slice(0,10);
          const to=new Date(Date.now()+86400000).toISOString().slice(0,10);
          const {schedule}=await post('query($from:String!,$to:String!){schedule(fromDay:$from,toDay:$to){id version durationMinutes title}}',{from,to});
          const row=schedule.find(x=>x.title==='Irrigation field inspection');
          return (await post('mutation($i:DispatchMoveInput!){moveScheduleItem(input:$i){version}}',
            {i:{commandId:crypto.randomUUID(),itemId:row.id,expectedVersion:row.version,durationMinutes:row.durationMinutes+1}})).moveScheduleItem.version;
        }""")
        page.evaluate("window.releaseFieldConfirmation()")
        expect(b('Try again')).to_be_visible()
        expect(b('Start timer')).to_have_count(0)
        expect(b('Finish visit')).to_have_count(0)
        expect(page.get_by_label('Visit note')).to_have_count(0)
        b('Try again').click()
        expect(b('Start timer')).to_be_visible()
        assert page.evaluate("window.fieldConfirmation.visits.find(v=>v.title==='Irrigation field inspection').version")==changed
        b('Back to assigned visits').click()
        # A warm cache makes the route readable; both entry points must truthfully
        # report an unconfirmed schedule and keep online writes behind revalidation.
        fault='**/v1/field/snapshot?**'
        page.route(fault,lambda r:r.fulfill(status=503,content_type='application/json',body='{"error":{"code":"503","message":"Schedule refresh interrupted"}}'))
        page.reload()
        expect(b('Sync queue')).to_contain_text('Schedule out of date')
        expect(b('Try again')).to_be_visible()
        b('Open Irrigation field inspection').click()
        expect(b('Finish visit')).to_have_count(0)
        expect(page.get_by_label('Visit note')).to_have_count(0)
        page.unroute(fault)
        b('Try again').click()
        expect(page.get_by_label('Visit note')).to_be_visible()
        b('Job billing').click()
        b('Choose from pricebook').click()
        expect(page.get_by_label('Search name or category')).to_be_visible()
        expect(b('Issue invoice from saved lines')).to_be_visible()
        b('Equipment').click()
        expect(page.get_by_text('Property equipment',exact=True)).to_be_visible()
        b('Memberships').click()
        expect(b('Enroll and bill initial term')).to_be_visible()
        b('Treatments').click()
        expect(page.get_by_label('Treated area and details')).to_be_visible()
        b('Treatments').click()
        b('Finish visit').click()
        expect(page.get_by_text('Payment collection is unavailable on this device or for your role. The office can review billing.',exact=True)
               .or_(page.get_by_text('No payable invoice for this visit. The office can issue an invoice if billing is due.',exact=True))).to_be_visible()
        expect(b('Collect payment')).to_have_count(0)
        b('Back to visit').click(); b('Back to assigned visits').click()
        phone();shot('field-today')
        tab('Clients').click()
        page.get_by_label('Client, job or property').fill('Valve')
        tab('Schedule').click();tab('Clients').click()
        expect(page.get_by_label('Client, job or property')).to_have_value('Valve')
        page.get_by_label('Client, job or property').fill('')
        tab('Timesheet').click();page.reload()
        expect(page.get_by_role('heading',name='Timesheet',exact=True)).to_be_visible()
        tab('Today').click()
        b('Open Irrigation field inspection').click()
        page.get_by_label('Visit note').fill('Unsaved crew handoff')
        b('Back to assigned visits').click();b('Open Irrigation field inspection').click()
        expect(page.get_by_label('Visit note')).to_have_value('Unsaved crew handoff')
        b('Back to assigned visits').click()
        tab('More').click()
        b('My commissions').click()
        expect(page.get_by_text('No commissions yet',exact=True)).to_be_visible()
        b('More').click()
        b('Sign out').click()
        expect(page.get_by_text('Unsynced actions and drafts (1)',exact=True)).to_be_visible()
        b('Keep working').click()
        b('Sign out').click()
        b('Discard work and sign out').click()
        expect(page.get_by_role('heading',name='Sign in',exact=True)).to_be_visible()
        expect(page.get_by_label('Visit note')).to_have_count(0)
        expect(page.get_by_text('Unsaved crew handoff',exact=True)).to_have_count(0)

        page.get_by_label('Email',exact=True).fill(os.environ['FSM_TEST_EMAIL'])
        page.get_by_label('Password',exact=True).fill(os.environ['FSM_TEST_PASSWORD'])
        b('Sign in').click()
        tab('Today').click()
        b('Open Irrigation field inspection').click()
        note = page.get_by_label('Visit note')
        expect(note).to_have_value('')
        note.fill('Handoff from the new session')
        b('Back to assigned visits').click()
        page.wait_for_function("navigator.serviceWorker.controller !== null",timeout=30000)
        ctx.set_offline(True)
        reload_offline(page, network)
        b('Open Irrigation field inspection').click()
        expect(note).to_have_value('Handoff from the new session')
        note.fill('')
        b('Back to assigned visits').click();tab('More').click();b('Quotes').click()
        expect(page.get_by_role('heading',name='Connection required')).to_be_visible()
        expect(b('New quote')).to_have_count(0)
        b('Return to assigned visits').click()
        expect(b('Open Irrigation field inspection')).to_be_visible()
        ctx.set_offline(False);expect(page.get_by_text('Synced',exact=True).first).to_be_visible(timeout=20000)
        for width in (320,360,430):
            page.set_viewport_size({'width':width,'height':844});phone()
            expect(tab('More')).to_be_in_viewport()
        page.set_viewport_size({'width':390,'height':844})
        assert page.evaluate("""Array.from(document.fonts).some(f=>f.family.includes('Barlow-SemiBold')&&f.status==='loaded') && Array.from(document.fonts).some(f=>f.family.includes('Inter-Regular')&&f.status==='loaded')""")
        tab('More').click();phone();shot('field-more');b('Language').click();b('Spanish').click()
        page.reload();expect(page.get_by_role('heading',name='Más',exact=True)).to_be_visible()
        tab('Más').click();b('Actividad').click()
        expect(page.get_by_role('heading',name='Actividad de la cuenta')).to_be_visible()
        b('Field day work').first.click()
        expect(page.get_by_role('heading',name='Historial del registro')).to_be_visible()
        expect(page.get_by_text('Trabajo creado',exact=True).first).to_be_visible()
        b('Volver a la actividad').click();b('Más').click();tab('Hoy').click()
        expect(b('Abrir Irrigation field inspection')).to_be_visible()
        b('Abrir Irrigation field inspection').click()
        expect(page.get_by_role('heading',name='Irrigation field inspection')).to_be_visible()
        expect(page.get_by_label('Nota de visita')).to_be_visible()
        expect(b('Iniciar temporizador')).to_be_visible()
        b('Volver a las visitas asignadas').click()
        tab('Más').click();b('Idioma').click();b('Inglés').click();tab('Today').click()
        open_visit=b('Open Irrigation field inspection')
        try:expect(open_visit).to_be_visible()
        except AssertionError:
            raise RuntimeError('Field snapshot unavailable: '+page.locator('body').inner_text()+' '+str(errors))
        tab('Clients').click()
        phone();shot('field-clients')
        page.get_by_label('Client, job or property').fill('Field day work')
        b('Search workspace').click()
        b('View job Field day work').click()
        expect(page.get_by_text('Check the irrigation valves at the service entrance.',exact=True).first).to_be_visible()
        tab('Schedule').click()
        expect(b('Get directions').first).to_be_visible()
        phone();shot('field-schedule')
        ctx.route('https://www.google.com/maps/**',lambda route: route.fulfill(status=200,body='Map handoff'))
        with page.expect_popup() as handoff:
            b('Get directions').first.click()
        handoff.value.wait_for_load_state('domcontentloaded')
        from urllib.parse import urlparse,parse_qs
        assert parse_qs(urlparse(handoff.value.url).query)['destination']==['44.478,-73.211']
        handoff.value.close()
        expect(page.get_by_text('Tomorrow’s inspection',exact=True)).to_have_count(0)
        tab('More').click()
        b('Enable mention alerts').click();expect(b('Disable mention alerts')).to_be_visible()
        b('Work mentions').click();expect(page.get_by_text('No mentions.',exact=True)).to_be_visible()
        b('Disable mention alerts').click();expect(b('Enable mention alerts')).to_be_visible()
        tab('Timesheet').click();expect(page.get_by_role('heading',name='Time entries')).to_be_visible()
        b('Clock in').click();expect(b('Clock out')).to_be_visible();phone();shot('field-timesheet')
        b('Clock out').click();expect(b('Clock in')).to_be_visible()
        b('Choose work timer').click()
        b('Office').click();expect(b('Clock out')).to_be_visible();b('Clock out').click();expect(b('Clock in')).to_be_visible()
        b('Choose work timer').click()
        b('Start assessment timer · Field survey').click();expect(b('Clock out')).to_be_visible()
        b('Clock out').click();expect(page.get_by_text('Assessment',exact=True).first).to_be_visible()
        page.get_by_label('Break reminder in minutes').fill('5')
        b('Start unpaid break').click();expect(page.get_by_text('On break',exact=True)).to_be_visible()
        b('End break').click();expect(b('Clock in')).to_be_visible()
        tab('Today').click()
        expect(b('Open Tomorrow’s inspection')).to_have_count(0)
        expect(b('Open Other crew inspection')).to_have_count(0)
        page.wait_for_function("navigator.serviceWorker.controller !== null",timeout=30000)
        ctx.set_offline(True)
        reload_offline(page, network)
        expect(page.get_by_role('heading',name='Your day',exact=True)).to_be_visible()
        expect(open_visit).to_be_visible()
        open_visit.click()
        expect(page.get_by_text('Offline',exact=True)).to_be_visible()
        phone();shot('field-on-site')
        expect(b('Collect payment')).to_be_disabled()
        b('Start timer').click();expect(b('Stop timer')).to_be_visible()
        note=page.get_by_label('Visit note',exact=True)
        note.fill('X'*20001)
        expect(b('Save note')).to_be_disabled()
        expect(note).to_have_value('X'*20001)
        expect(page.get_by_text('Shorten the visit note to 20,000 characters or fewer.',exact=True)).to_be_visible()
        note.fill('Checked valve head in the field.')
        expect(b('Save note')).to_be_enabled()
        with page.expect_file_chooser() as chooser:
            b('Add photo').click()
        chooser.value.set_files(photo)
        expect(page.get_by_text('1 photos selected')).to_be_visible()
        page.get_by_label('Caption · '+photo.name,exact=True).fill('Valve before service')
        b('Save note').click()
        page.get_by_label('Valve condition (required)').fill('Clean and pressure tested')
        with page.expect_file_chooser() as chooser:
            b('Add checklist photo').click()
        accepted=set(filter(None,chooser.value.element.get_attribute('accept').split(',')))
        assert accepted=={'image/*'},accepted
        assert chooser.value.is_multiple()
        chooser.value.set_files(photo)
        expect(page.get_by_text('1 photos',exact=True)).to_be_visible()
        b('Save checklist').click()
        b('Finish visit').click();expect(page.get_by_role('heading',name='Wrap up')).to_be_visible();phone();shot('field-wrap');b('Stop timer & complete').click()
        expect(page.get_by_text('Completion saved on this device')).to_be_visible()
        b('Sync queue').click();expect(page.get_by_text('5 pending',exact=False)).to_be_visible();phone();shot('field-queue')
        assert not card_calls
        reload_offline(page, network)
        expect(open_visit).to_be_visible()
        b('Sync queue').click();expect(page.get_by_text('5 pending',exact=False)).to_be_visible();tab('Today').click()
        open_visit.click()
        expect(page.get_by_label('Valve condition (required)')).to_have_value('Clean and pressure tested')
        artifacts=os.environ.get('FSM_BROWSER_ARTIFACTS')
        if artifacts:
            Path(artifacts).mkdir(parents=True,exist_ok=True)
            page.screenshot(path=str(Path(artifacts)/'field-day-offline.png'))
        ctx.set_offline(False)
        try:expect(page.get_by_text('Visit completed',exact=True)).to_be_visible(timeout=60000)
        except AssertionError:
            raise RuntimeError('Replay failed: '+page.locator('body').inner_text()+' '+str(errors))
        b('Sync queue').click();expect(page.get_by_text('0 pending')).to_be_visible();tab('Today').click();open_visit.click()
        expect(b('Collect payment')).to_be_enabled()
        expect(page.get_by_text('Checked valve head in the field.',exact=True)).to_be_visible()
        expect(page.get_by_text('Valve before service',exact=True)).to_be_visible()
        b('Save photo previews').click()
        expect(page.get_by_text('Photo previews on this device · 2 / 2',exact=True)).to_be_visible()
        previews = page.get_by_role('img',name=photo.name,exact=True)
        expect(previews.first).to_be_visible()
        ctx.set_offline(True)
        reload_offline(page, network)
        open_visit.click()
        expect(page.get_by_text('Checked valve head in the field.',exact=True)).to_be_visible()
        expect(previews.first).to_be_visible()
        ctx.set_offline(False)
        expect(b('Collect payment')).to_be_enabled()
        assert not card_calls
        b('Back to assigned visits').click()
        tab('More').click();b('Location settings').click();b('Enable action waypoints').click()
        expect(page.get_by_text('While using the app',exact=False)).to_be_visible()
        tab('Today').click();b('Open Valve follow-up').click()
        b('Start timer').click();expect(b('Stop timer')).to_be_visible()
        expect(page.get_by_text('Synced',exact=True)).to_be_visible()
        b('Stop timer').click();expect(b('Start timer')).to_be_visible()
        expect(page.get_by_text('Synced',exact=True)).to_be_visible()
        page.wait_for_function("""async () => {
          const api='/mobile-api/api/graphql/2026-11-01';
          const json=async(query,variables={})=>(await (await fetch(api,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({query,variables})})).json()).data;
          const who=await json('{viewer{memberId}}');
          const first=new Date(Date.now()-86400000).toISOString().slice(0,10),last=new Date(Date.now()+86400000).toISOString().slice(0,10);
          const out=await json('query($m:ID!,$s:String!,$e:String!){workActionWaypoints(memberId:$m,start:$s,end:$e)}',{m:who.viewer.memberId,s:first,e:last});
          const events=out?.workActionWaypoints?.points??out?.workActionWaypoints??[];
          return Array.isArray(events)&&events.some(v=>v.kind==='clock_in')&&events.some(v=>v.kind==='clock_out')&&!events.some(v=>v.kind==='visit_complete');
        }""",timeout=30000,polling=1200)
        b('Crew clock').click()
        member=page.get_by_role('checkbox',name='Local owner',exact=True)
        member.click();b('Start selected timers').click();expect(page.get_by_text('Clocked in 1 team member',exact=False)).to_be_visible()
        b('Clock out').click();member.click();b('Stop selected timers').click();expect(page.get_by_text('Clocked out 1 team member',exact=False)).to_be_visible()
        # A dispatcher changes the visit while the worker records a note without connectivity.
        # Recover from the rejection through the same controls the crew member uses on the phone.
        dispatcher = browser.new_context(storage_state=ctx.storage_state())
        desk = dispatcher.new_page()
        desk.goto(os.environ['FSM_MOBILE_ORIGIN'])
        page.reload()
        b('Open Valve follow-up').click()
        ctx.set_offline(True)
        expect(page.get_by_text('Offline',exact=True)).to_be_visible()
        page.get_by_label('Visit note').fill('Handoff before dispatch update')
        b('Save note').click()
        expect(page.get_by_text('Saved on this device.',exact=True)).to_be_visible()
        for note in ['Reviewed valve location', 'Reviewed irrigation pressure']:
            expect(page.get_by_label('Visit note')).to_have_value('')
            page.get_by_label('Visit note').fill(note)
            b('Save note').click()
        expect(page.get_by_label('Visit note')).to_have_value('')
        desk.evaluate("""async () => {
          async function call(query,variables) {
            const response=await fetch('/mobile-api/api/graphql/2026-11-01',{method:'POST',
              headers:{'content-type':'application/json'},body:JSON.stringify({query,variables})});
            const data=await response.json();
            if(data.errors)throw Error(data.errors[0].message);
            return data.data;
          }
          const from=new Date(Date.now()-86400000).toISOString().slice(0,10);
          const to=new Date(Date.now()+86400000).toISOString().slice(0,10);
          const {schedule}=await call('query($from:String!,$to:String!){schedule(fromDay:$from,toDay:$to){id version durationMinutes title}}',{from,to});
          const row=schedule.find(s=>s.title==='Valve follow-up');
          if(!row)throw Error('The assigned fixture visit is missing');
          await call('mutation($i:DispatchMoveInput!){moveScheduleItem(input:$i){id version}}',
            {i:{itemId:row.id,expectedVersion:row.version,durationMinutes:row.durationMinutes+1,commandId:crypto.randomUUID()}});
        }""")
        dispatcher.close()
        ctx.set_offline(False)
        b('Sync queue').click()
        expect(b('Discard unsent change')).to_be_visible(timeout=20000)
        b('Discard unsent change').click()
        b('Keep change').click()
        expect(b('Discard unsent change')).to_be_visible()
        b('Discard unsent change').click()
        b('Confirm discard').click()
        expect(page.get_by_text('Discarded',exact=True)).to_be_visible()
        b('Sync now').click()
        expect(b('Apply to updated visit')).to_be_visible()
        b('Apply to updated visit').click()
        expect(b('Send reviewed notes')).to_be_visible()
        expect(page.get_by_text('Reviewed valve location',exact=True)).to_be_visible()
        expect(page.get_by_text('Reviewed irrigation pressure',exact=True)).to_be_visible()
        b('Cancel').click()
        expect(b('Send reviewed notes')).to_have_count(0)
        expect(page.get_by_text('2 pending',exact=False)).to_be_visible()
        b('Apply to updated visit').click()
        b('Send reviewed notes').click()
        expect(page.get_by_text('0 pending',exact=False)).to_be_visible()
        tab('Today').click();b('Open Valve follow-up').click()
        expect(page.get_by_text('Reviewed valve location',exact=True)).to_be_visible()
        expect(page.get_by_text('Reviewed irrigation pressure',exact=True)).to_be_visible()
        expect(page.get_by_text('Handoff before dispatch update',exact=True)).to_have_count(0)
        b('Equipment').click();b('Add equipment').click()
        page.get_by_label('Equipment type',exact=True).fill('Furnace')
        page.get_by_label('Make',exact=True).fill('Field test')
        page.get_by_label('Model',exact=True).fill('F-17')
        page.get_by_label('Serial number',exact=True).fill('123456')
        page.get_by_label('Install year',exact=True).fill('2020')
        page.get_by_label('Warranty end',exact=True).fill('2030-01-15')
        b('Save equipment').click();expect(b('F-17 / 123456')).to_be_visible()
        b('Finish visit').click()
        b('Add line').click()
        page.get_by_label('Description',exact=True).last.fill('Valve repair')
        page.get_by_label('Unit price (USD)',exact=True).last.fill('12.50')
        b('Add line').click();b('Remove line').last.click()
        b('Save job lines').click()
        expect(page.get_by_text('Grand total · $12.50',exact=True)).to_be_visible()
        b('Issue invoice from saved lines').click()
        expect(page.get_by_text('Valve repair',exact=False).last).to_be_visible()
        page.get_by_label('Customer name',exact=True).fill('Field test customer')
        pad=page.get_by_test_id('signature-surface')
        pad.scroll_into_view_if_needed();box=pad.bounding_box()
        page.mouse.move(box['x']+10,box['y']+20);page.mouse.down()
        page.mouse.move(box['x']+80,box['y']+60,steps=8);page.mouse.up()
        page.get_by_label('I consent to signing',exact=True).check()
        b('Save signed invoice').click()
        expect(page.get_by_role('heading',name='Pay',exact=True)).to_be_visible()
        expect(b('Send pay link')).to_be_visible()
        expect(b('Cash')).to_be_enabled()
        b('Check').click()
        expect(page.get_by_label('Check #',exact=True)).to_be_visible()
        expect(page.get_by_label('Amount',exact=True)).to_have_value('12.50')
        assert not errors,errors
        ctx.close()
        spanish=browser.new_context(locale='es-ES')
        landing=spanish.new_page();landing.goto(os.environ['FSM_MOBILE_ORIGIN'])
        expect(landing.get_by_role('heading',name='Iniciar sesión')).to_be_visible()
        expect(landing.get_by_label('Contraseña',exact=True)).to_be_visible()
        browser.close()

if __name__=='__main__':
    main()
