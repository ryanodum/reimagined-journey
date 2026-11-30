"""Draw and consent on the Expo invoice, then read its immutable note PDF through staff APIs."""
from datetime import date
import os
import re
import subprocess
from uuid import uuid4

from playwright.sync_api import expect, sync_playwright
from expenses import login


def main():
    origin = os.environ['FSM_WEB_ORIGIN']
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=os.environ.get('FSM_CHROMIUM'))
        staff = browser.new_page()
        login(staff, origin + '/login', False)
        staff.wait_for_url(re.compile('/clients'))
        def graph(query, variables=None):
            response=staff.request.post(origin+'/api/staff/graphql',headers={'origin':origin},
                                        data={'query':query,'variables':variables or {}})
            body=response.json()
            assert response.ok and not body.get('errors'),body.get('errors')
            return body['data']
        customer=graph('{clientDirectory(search:"Avery Morgan",limit:1){id}}')['clientDirectory'][0]['id']
        invoice=graph('mutation($i:FinancialIssue!){issueFinancialInvoice(input:$i)}',{'i':{
            'commandId':str(uuid4()),'clientId':customer,'issuedOn':date.today().isoformat(),'currency':'USD',
            'lines':[{'description':'Pump inspection','quantity':'1','unitPriceMinor':'9750','taxable':False}]
        }})['issueFinancialInvoice']
        page=browser.new_page(viewport={'width':390,'height':844})
        login(page,os.environ['FSM_MOBILE_ORIGIN'],True)
        button=lambda name:page.get_by_role('button',name=name,exact=True)
        button('Invoices').click()
        button(invoice['number']).click()
        page.get_by_label('Customer name',exact=True).fill('Avery Morgan')
        pad=page.get_by_test_id('signature-surface')
        pad.scroll_into_view_if_needed()
        bounds=pad.bounding_box()
        start_x,start_y=bounds['x']+16,bounds['y']+16
        page.mouse.move(start_x+12,start_y+66)
        page.mouse.down()
        for x,y in [(30,15),(42,70),(58,38),(77,55),(100,20),(121,63),(146,49)]:
            page.mouse.move(start_x+x,start_y+y,steps=4)
        page.mouse.up()
        expect(pad.locator('polyline')).to_have_count(1)
        expect(button('Save signed invoice')).to_be_disabled()
        page.get_by_label('I consent to signing',exact=True).check()
        button('Save signed invoice').click()
        expect(page.get_by_text('Signed PDF saved to the invoice notes.',exact=True)).to_be_visible()
        parent={'kind':'invoice','id':invoice['id']}
        notes=graph('query($p:WorkParent!){fieldNotes(parent:$p){body assets{id name}}}',{'p':parent})['fieldNotes']
        note=next(n for n in notes if 'signed by Avery Morgan' in n['body'])
        assert len(note['assets'])==1 and note['assets'][0]['name']=='Signed invoice '+invoice['number']+'.pdf'
        asset=note['assets'][0]['id']
        data=staff.evaluate('''async path=>{const r=await fetch(path); if(!r.ok)throw Error(String(r.status));return Array.from(new Uint8Array(await r.arrayBuffer()));}''','/api/field-records/invoice/'+invoice['id']+'/assets/'+asset)
        pdf=bytes(data)
        assert pdf.startswith(b'%PDF-')
        content=subprocess.run(['pdftotext','-','-'],input=pdf,capture_output=True,check=True).stdout.decode()
        for actual in ['Avery Morgan',invoice['number'],'Customer signature','electronically','97.50']:
            assert actual in content,actual
        browser.close()
    print('Passed drawn on-site Expo invoice signature, explicit consent and retrieval of the signed PDF from the invoice note.')


if __name__=='__main__':
    main()
