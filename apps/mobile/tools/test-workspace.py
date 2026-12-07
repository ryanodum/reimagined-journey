"""Run the checked-in quote smoke on a fresh real PostgreSQL/API/Expo browser stack."""
import os
import re
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from secrets import token_urlsafe
from urllib.request import urlopen

APP = Path(__file__).resolve().parents[1]
ROOT = APP.parents[1]

def port():
    with socket.socket() as listener:
        listener.bind(('127.0.0.1',0))
        return listener.getsockname()[1]

def stop(process):
    if process.poll() is not None:
        return
    os.killpg(process.pid,signal.SIGTERM)
    try:
        process.wait(timeout=25)
    except subprocess.TimeoutExpired:
        os.killpg(process.pid,signal.SIGKILL)
        process.wait()

def run(export, field_recovery=False):
    messages="--messages" in sys.argv
    invoice_sign="--invoice-signature" in sys.argv
    external_payments="--external-payments" in sys.argv
    request_ai="--request-ai" in sys.argv
    support_voice="--support-voice" in sys.argv
    assistant="--assistant" in sys.argv or support_voice
    expenses="--expenses" in sys.argv
    legacy="--legacy-timer" in sys.argv
    field="--field" in sys.argv or legacy
    invitation="--invitation" in sys.argv
    location="--location" in sys.argv
    env=os.environ.copy()
    env.update(CI='1',EXPO_NO_TELEMETRY='1',FSM_SEED_LEGACY_VISIT_TIMER='true' if legacy else 'false',FSM_HUB_MAIL_MODE='simulator',FSM_PROPERTY_MODE='simulator',FSM_SEED_FIELD_DAY='true' if field or expenses else 'false')
    with tempfile.TemporaryDirectory(prefix='fieldwork-expo-smoke-') as dirname:
        work=Path(dirname)
        api_port=port()
        web_port=port()
        while web_port==api_port:
            web_port=port()
        env.update(FSM_PORT=str(api_port),FSM_SEED_WORKSPACE='true',FSM_DEMO_PASSWORD=token_urlsafe(32),
                   FSM_API_ORIGIN=f'http://127.0.0.1:{api_port}',FSM_MOBILE_PORT=str(web_port),
                   FSM_EXPO_DIST=str(export),FSM_MOBILE_ORIGIN=f'http://127.0.0.1:{web_port}')
        staff_port=port()
        while staff_port in (api_port,web_port):
            staff_port=port()
        env.update(FSM_WEB_ORIGIN=f'http://127.0.0.1:{staff_port}',NEXT_TELEMETRY_DISABLED='1')
        # Independent Next compiler output allows the normal development workspace to keep running.
        web_source=work/'apps/web'
        shutil.copytree(ROOT/'apps/web',web_source,ignore=shutil.ignore_patterns('node_modules','.next','*.tsbuildinfo'))
        (work/'packages').symlink_to(ROOT/'packages',target_is_directory=True)
        (work/'node_modules').symlink_to(ROOT/'node_modules',target_is_directory=True)
        (web_source/'node_modules').symlink_to(ROOT/'apps/web/node_modules',target_is_directory=True)
        env.pop('PORT',None)
        if not env.get('FSM_CHROMIUM') and shutil.which('chromium'):
            env['FSM_CHROMIUM']=shutil.which('chromium')
        log=work/'private-startup.log'
        with log.open('w') as output:
            backend=subprocess.Popen((['bash','tools/core-database.sh','serve','money'] if external_payments else ['bash','tools/core-database.sh','serve']),cwd=ROOT,env=env,
                                     stdout=output,stderr=subprocess.STDOUT,start_new_session=True)
            try:
                deadline=time.monotonic()+240
                while True:
                    text=log.read_text()
                    match=re.search(r'^Local tenant ([0-9a-f-]{36})$',text,re.M)
                    if match and 'Field service API listening' in text:
                        break
                    if backend.poll() is not None or time.monotonic()>deadline:
                        safe=re.sub(r'(?im)^.*(?:password|postgresql://|redis://|token=).*$','',text)
                        raise RuntimeError('Disposable API startup failed. '+safe[-1500:])
                    time.sleep(.3)
                if invitation or location or support_voice:
                    # Find only this throwaway database, using its unique seeded tenant UUID.
                    containers=subprocess.check_output(['docker','ps','-q','--filter','label=fsm.disposable.mode=serve'],text=True).split()
                    for container in containers:
                        check=subprocess.run(['docker','exec','-i',container,'psql','-XqtA','-U','postgres','-v','tenant='+match.group(1)],input="SELECT EXISTS(SELECT FROM tenants WHERE id=:'tenant');",text=True,capture_output=True)
                        if check.returncode==0 and check.stdout.strip()=='t':
                            env['FSM_TEST_PG_CONTAINER']=container
                            break
                    if 'FSM_TEST_PG_CONTAINER' not in env:raise RuntimeError('No local mail simulator found for invitation smoke.')
                env.update(FSM_TEST_TENANT=match.group(1),FSM_TEST_EMAIL='owner@fsm.test',FSM_TEST_PASSWORD=env['FSM_DEMO_PASSWORD'])
                frontend=subprocess.Popen(['node','tools/serve-web.ts'],cwd=APP,env=env,stdout=output,stderr=subprocess.STDOUT,start_new_session=True)
                staff=subprocess.Popen(['node','node_modules/next/dist/bin/next','dev','--webpack','--hostname','127.0.0.1','--port',str(staff_port)],cwd=web_source,env=env,stdout=output,stderr=subprocess.STDOUT,start_new_session=True) if not field and not assistant and not request_ai and not messages else None
                try:
                    for _ in range(100):
                        try:
                            with urlopen(env['FSM_MOBILE_ORIGIN'],timeout=1) as response:
                                if response.status==200:break
                        except OSError:
                            pass
                        if frontend.poll() is not None:
                            raise RuntimeError('Mobile web server exited early.')
                        time.sleep(.1)
                    if field and not field_recovery:
                        subprocess.run([sys.executable,ROOT/'tests/browser/app_icons.py',env['FSM_MOBILE_ORIGIN']],check=True)
                    deadline=time.monotonic()+120
                    while staff is not None:
                        try:
                            with urlopen(env['FSM_WEB_ORIGIN']+'/login',timeout=8) as response:
                                if response.status==200:break
                        except OSError:
                            pass
                        if staff.poll() is not None or time.monotonic()>deadline:
                            raise RuntimeError('Staff Next workspace failed to start.')
                        time.sleep(.3)
                    # Login credentials stay in the disposable process environment.
                    if field_recovery:
                        subprocess.run([sys.executable, 'tests/field_recovery.py'], cwd=APP, env=env, check=True)
                        return
                    result=subprocess.run([sys.executable,'tests/messages.py' if messages else 'tests/invoice-signature.py' if invoice_sign else 'tests/recorded-payments.py' if external_payments else 'tests/support-voice.py' if support_voice else 'tests/request-ai.py' if request_ai else 'tests/location-switch.py' if location else 'tests/assistant.py' if assistant else 'tests/expenses.py' if expenses else 'tests/staff-invite.py' if invitation else 'tests/field-day.py' if field else 'tests/quote-mobile.py'],cwd=APP,env=env,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,text=True)
                    if result.returncode:
                        raise RuntimeError(result.stdout.replace(env['FSM_TEST_PASSWORD'],'[redacted]'))
                    print(result.stdout.strip() if messages or legacy or assistant or location or request_ai or external_payments or invoice_sign else 'Passed expense receipt OCR, field posting and staff journal correction.' if expenses else 'Passed Spanish invitation, first-login membership switch and mobile language override.' if invitation else 'Passed offline SQLite field day, file replay and reconnect.' if field else 'Passed Expo and staff web editing of the same quote, real images, revision conflict, renewed consent and job conversion.')
                finally:
                    if staff:stop(staff)
                    stop(frontend)
            finally:
                stop(backend)

if __name__=='__main__':
    with tempfile.TemporaryDirectory(prefix='fieldwork-expo-export-') as dirname:
        export = Path(dirname) / 'dist'
        subprocess.run([str(APP/'node_modules/.bin/expo'), 'export', '--platform', 'web', '--max-workers', '2',
                        '--output-dir', str(export)], cwd=APP, env=dict(os.environ, CI='1', EXPO_NO_TELEMETRY='1'), check=True)
        run(export)
        if '--field' in sys.argv and '--legacy-timer' not in sys.argv:
            # The overnight shift needs a worker with no overlapping time entries.
            run(export, field_recovery=True)
