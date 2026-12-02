"""Drive a dictated command through the actual Expo web UI, native-module event bridge, review, and live API."""
import os,re
from uuid import uuid4
from playwright.sync_api import sync_playwright,expect
expect.set_options(timeout=30000)
with sync_playwright() as pw:
    browser=pw.chromium.launch(executable_path=os.environ.get('FSM_CHROMIUM'))
    page=browser.new_page(viewport={'width':390,'height':844})
    # Deterministic Web Speech recognition result. The native hooks and application flow remain real.
    name='Dictated customer '+uuid4().hex[:8]
    page.add_init_script("""class LocalSpeech extends EventTarget {
        start(){this.dispatchEvent(new Event('start')); const event=new Event('result');const alt={transcript:%s,confidence:.99};
        const result=[alt];result.isFinal=true;event.results=[result];event.resultIndex=0;
        setTimeout(()=>{this.dispatchEvent(event);this.dispatchEvent(new Event('end'));},100);}
        abort(){this.dispatchEvent(new Event('end'));}stop(){this.abort();}
    } window.SpeechRecognition=LocalSpeech;window.webkitSpeechRecognition=LocalSpeech;""" % repr(name))
    page.goto(os.environ['FSM_MOBILE_ORIGIN']);page.get_by_label('Workspace ID').fill(os.environ['FSM_TEST_TENANT']);page.get_by_label('Email',exact=True).fill(os.environ['FSM_TEST_EMAIL']);page.get_by_label('Password',exact=True).fill(os.environ['FSM_TEST_PASSWORD'])
    page.get_by_role('button',name='Sign in').click();page.get_by_role('tab',name='More',exact=True).click();page.get_by_role('button',name='Assistant',exact=True).click()
    page.get_by_role('button',name='Create client',exact=True).click();page.get_by_role('button',name='Dictate').click()
    expect(page.get_by_label('Customer name')).to_have_value(name)
    page.get_by_role('button',name='Review command').click();expect(page.get_by_role('button',name='Confirm command')).to_be_visible()
    page.get_by_role('button',name='Confirm command').click();expect(page.get_by_text(re.compile('Saved record [0-9a-f-]+'))).to_be_visible()
    page.get_by_role('button',name='Edit client',exact=True).click()
    page.get_by_role('textbox',name='Find customer',exact=True).fill(name)
    page.get_by_role('button',name='Find customer',exact=True).click()
    page.get_by_role('button',name=name,exact=True).click()
    page.get_by_label('Customer name').fill(name+' updated')
    page.get_by_role('button',name='Review command',exact=True).click()
    page.get_by_role('button',name='Confirm command',exact=True).click()
    expect(page.get_by_text(re.compile('Saved record [0-9a-f-]+'))).to_be_visible()
    page.get_by_label('Customer name').fill(name+' updated again')
    page.get_by_role('button',name='Review command',exact=True).click()
    with page.expect_response(lambda r: 'executeMobileVoiceCommand' in (r.request.post_data or '')) as confirmation:
        page.get_by_role('button',name='Confirm command',exact=True).click()
    response=confirmation.value.json()
    assert 'errors' not in response and response['data']['executeMobileVoiceCommand']['id'], response
    expect(page.get_by_text(re.compile('Saved record [0-9a-f-]+'))).to_be_visible()
    page.get_by_role('button',name='Business assistant',exact=True).click()
    page.get_by_role('button',name='employees',exact=True).click()
    expect(page.get_by_role('textbox',name='Filter records')).to_have_value('')
    page.get_by_label('Business question').fill('Who is on the team?')
    page.get_by_role('button',name='Send question',exact=True).click()
    expect(page.get_by_text(re.compile('owner · active'))).to_be_visible()
    page.get_by_role('button',name='Product support').click();page.get_by_label('Support question').fill('How do I use the schedule?');page.get_by_role('button',name='Send question').click()
    expect(page.get_by_text(re.compile('Schedule help'))).to_be_visible()
    page.get_by_role('button',name='More',exact=True).click();page.get_by_role('button',name='Support',exact=True).click()
    page.get_by_role('button',name='Customer records',exact=True).click()
    expect(page.get_by_text('Find and update a customer',exact=True)).to_be_visible()
    page.get_by_role('button',name='Back to support').click()
    title='Mobile support '+uuid4().hex[:6]
    page.get_by_label('Case summary').fill(title);page.get_by_role('button',name='Open support case').click()
    expect(page.get_by_text(title,exact=True)).to_be_visible()
    page.get_by_label('Reply to support').fill('The guide answered my question.');page.get_by_role('button',name='Send reply').click()
    expect(page.get_by_text(re.compile('customer .* The guide answered my question.'))).to_be_visible()
    assert page.evaluate('document.documentElement.scrollWidth <= window.innerWidth')
    browser.close()
print('Simulated speech, enrollment, preview, confirmed client creation and scoped support passed in Expo.')
