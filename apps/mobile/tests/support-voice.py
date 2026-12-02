"""Recognized speech and synthesized audio use deterministic device callbacks over the real Expo app."""
from uuid import uuid4
import os
import subprocess
from playwright.sync_api import expect,sync_playwright

tenant=os.environ['FSM_TEST_TENANT']
crew,ident=str(uuid4()),str(uuid4())
email=ident+'@example.test'
subprocess.run(['docker','exec','-i',os.environ['FSM_TEST_PG_CONTAINER'],'psql','-Xq','-U','postgres','-v','ON_ERROR_STOP=1',
 '-v','t='+tenant,'-v','owner='+os.environ['FSM_TEST_EMAIL'],'-v','i='+ident,'-v','m='+crew,'-v','mail='+email],
 input="""INSERT INTO identities(id,email,password_hash) SELECT :'i',:'mail',password_hash FROM identities WHERE email=:'owner';
 INSERT INTO members(tenant_id,id,identity_id,display_name,role_key,state) VALUES(:'t',:'m',:'i','Support field worker','field_crew','active');""",check=True,text=True,capture_output=True)
with sync_playwright() as pw:
    browser=pw.chromium.launch(executable_path=os.environ.get('FSM_CHROMIUM'))
    page=browser.new_page(viewport={'width':390,'height':844})
    page.add_init_script("""class LocalSpeech extends EventTarget {
      start(){this.dispatchEvent(new Event('start'));const e=new Event('result');const r=[{transcript:'How do I open my schedule?',confidence:1}];r.isFinal=true;e.results=[r];e.resultIndex=0;
       setTimeout(()=>{this.dispatchEvent(e);this.dispatchEvent(new Event('end'));},50);}
      abort(){}stop(){}} window.SpeechRecognition=LocalSpeech;window.webkitSpeechRecognition=LocalSpeech;
      window.__heard=[];window.speechSynthesis.speak=u=>window.__heard.push(u.text);window.speechSynthesis.cancel=()=>{};""")
    page.goto(os.environ['FSM_MOBILE_ORIGIN'])
    page.get_by_label('Workspace ID').fill(tenant);page.get_by_label('Email',exact=True).fill(email);page.get_by_label('Password',exact=True).fill(os.environ['FSM_TEST_PASSWORD'])
    button=lambda name:page.get_by_role('button',name=name,exact=True)
    button('Sign in').click();page.get_by_role('tab',name='More',exact=True).click();button('Assistant').click()
    expect(button('Business command')).to_have_count(0)
    button('Dictate').click();expect(page.get_by_label('Support question')).to_have_value('How do I open my schedule?')
    with page.expect_response(lambda r:'openSupportVoice' in (r.request.post_data or '')) as answered:
        button('Send question').click()
    data=answered.value.json()
    assert not data.get('errors') and data['data']['openSupportVoice']['text'], data
    expect(button('Stop reading aloud')).to_be_visible(timeout=30000)
    page.wait_for_function('expected=>window.__heard.join("").includes(expected)',arg=data['data']['openSupportVoice']['text'][:75])
    button('Stop reading aloud').click();expect(button('Confirm command')).to_have_count(0)
    browser.close()
print('Passed restricted field-user speech input and spoken product help over the Expo app.')
