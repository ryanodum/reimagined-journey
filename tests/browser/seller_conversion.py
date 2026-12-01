"""Verify FIN-026 with historical deliveries in the managed disposable database and a signed-in staff browser."""
import os
import subprocess
from urllib.parse import urlparse
from uuid import UUID,uuid4
from playwright.sync_api import sync_playwright,expect

tenant = str(UUID(os.environ['FSM_TEST_TENANT']))
web = os.environ['FSM_WEB_ORIGIN'].rstrip('/')
container = os.environ['FSM_TEST_MAIL_CONTAINER']
marker = uuid4().hex[:7]
sellers = ['Arden ' + marker, 'Blair ' + marker]


def sql(statement, **variables):
    args = ['docker','exec','-i',container,'psql','-X','-q','-v','ON_ERROR_STOP=1','-U','postgres']
    for k,v in {'tenant':tenant,**variables}.items():
        args.extend(['-v',k+'='+v])
    subprocess.run(args, input=statement, text=True, check=True, stdout=subprocess.DEVNULL)


def seed():
    reader_id=str(uuid4())
    sql("""
BEGIN;
INSERT INTO identities(id,email) VALUES(:'a',:'a'||'@example.test');
INSERT INTO identities(id,email,password_hash) SELECT :'b',:'b'||'@example.test',password_hash FROM identities WHERE email=:'owneremail';
INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state)
VALUES(:'tenant',:'a',:'a',:'namea','manager','active'),(:'tenant',:'b',:'b', :'nameb','field_crew','active');
INSERT INTO clients(tenant_id,id,kind,display_name) VALUES(:'tenant',:'client','company','Historic quotes');
INSERT INTO contacts(tenant_id,id,client_id,display_name) VALUES(:'tenant',:'contact',:'client','Customer');
CREATE TEMP TABLE report_sample(id uuid PRIMARY KEY,seller uuid,converted boolean,sent_at timestamptz);
INSERT INTO report_sample VALUES(gen_random_uuid(),:'a',true,'2004-01-22 14:00Z'),(gen_random_uuid(),:'a',false,'2004-01-22 16:00Z'),
  (gen_random_uuid(),:'a',false,'2004-01-22 18:00Z'),(gen_random_uuid(),:'a',false,'2004-01-22 20:00Z'),
  (gen_random_uuid(),:'b',true,'2004-01-22 21:00Z'),(gen_random_uuid(),:'a',true,'2004-01-24 12:00Z');
INSERT INTO quotes(tenant_id,id,client_id,salesperson_id,quote_number,currency,status,issued_at,converted_at)
 SELECT :'tenant',id,:'client',seller,id::text,'USD',CASE WHEN converted THEN 'converted' ELSE 'awaiting_response' END,
 sent_at,CASE WHEN converted THEN sent_at+interval '1 day' END FROM report_sample;
INSERT INTO quote_revisions(tenant_id,quote_id,revision,render_input,grand_total_minor,currency)
 SELECT :'tenant',id,1,'{}',1200,'USD' FROM report_sample;
INSERT INTO quote_deliveries(tenant_id,quote_id,revision,client_id,contact_id,channel,sent_at,delivery_state)
 SELECT :'tenant',id,1,:'client',:'contact','email',sent_at,'sent' FROM report_sample;
INSERT INTO quote_deliveries(tenant_id,quote_id,revision,client_id,contact_id,channel,sent_at,delivery_state)
 SELECT :'tenant',id,1,:'client',:'contact','email',sent_at+interval '10 minutes','sent' FROM report_sample WHERE seller=:'a' LIMIT 1;
COMMIT;
""",a=str(uuid4()),b=reader_id,owneremail=os.environ['FSM_TEST_EMAIL'],client=str(uuid4()),contact=str(uuid4()),namea=sellers[0],nameb=sellers[1])
    return reader_id+'@example.test'


def run():
    assert urlparse(web).hostname in ('localhost','127.0.0.1','::1')
    reader_email=seed()
    with sync_playwright() as runner:
        browser=runner.chromium.launch(executable_path=os.environ.get('FSM_CHROMIUM'))
        page=browser.new_page(viewport={'width':1280,'height':900})
        errors=[]
        page.on('pageerror',lambda error:errors.append(str(error)))
        page.goto(web+'/login')
        page.get_by_label('Workspace ID').fill(tenant)
        page.get_by_label('Email',exact=True).fill(os.environ['FSM_TEST_EMAIL'])
        page.get_by_label('Password').fill(os.environ['FSM_TEST_PASSWORD'])
        page.get_by_role('button',name='Sign in').click()
        page.get_by_role('link',name='Quotes',exact=True).first.click()
        page.get_by_role('link',name='Salesperson report',exact=True).click()
        page.get_by_label('Sent from').fill('2004-01-22')
        page.get_by_label('Sent through').fill('2004-01-22')
        page.get_by_role('button',name='Apply filters').click()
        def counts(sent,converted,rate):
            for label,n in [('Sent quotes',sent),('Converted quotes',converted),('Conversion rate',rate)]:
                cell=page.locator('dl div').filter(has=page.get_by_text(label,exact=True))
                expect(cell.locator('dd')).to_have_text(n)
        counts('5','2','40%')
        rows=page.get_by_role('table').get_by_role('row')
        expect(rows).to_have_count(3)
        expect(rows.nth(1)).to_contain_text('25%')
        page.get_by_label('Sort by').select_option('conversion')
        expect(rows.nth(1)).to_contain_text(sellers[1])
        expect(page.get_by_role('list',name='Conversion rates').get_by_role('listitem')).to_have_count(2)
        page.get_by_role('combobox',name='Salesperson').select_option(label=sellers[0])
        page.get_by_role('button',name='Apply filters').click()
        counts('4','1','25%')
        expect(rows).to_have_count(2)
        page.get_by_label('Sent from').fill('2000-01-01')
        page.get_by_label('Sent through').fill('2000-01-01')
        page.get_by_role('button',name='Apply filters').click()
        counts('0','0','—')
        expect(page.get_by_text('No sent quotes match these filters.')).to_be_visible()
        page.set_viewport_size({'width':390,'height':844})
        page.get_by_role('button',name='Clear filters').click()
        expect(page.get_by_role('heading',name='Quote counts')).to_be_visible()
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
        page.get_by_role('link',name='Back to quotes').click()
        expect(page.get_by_role('heading',name='Quotes',exact=True)).to_be_visible()
        page.locator('[data-office-tools]:visible').click();page.get_by_role('button',name='Sign out').click()
        page.get_by_label('Workspace ID').fill(tenant)
        page.get_by_label('Email',exact=True).fill(reader_email)
        page.get_by_label('Password').fill(os.environ['FSM_TEST_PASSWORD'])
        page.get_by_role('button', name='Sign in').click()
        page.wait_for_url('**/today')
        page.set_viewport_size({'width':1280,'height':900})
        expect(page.locator('.office-profile')).to_contain_text(sellers[1])
        expect(page.get_by_role('navigation',name='Workspace navigation').get_by_role('link',name='Quotes',exact=True)).to_have_count(0)
        page.goto(web+'/quotes')
        expect(page.get_by_role('heading',name='Quotes',exact=True)).to_be_visible()
        expect(page.get_by_role('link',name='Salesperson report',exact=True)).to_have_count(0)
        page.goto(web+'/reports/salesperson')
        expect(page.get_by_text('Your workspace or role does not include this report.')).to_be_visible()
        expect(page.get_by_role('table')).to_have_count(0)
        assert not errors,errors
        browser.close()


if __name__=='__main__':
    run()
