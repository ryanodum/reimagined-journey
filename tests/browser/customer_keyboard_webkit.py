"""Keyboard-only booking and typed approval using a local WebKitGTK WebDriver and disposable account.

Run 'FSM_WEBKIT_WEBDRIVER_URL=http://127.0.0.1:6799 bash tools/core-database.sh browser-run customer-keyboard'
after building the production apps and starting WebKitWebDriver. The group publishes real Hub emails to
https://127.0.0.1:3218 (override FSM_WEBKIT_PORTAL_TLS_PORT). It generates a one-day local certificate,
or accepts a trusted loopback certificate/key pair via FSM_WEBKIT_CERT_FILE and FSM_WEBKIT_KEY_FILE.
For a prestarted fixture, FSM_PORTAL_ORIGIN and the worker's FSM_HUB_ORIGIN must be its same HTTPS URL.
FSM_WEBKIT_LOCAL_CERT=true accepts that fixture's self-signed certificate in this test session.
FSM_A11Y_PAUSE_SECONDS leaves time for an active screen reader to speak each milestone.
FSM_ORCA_SPEECH_LOG optionally points to that screen reader's running debug log. The test
then waits for fresh speech output for the validation, booking and approval messages.
Set FSM_A11Y_MIN_ZOOM=2 on a local X11 display with libX11 and libXtst to exercise
MiniBrowser's native zoom shortcut and assert the layout at its first scale at or above 200%.
"""
import ctypes
import ctypes.util
from contextlib import nullcontext
import json
import os
import re
import time
from datetime import UTC, datetime
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import Request, urlopen
from uuid import UUID, uuid4

from client_hub import API, PORTAL, TENANT, post
from quote_approval import mailbox_link

TAB,ENTER,SPACE='\ue004','\ue007','\ue00d'
KEY='element-6066-11e4-a52e-4f735466cecf'
ROOT_URL=os.environ['FSM_WEBKIT_WEBDRIVER_URL'].rstrip('/')
SITES=os.environ['FSM_SITES_ORIGIN'].rstrip('/')
PAUSE=float(os.environ.get('FSM_A11Y_PAUSE_SECONDS','0'))
for origin in (API,PORTAL,SITES,ROOT_URL):
    assert urlsplit(origin).hostname in ('localhost','127.0.0.1','::1')


def command(method,path,data=None):
    body=None if data is None else json.dumps(data).encode()
    req=Request(ROOT_URL+path,data=body,method=method,headers={'content-type':'application/json'})
    try:
        with urlopen(req,timeout=65) as resp: result=json.loads(resp.read())
    except HTTPError as e:
        problem=json.loads(e.read()).get('value',{})
        raise RuntimeError(f'WebDriver {method} {path}: {e.code} {problem.get("error")} {problem.get("message","")[:240]}') from e
    return result['value']


def eventually(action,description,timeout=25):
    deadline=time.monotonic()+timeout
    while time.monotonic()<deadline:
        result=action()
        if result:return result
        time.sleep(.08)
    raise AssertionError(description)


def expect_utterance(stream, phrase):
    if stream is None:
        return

    def heard():
        for line in stream:
            _, marker, speech = line.partition('SPEECH OUTPUT: ')
            if marker and phrase.casefold() in speech.casefold():
                return True
        return False

    eventually(heard, 'Screen reader speech: '+phrase, timeout=75)
    print(datetime.now(UTC).isoformat(timespec='seconds'), 'Screen reader:', phrase, flush=True)


class Keyboard:
    def __init__(self):
        capabilities={'browserName':'MiniBrowser','pageLoadStrategy':'normal'}
        if os.environ.get('FSM_WEBKIT_LOCAL_CERT')=='true':capabilities['acceptInsecureCerts']=True
        self.session=command('POST','/session',{'capabilities':{'alwaysMatch':capabilities}})['sessionId']
        self.path='/session/'+self.session
        self.minimum_dpr=None
    def js(self,script,*args):
        return command('POST',self.path+'/execute/sync',{'script':script,'args':list(args)})
    def key(self,key):
        command('POST',self.path+'/actions',{'actions':[{'type':'key','id':'keyboard','actions':[
            {'type':'keyDown','value':key},{'type':'keyUp','value':key}]}]})
    def tab_to(self,selector,contains=''):
        query="""const [sel,text]=arguments;return [...document.querySelectorAll(sel)].find(
            el=>el.getClientRects().length && !el.disabled && (!text || el.innerText.includes(text)))||null"""
        eventually(lambda:self.js(query,selector,contains),'Available control: '+selector+' '+contains)
        seen={}
        for _ in range(100):
            # The browser assigns focus through actual Tab keys; no .focus() calls or element clicks.
            target=self.js(query,selector,contains)
            active=self.js('return document.activeElement')
            if active and target and active[KEY]==target[KEY]:return
            # Native date/time subfields each receive Tab while retaining the same DOM activeElement.
            if active:
                seen[active[KEY]]=seen.get(active[KEY],0)+1
                if seen[active[KEY]]>6:break
            self.key(TAB)
        raise AssertionError('Unreachable by Tab: '+selector+' '+contains+'; last focus: '+self.js('return document.activeElement.outerHTML.slice(0,120)'))
    def press_button(self,name):
        self.tab_to('button',name);self.key(ENTER)
    def type(self,selector,text):
        self.tab_to(selector)
        active=self.js('return document.activeElement')[KEY]
        command('POST',self.path+'/element/'+active+'/value',{'text':text,'value':list(text)})
        if PAUSE and os.environ.get('FSM_ORCA_SPEECH_LOG'):
            time.sleep(PAUSE)  # Let the reader finish character echo before moving focus.
    def zoom_to_minimum(self,minimum):
        # MiniBrowser handles zoom accelerators in the native GTK window. W3C
        # element keys alone target page content, so send real X11 key events.
        x11=ctypes.CDLL(ctypes.util.find_library('X11'))
        xtest=ctypes.CDLL(ctypes.util.find_library('Xtst'))
        x11.XOpenDisplay.argtypes=[ctypes.c_char_p]; x11.XOpenDisplay.restype=ctypes.c_void_p
        x11.XKeysymToKeycode.argtypes=[ctypes.c_void_p,ctypes.c_ulong]; x11.XKeysymToKeycode.restype=ctypes.c_uint
        x11.XSync.argtypes=[ctypes.c_void_p,ctypes.c_int]; x11.XCloseDisplay.argtypes=[ctypes.c_void_p]
        xtest.XTestFakeKeyEvent.argtypes=[ctypes.c_void_p,ctypes.c_uint,ctypes.c_int,ctypes.c_ulong]
        display=x11.XOpenDisplay(None)
        assert display,'A local X11 display is required for native zoom'
        try:
            initial=self.js('return [devicePixelRatio,innerWidth]')
            for _ in range(8):
                before=self.js('return devicePixelRatio')
                if before/initial[0]>=minimum:break
                for symbol,pressed in ((0xffe3,1),(0xffab,1),(0xffab,0),(0xffe3,0)):
                    xtest.XTestFakeKeyEvent(display,x11.XKeysymToKeycode(display,symbol),pressed,0)
                    x11.XSync(display,0)
                eventually(lambda:self.js('return devicePixelRatio')>before,'Native zoom increased',3)
            scale,width=self.js('return [devicePixelRatio,innerWidth]')
            assert scale/initial[0]>=minimum and width<=initial[1]/minimum+1
            self.minimum_dpr=initial[0]*minimum
            print('Native WebKit page zoom: '+str(round(100*scale/initial[0],2))+'%; CSS width: '+str(width),flush=True)
        finally:x11.XCloseDisplay(display)
    def go(self,url):command('POST',self.path+'/url',{'url':url})
    def observe(self,selector,contains,mark):
        try:
            text=eventually(lambda:self.js("""return [...document.querySelectorAll(arguments[0])].filter(el=>el.getClientRects().length)
                .map(el=>el.innerText).find(s=>s.includes(arguments[1]))""",selector,contains),mark)
        except AssertionError as error:
            raise AssertionError(mark+': '+self.js("return document.body.innerText.slice(0,450)")) from error
        overflow=self.js("""return [...document.querySelectorAll('main *')].filter(el=>{
            const rect=el.getBoundingClientRect();return rect.width && rect.right>innerWidth+1;}).slice(0,10)
            .map(el=>[el.tagName,el.className,Math.round(el.getBoundingClientRect().right)])""")
        assert self.js('return document.documentElement.scrollWidth<=innerWidth+1'),(mark,overflow)
        if self.minimum_dpr is not None:
            assert self.js('return devicePixelRatio')>=self.minimum_dpr, mark+' lost the native zoom'
        print(datetime.now(UTC).isoformat(timespec="seconds"),mark,flush=True)
        if PAUSE:time.sleep(PAUSE)
        return text
    def close(self):command('DELETE',self.path)


def prepare():
    login=post('/v1/session/login',{'tenantId':TENANT,'email':os.environ['FSM_TEST_EMAIL'],'password':os.environ['FSM_TEST_PASSWORD']})['accessToken']
    def graph(q,variables=None):
        r=post('/api/graphql/2026-11-01',{'query':q,'variables':variables or {}},login)
        assert not r.get('errors'),r.get('errors')
        return r['data']
    try:
        suffix=uuid4().hex[:10]
        config=graph('{bookableServices{id name} teamMembers(limit:20){id state} clientDirectory(search:"Avery Morgan",limit:5){id displayName}}')
        service=next(s['id'] for s in config['bookableServices'] if s['name']=='Lawn care')
        worker=next(m['id'] for m in config['teamMembers'] if m['state']=='active')
        published=graph('mutation($i:PublishBookingFormInput!){publishBookingForm(input:$i){token}}',{'i':{
            'commandId':str(uuid4()),'slug':'accessible-garden-'+suffix,'name':'Garden visit','timezone':'America/New_York',
            'bookingType':'service','serviceIds':[service],'pages':[{'heading':'Lawn care','questions':[]}],
            'workWindows':[{'memberId':worker,'isoWeekday':i,'localStart':'08:00','localEnd':'18:00'} for i in range(1,8)]}})['publishBookingForm']['token']
        client=next(c['id'] for c in config['clientDirectory'] if c['displayName']=='Avery Morgan')
        recipient=graph('query($id:ID!){clientDetail(clientId:$id){contacts{id methods{value}} properties{id}}}',{'id':client})['clientDetail']
        contact=next(c['id'] for c in recipient['contacts'] if any(m['value']=='avery@example.test' for m in c['methods']))
        quote=graph('mutation($i:CreateQuoteInput!){createQuote(input:$i){id revision number}}',{'i':{
            'requestId':str(uuid4()),'clientId':client,'propertyId':recipient['properties'][0]['id'],'signatureRequired':True,
            'lines':[{'name':'Annual inspection','quantity':'1','unitPriceMinor':'10000'},{'name':'Compost','quantity':'1','unitPriceMinor':'2000','optional':True,'preselected':True}]}})['createQuote']
        sent=graph('mutation($i:SendQuoteInput!){sendQuote(input:$i){id}}',{'i':{'commandId':str(uuid4()),'quoteId':quote['id'],
            'expectedRevision':quote['revision'],'contactId':contact,'channel':'email','includePdf':True,'attachmentIds':[],'reminderDays':[],'internalReminderDays':[]}})['sendQuote']
        return SITES+'/book/'+published,mailbox_link(sent['id']),quote
    finally:post('/v1/session/logout',{},login)


def journey(speech):
    booking,proof,quote=prepare()
    app=Keyboard()
    try:
        app.go(booking)
        app.observe('main h1','Choose your service','Public service selection')
        if os.environ.get('FSM_A11Y_MIN_ZOOM'):
            app.zoom_to_minimum(float(os.environ['FSM_A11Y_MIN_ZOOM']))
        app.press_button('Continue')
        app.observe('main [role="alert"]','Select a service','Missing service alert')
        assert app.js("return document.activeElement.getAttribute('role')==='alert' && document.querySelector('input[type=checkbox]').getAttribute('aria-describedby')===document.activeElement.id")
        expect_utterance(speech,'Select a service to continue')
        app.tab_to('input[type="checkbox"]');app.key(SPACE)
        app.press_button('Continue')
        app.observe('main h1','Your property','Contact and property heading')
        app.type('input[autocomplete="name"]','River Green')
        app.type('input[type="email"]','river-'+uuid4().hex[:10]+'@example.test')
        app.type('input[autocomplete="street-address"]','1 Main')
        app.press_button('1 Main Street')
        app.press_button('Continue')
        app.observe('main h1','Choose an appointment','Available appointments heading')
        eventually(lambda:app.js("return !!document.querySelector('input[type=radio], button.link:not([disabled])')"),'Appointment choices')
        if not app.js("return !!document.querySelector('input[type=radio]')"):app.press_button('Find next available day')
        app.tab_to('input[type=radio]');app.key(SPACE)
        app.press_button('Book appointment')
        app.observe('main h1','Appointment booked','Booking confirmation')
        assert app.js("return document.activeElement.getAttribute('role')==='status' && document.activeElement.textContent.includes('Your appointment has been scheduled')")
        expect_utterance(speech,'Your appointment has been scheduled')
        receipt=app.observe('main dl.review','Request reference','Booking receipt reference and amount')
        assert '$90.00' in receipt and 'Lawn care' in receipt and '1 Main Street' in receipt
        reference=UUID(re.search(r'\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b',receipt).group(0))
        command('POST',app.path+'/refresh',{})
        app.observe('main dl.review',str(reference),'Same receipt after refresh')
        app.go(proof)
        app.observe('article','Annual inspection','Agent-delivered quote')
        app.tab_to('article input[type=checkbox]');app.key(SPACE)
        app.observe('article dl[aria-live]','$100.00','Updated quote total')
        app.press_button('Approve quote')
        app.observe('form h3','Confirm approval','Typed approval heading')
        app.type('.qp-response input[autocomplete="name"]','Avery Morgan')
        assert app.js("return document.querySelector('.qp-response select').value")=='typed'
        app.tab_to('.qp-response input[type=checkbox]');app.key(SPACE)
        app.press_button('Confirm approval')
        app.observe('article [role=status]','Your approval has been sent','Signed quote confirmation')
        eventually(lambda:app.js("return document.activeElement.getAttribute('role')==='status'"),'Approval confirmation receives focus')
        expect_utterance(speech,'Your approval has been sent')
        app.tab_to('article a','Open printable PDF')
        pdf=command('POST',app.path+'/execute/async',{'script':"""const done=arguments[arguments.length-1];
            fetch(document.activeElement.href).then(async r=>done([r.status,r.headers.get('content-type'),String.fromCharCode(...new Uint8Array(await r.arrayBuffer()).slice(0,4))])).catch(()=>done([]));""",'args':[]})
        assert len(pdf)==3 and pdf[0]==200 and pdf[1].startswith('application/pdf') and pdf[2]=='%PDF'
        print('Keyboard reachable signed PDF verified',flush=True)
    finally:app.close()


if __name__=='__main__':
    speech_log=os.environ.get('FSM_ORCA_SPEECH_LOG')
    with (open(speech_log, errors='replace') if speech_log else nullcontext()) as stream:
        if stream is not None:
            stream.seek(0,os.SEEK_END)
        journey(stream)
