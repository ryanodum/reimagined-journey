"""Publish invoice attachments and related work, then follow the recipient's signed-in and signed-out PDF links."""
import base64
import os
import re
import subprocess
from datetime import date
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import uuid4
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import expect, sync_playwright
from client_hub import EMAIL, PORTAL, ROOT, TENANT, post
from staff_transport import staff_graph


def main():
    expect.set_options(timeout=60000)
    web=os.environ['FSM_WEB_ORIGIN']
    document=b'Annual irrigation inspection passed. Warranty period: twelve months.\n'
    with sync_playwright() as pw, TemporaryDirectory() as tmp:
        browser=pw.chromium.launch(executable_path=os.environ.get('FSM_CHROMIUM'))
        staff=browser.new_page()
        staff.set_default_timeout(60000)
        staff.goto(web+'/login')
        staff.get_by_label('Workspace ID',exact=True).fill(TENANT)
        staff.get_by_label('Email',exact=True).fill(os.environ['FSM_TEST_EMAIL'])
        staff.get_by_label('Password',exact=True).fill(os.environ['FSM_TEST_PASSWORD'])
        staff.get_by_role('button',name='Sign in',exact=True).click()
        staff.wait_for_url('**/clients')
        def gql(query,variables=None):
            return staff_graph(staff,query,variables)
        client=gql('{clientDirectory(search:"Avery Morgan",limit:1){id}}')['clientDirectory'][0]['id']
        details=gql('query($c:ID!){clientDetail(clientId:$c){contacts{id} properties{id}}}',{'c':client})['clientDetail']
        prop=details['properties'][0]['id']
        gql('mutation($i:AssignPropertyContactInput!){assignPropertyContact(input:$i)}',{'i':{
            'requestId':str(uuid4()),'clientId':client,'propertyId':prop,
            'contactId':details['contacts'][0]['id'],'billingContact':True}})
        job=gql('mutation($i:CreateJobInput!){createJob(input:$i){id}}',{'i':{
            'requestId':str(uuid4()),'clientId':client,'propertyId':prop,'title':'Irrigation commissioning','kind':'one_off'
        }})['createJob']['id']
        def issue():
            return gql('mutation($i:FinancialIssue!){issueFinancialInvoice(input:$i)}',{'i':{'commandId':str(uuid4()),'clientId':client,
                'propertyId':prop,'jobId':job,'currency':'USD','issuedOn':date.today().isoformat(),
                'lines':[{'description':'Irrigation service','quantity':'1','unitPriceMinor':'8000','taxable':False}]
            }})['issueFinancialInvoice']['id']
        source,target=issue(),issue()
        private_bytes=b'Service inlet is under the mature maple tree.'
        status, staged=staff.evaluate('''async input=>{
            const response=await fetch(input.path,{method:"POST",headers:{
                "content-type":"application/octet-stream","x-command-id":input.key,
                "x-field-filename":"job-inlet.txt","x-field-mime":"text/plain"
            },body:new Uint8Array(input.content)});
            return [response.status,await response.json()];
        }''',{'path':'/api/field-records/job/'+job+'/assets','key':str(uuid4()),'content':list(private_bytes)})
        assert status==201,(status,staged.get('error'))
        gql('mutation($i:WorkNoteInput!){appendFieldNote(input:$i){id}}',{'i':{'commandId':str(uuid4()),'parent':{'kind':'job','id':job},'body':'Service access instructions','assetIds':[staged['id']]}})
        staff.goto(web+'/invoice-content')
        select=staff.get_by_label('Invoice',exact=True)
        select.select_option(source)
        staff.get_by_label('File',exact=True).set_input_files({'name':'warranty.txt','mimeType':'text/plain','buffer':document})
        staff.get_by_label('Customer-facing label').fill('Annual inspection warranty')
        staff.get_by_role('button',name='Publish attachment',exact=True).click()
        expect(staff.get_by_text('Published warranty.txt to the Client Hub.',exact=True)).to_be_visible()
        image=base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAABYAAAAUCAIAAAAGHlpnAAAAHklEQVR4nGMsCNZkoAwwUah/1IhRI0aNGDViyBkBAD/2ARRddyZKAAAAAElFTkSuQmCC')
        staff.get_by_label('File',exact=True).set_input_files({'name':'proof.png','mimeType':'image/png','buffer':image})
        staff.get_by_label('Customer-facing label').fill('Irrigation test photo')
        staff.get_by_role('button',name='Publish attachment',exact=True).click()
        expect(staff.get_by_text('Published proof.png to the Client Hub.',exact=True)).to_be_visible()
        def latest_ticket():
            mail=subprocess.check_output(['bash',str(ROOT/'tools/local-hub-mail.sh'),os.environ['FSM_TEST_MAIL_CONTAINER'],EMAIL],text=True)
            return re.search(r'#verify=([^\s]+)',mail).group(1)
        post('/hub/access/request',{'tenantId':TENANT,'email':EMAIL})
        customer=browser.new_page(viewport={'width':390,'height':844})
        customer.goto(PORTAL+'/?kind=invoice&document='+source+'#verify='+latest_ticket())
        original=customer.get_by_role('link',name='Annual inspection warranty',exact=True)
        expect(original).to_be_visible()
        expect(customer.get_by_role('heading',name='Invoice images',exact=True)).to_be_visible()
        photo=customer.get_by_role('link',name='Irrigation test photo',exact=True)
        expect(photo.locator('img')).to_be_visible()
        with customer.expect_download() as photo_download:
            photo.click()
        assert Path(photo_download.value.path()).read_bytes()==image
        def download(page,link,expected):
            with page.expect_download() as received:
                link.click()
            assert received.value.suggested_filename=='warranty.txt'
            assert Path(received.value.path()).read_bytes()==expected
        download(customer,original,document)
        customer.goto(PORTAL+'/?kind=invoice&document='+target)
        expect(customer.get_by_role('heading',name=re.compile(r'^invoice ',re.I))).to_be_visible()
        expect(customer.get_by_role('heading',name='Invoice attachments',exact=True)).to_have_count(0)
        for view in range(1,5):
            select.select_option(target)
            suggestion=staff.locator('details').filter(has=staff.locator('summary',has_text='Related work'))
            expect(suggestion).to_have_count(1)
            assert suggestion.evaluate('(e)=>e.open') == (view<=3),(view,suggestion.inner_text())
            if view<4:
                select.select_option('')
                expect(suggestion).to_have_count(0)
        staff.get_by_role('button',name='Choose from client library',exact=True).click()
        staff.get_by_label('Find files').fill('inlet')
        staff.get_by_role('button',name='Search files').click()
        regular=staff.get_by_role('button',name='Publish job-inlet.txt',exact=True).filter(visible=True)
        expect(regular).to_have_count(1)
        regular.click()
        expect(staff.get_by_text('Published job-inlet.txt to the Client Hub.',exact=True)).to_be_visible()
        suggestion.locator('summary').click()
        suggestion.get_by_role('button',name='Publish warranty.txt',exact=True).click()
        expect(staff.get_by_text('Published warranty.txt to the Client Hub.',exact=True)).to_be_visible()
        customer.reload()
        copy=customer.get_by_role('link',name='warranty.txt',exact=True)
        expect(copy).to_be_visible()
        download(customer,copy,document)
        with customer.expect_download() as shared_note:
            customer.get_by_role('link',name='job-inlet.txt',exact=True).click()
        assert Path(shared_note.value.path()).read_bytes()==private_bytes
        expect(customer.get_by_role('link',name='Irrigation test photo',exact=True)).to_have_count(0)
        pdf_href=customer.get_by_role('link',name='Open printable PDF').get_attribute('href')
        data=customer.evaluate('''async x=>{const r=await fetch(x);if(!r.ok)throw Error(String(r.status));return Array.from(new Uint8Array(await r.arrayBuffer()));}''',pdf_href)
        pdf=bytes(data)
        content=subprocess.run(['pdftotext','-','-'],input=pdf,capture_output=True,check=True).stdout.decode()
        assert 'Invoice attachments' in content and 'warranty.txt' in content
        file_id=parse_qs(urlsplit(copy.get_attribute('href')).query)['file'][0]
        links=[u.decode() for u in re.findall(rb'/URI\s*\((https?://[^)]+/invoice/[^)]+)\)',pdf)]
        url=next(u for u in links if urlsplit(u).path.endswith('/file/'+file_id))
        assert url.startswith(PORTAL+'/invoice/'+target+'/file/') and 'tenant='+TENANT in url
        customer.goto(url)
        download(customer,customer.get_by_role('link',name='Download warranty.txt'),document)
        visitor_context=browser.new_context(viewport={'width':390,'height':844})
        visitor=visitor_context.new_page()
        visitor.goto(url)
        expect(visitor.get_by_role('link',name='Sign in to the Client Hub')).to_be_visible()
        expect(visitor.get_by_role('link',name='Download warranty.txt')).to_have_count(0)
        visitor.get_by_role('link',name='Sign in to the Client Hub').click()
        visitor.get_by_label('Email address').fill(EMAIL)
        visitor.get_by_role('button',name='Email my sign-in link').click()
        expect(visitor.get_by_text('If your email is on file, your sign-in link is on its way.')).to_be_visible()
        # Verification can open a separate tab in the same browser context.
        verified=visitor_context.new_page()
        verified.goto(PORTAL+'/#verify='+latest_ticket())
        download(verified,verified.get_by_role('link',name='Download warranty.txt'),document)
        browser.close()


if __name__=='__main__':
    main()
