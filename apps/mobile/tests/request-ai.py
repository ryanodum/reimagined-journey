"""Exercise the Expo request-to-quote review flow against published API operations."""
import os
from uuid import uuid4
from playwright.sync_api import expect, sync_playwright


def run():
    marker = 'Inspect rotary valve ' + uuid4().hex[:8]
    with sync_playwright() as driver:
        browser = driver.chromium.launch(executable_path=os.environ.get('FSM_CHROMIUM'))
        page = browser.new_page(viewport={'width': 390, 'height': 844})
        page.goto(os.environ['FSM_MOBILE_ORIGIN'])
        page.get_by_label('Workspace ID').fill(os.environ['FSM_TEST_TENANT'])
        page.get_by_label('Email', exact=True).fill(os.environ['FSM_TEST_EMAIL'])
        page.get_by_label('Password', exact=True).fill(os.environ['FSM_TEST_PASSWORD'])
        def button(name):
            return page.get_by_role('button', name=name, exact=True)
        def graph(query, variables):
            result = page.evaluate("""async ([query,variables]) => (await fetch('/mobile-api/api/graphql/2026-11-01',{
                method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({query,variables})
                })).json()""", [query, variables])
            assert not result.get('errors'), result.get('errors')
            return result['data']
        button('Sign in').click()
        page.get_by_role('tab',name='More',exact=True).click();button('Quotes').click()
        expect(page.get_by_role('heading', name='Quotes')).to_be_visible(timeout=30000)
        customer = graph('query{clientDirectory(search:"Avery Morgan",limit:5,archived:false){id}}', {})['clientDirectory'][0]['id']
        property_id = graph('query($id:ID!){clientDetail(clientId:$id){properties{id}}}', {'id': customer})['clientDetail']['properties'][0]['id']
        request_id = graph('mutation($i:RecordInquiryInput!){recordInquiry(input:$i){id}}',
                           {'i': {'commandId':str(uuid4()), 'clientId':customer,'propertyId':property_id,'summary':marker}})['recordInquiry']['id']
        button('Language').click()
        button('Spanish').click()
        button('Crear un borrador de cotización desde una solicitud').click()
        page.get_by_label('Filtrar descripciones de solicitudes').fill(marker)
        expect(page.get_by_text(marker, exact=True)).to_be_visible()
        button('Crear borrador de cotización para revisar').click()
        expect(page.get_by_role('heading', name='Partidas')).to_be_visible(timeout=30000)
        record = graph('query($id:ID!){requestAiDraftStatus(requestId:$id){quoteId status}}', {'id':request_id})['requestAiDraftStatus']
        assert record['quoteId'] and record['status'] == 'draft', record
        browser.close()
    print('Passed Spanish Expo request selection, editable quote creation and persisted source lineage.')


if __name__ == '__main__':
    run()
