"""Recover Spanish field notes and an overnight timer through the production Expo UI."""
from datetime import datetime, time, timedelta, timezone
import os
from uuid import uuid4
from zoneinfo import ZoneInfo

from playwright.sync_api import expect, sync_playwright
from offline_browser import reload_offline


def graph(page, query, **variables):
    return page.evaluate("""async ([query,variables]) => {
      const response = await fetch('/mobile-api/api/graphql/2026-11-01', {
        method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({query,variables})
      });
      const result = await response.json();
      if (!response.ok || result.errors) throw Error(result.errors?.[0]?.message ?? String(response.status));
      return result.data;
    }""", [query, variables])


def overnight_visit():
    # Each office is one calendar day behind its visit. The server can still accept
    # work for its current service date while the phone replays a past local midnight.
    now = datetime.now(timezone.utc)
    for office, site in [('Pacific/Honolulu', 'Pacific/Kiritimati'), ('Pacific/Pago_Pago', 'Pacific/Tongatapu')]:
        zone = ZoneInfo(site)
        midnight = datetime.combine(now.astimezone(zone).date(), time.min, zone)
        elapsed = now - midnight
        if timedelta(minutes=10) < elapsed < timedelta(hours=23, minutes=50):
            return office, site, now.astimezone(ZoneInfo(office)).date(), midnight
    raise AssertionError('Expected a service date clear of midnight during the test.')


def main():
    expect.set_options(timeout=30000)
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=os.environ.get('FSM_CHROMIUM'))
        phone = browser.new_context(locale='es-ES', viewport={'width':390,'height':844}, service_workers='allow')
        page = phone.new_page()
        network = phone.new_cdp_session(page)
        errors = []
        page.on('pageerror', lambda e: errors.append(str(e)))
        button = lambda label: page.get_by_role('button', name=label, exact=True)
        tab = lambda label: page.get_by_role('tab', name=label, exact=True)
        text = lambda label: page.get_by_text(label, exact=True)
        note = page.get_by_label('Nota de visita', exact=True)
        origin = os.environ['FSM_MOBILE_ORIGIN']
        page.goto(origin)
        page.get_by_label('ID del espacio de trabajo').fill(os.environ['FSM_TEST_TENANT'])
        page.get_by_label('Correo electrónico', exact=True).fill(os.environ['FSM_TEST_EMAIL'])
        page.get_by_label('Contraseña', exact=True).fill(os.environ['FSM_TEST_PASSWORD'])
        button('Iniciar sesión').click()
        expect(button('Abrir Valve follow-up')).to_be_visible()
        page.wait_for_function('navigator.serviceWorker.controller !== null')
        desk_context = browser.new_context(storage_state=phone.storage_state())
        desk = desk_context.new_page()
        desk.goto(origin)
        today = datetime.now(timezone.utc).date()
        schedule = graph(desk, 'query($a:String!,$b:String!){schedule(fromDay:$a,toDay:$b){id version durationMinutes title jobId}}',
                         a=str(today-timedelta(days=1)), b=str(today+timedelta(days=1)))['schedule']
        valve = next(row for row in schedule if row['title']=='Valve follow-up')
        button('Abrir Valve follow-up').click()
        expect(note).to_be_visible()
        phone.set_offline(True)
        expect(text('Sin conexión')).to_be_visible()
        discard = 'Nota descartada antes de la revisión · ' + str(uuid4())[:8]
        retain = 'Pieza verificada por el técnico · ' + str(uuid4())[:8]
        for content in [discard, retain]:
            note.fill(content)
            button('Guardar nota').click()
            expect(note).to_have_value('')
        reload_offline(page, network)
        button('Cola de sincronización').click()
        expect(page.get_by_text('2 pendientes', exact=False)).to_be_visible()
        result = graph(desk, 'mutation($i:DispatchMoveInput!){moveScheduleItem(input:$i){version}}',
                       i={'commandId':str(uuid4()),'itemId':valve['id'],'expectedVersion':valve['version'],
                          'durationMinutes':valve['durationMinutes']+1})['moveScheduleItem']
        assert result['version'] > valve['version']
        phone.set_offline(False)
        expect(button('Descartar el cambio sin enviar')).to_be_visible()
        expect(text('La visita cambió desde que se guardó en este dispositivo. Revisa la agenda actual antes de reenviar el cambio.')).to_be_visible()
        button('Descartar el cambio sin enviar').click()
        button('Conservar el cambio').click()
        expect(page.get_by_text('2 pendientes', exact=False)).to_be_visible()
        button('Descartar el cambio sin enviar').click()
        button('Confirmar descarte').click()
        expect(text('Descartado')).to_be_visible()
        button('Sincronizar ahora').click()
        button('Aplicar a la visita actualizada').click()
        expect(page.get_by_text('0 pendientes', exact=False)).to_be_visible()
        tab('Hoy').click()
        button('Abrir Valve follow-up').click()
        expect(text(retain)).to_be_visible()
        expect(text(discard)).to_have_count(0)

        office_zone, zone_name, local_day, midnight = overnight_visit()
        graph(desk, 'mutation($i:RegionalSettingsInput!){updateRegionalSettings(input:$i){timezone}}',
              i={'requestId': str(uuid4()), 'timezone': office_zone})
        jobs = graph(desk, 'query($id:ID!){viewer{memberId} job(id:$id){clientId propertyId}}', id=valve['jobId'])
        title = 'Prueba de guardia ' + str(uuid4())[:8]
        created = graph(desk, 'mutation($i:CreateJobInput!){createJob(input:$i){visits{id day tzid}}}', i={
            'requestId':str(uuid4()),**jobs['job'],'kind':'one_off','title':title,
            'visits':[{'day':str(local_day),'tzid':zone_name,'durationMinutes':30,'memberIds':[jobs['viewer']['memberId']]}],
        })['createJob']['visits'][0]
        assert created['tzid']==zone_name and created['day']==str(local_day)
        phone.clock.set_fixed_time(midnight-timedelta(seconds=30))
        page.reload()
        button('Abrir ' + title).click()
        expect(button('Iniciar temporizador')).to_be_enabled()
        phone.set_offline(True)
        expect(text('Sin conexión')).to_be_visible()
        button('Iniciar temporizador').click()
        expect(button('Detener temporizador')).to_be_visible()
        phone.clock.set_fixed_time(midnight)
        reload_offline(page, network)
        expect(text('Temporizador activo de un día anterior')).to_be_visible()
        expect(button('Abrir '+title)).to_have_count(0)
        expect(note).to_have_count(0)
        tab('Hoja de horas').click()
        expect(button('Detener temporizador')).to_be_enabled()
        button('Detener temporizador').click()
        expect(button('Detener temporizador')).to_have_count(0)
        tab('Hoy').click()
        button('Cola de sincronización').click()
        expect(page.get_by_text('2 pendientes', exact=False)).to_be_visible()
        phone.clock.set_fixed_time(datetime.now(timezone.utc))
        phone.set_offline(False)
        expect(page.get_by_text('0 pendientes', exact=False)).to_be_visible()
        page.reload()
        button('Cola de sincronización').click()
        expect(page.get_by_text('0 pendientes', exact=False)).to_be_visible()
        for _ in range(2):
            result = graph(desk, 'query($m:ID!,$a:String!,$b:String!){workforceTime(memberId:$m,start:$a,end:$b)}',
                           m=jobs['viewer']['memberId'], a=str(local_day-timedelta(days=2)),
                           b=str(local_day+timedelta(days=2)))['workforceTime']
            entries = [row for row in result if row['visitId']==created['id']]
            assert len(entries)==1 and entries[0]['source']=='offline_timer',entries
            assert datetime.fromisoformat(entries[0]['startedAt'])==midnight-timedelta(seconds=30)
            assert datetime.fromisoformat(entries[0]['endedAt'])==midnight
            button('Sincronizar ahora').click()
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
        assert not errors,errors
        browser.close()
    print('Passed Spanish offline reload, explicit note conflict review/discard/retry, and midnight stop-only recovery with idempotent reconnect.')


if __name__=='__main__':
    main()
