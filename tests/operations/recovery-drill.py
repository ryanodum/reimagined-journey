"""Exercise a historical upgrade, PostgreSQL WAL recovery and worker replay on isolated local processes.

Usage: python tests/operations/recovery-drill.py --postgres-container ID --redis-container ID
Both existing containers must carry an fsm.qa or fsm.disposable.mode label. No images are built.
"""
import argparse
import concurrent.futures
import contextlib
import json
import os
from pathlib import Path
import secrets
import signal
import socketserver
import subprocess as sp
import tempfile
import threading
import time
from uuid import uuid4

REPO = Path(__file__).resolve().parents[2]
PRIOR = '2a9f00558110d92f4a05dccddf8238643628b2fa'
PG = '/usr/lib/postgresql/16/bin/'
PERL_RELAY = """
use IO::Socket::INET;
use IO::Select;
my $s = IO::Socket::INET->new(PeerAddr=>'127.0.0.1',PeerPort=>$ARGV[0],Proto=>'tcp') or exit 1;
binmode STDIN; binmode STDOUT; my $read=IO::Select->new(\\*STDIN,$s);
while ($read->count) { for my $fh ($read->can_read) {
 my $n=sysread($fh,my $b,65536); my $input=fileno($fh)==fileno(STDIN);
 if (!$n) { $read->remove($fh); if($input){shutdown($s,1)} else {exit 0} next; }
 my $out=$input?$s:\\*STDOUT;
 while(length($b)){my $written=syswrite($out,$b); exit 1 unless $written; substr($b,0,$written,'');}
}}
"""


def run(args, **kwargs):
    return sp.run(args, check=True, text=True, timeout=180, **kwargs)


def output(args, **kwargs):
    return run(args, stdout=sp.PIPE, **kwargs).stdout.strip()


def verify_container(cid):
    labels = json.loads(output(['docker','inspect','--format','{{json .Config.Labels}}',cid]))
    if not any(labels.get(k) for k in ('fsm.qa','fsm.disposable.mode')):
        raise ValueError('Expected a labelled disposable fixture container')


@contextlib.contextmanager
def tunnel(command):
    class Relay(socketserver.BaseRequestHandler):
        def handle(self):
            sp.run(command,stdin=self.request,stdout=self.request,stderr=sp.DEVNULL,check=False)
    class Server(socketserver.ThreadingTCPServer):
        daemon_threads=True
    with Server(('127.0.0.1',0),Relay) as server:
        thread=threading.Thread(target=server.serve_forever,daemon=True)
        thread.start()
        try:
            yield server.server_address[1]
        finally:
            server.shutdown()
            thread.join()


def prior_checkout(path):
    with sp.Popen(['git','archive',PRIOR],cwd=REPO,stdout=sp.PIPE) as archive:
        run(['tar','-x','-C',str(path)],stdin=archive.stdout)
        if archive.wait(): raise RuntimeError('Could not extract prior revision')
    (path/'node_modules').symlink_to(REPO/'node_modules',target_is_directory=True)
    # Resolve workspace packages to their historical source. External dependencies use the local pnpm store.
    for manifest in list((path/'packages').glob('*/package.json')) + list((path/'services').glob('*/package.json')):
        base=manifest.parent
        modern=REPO/base.relative_to(path)/'node_modules'
        if not modern.exists(): continue
        modules=base/'node_modules'
        modules.mkdir()
        for entry in modern.iterdir():
            if entry.name.startswith('.'): continue
            if entry.name.startswith('@'):
                (modules/entry.name).mkdir()
                for dep in entry.iterdir():
                    target=path/'packages'/dep.name if entry.name=='@fsm' else dep.resolve()
                    if target.exists(): (modules/entry.name/dep.name).symlink_to(target)
            else: (modules/entry.name).symlink_to(entry.resolve())


def run_drill(pg_container, redis_container):
    for cid in (pg_container,redis_container):verify_container(cid)
    stem='fw-drill-'+uuid4().hex
    internal=40000+secrets.randbelow(20000)
    pgcmd=['docker','exec','-i','-u','postgres',pg_container]
    rcmd=['docker','exec','-i',redis_container]
    assert output(pgcmd+['stat','-f','-c','%T','/var/lib/postgresql/data'])=='tmpfs','The drill requires private temporary storage on tmpfs'
    if int(output(pgcmd+['df','-Pk','/var/lib/postgresql/data']).splitlines()[-1].split()[3])<900000:
        raise ValueError('Less than 900 MB is available for the temporary PostgreSQL cluster')
    root='/var/lib/postgresql/data/.'+stem
    rd='/tmp/'+stem
    source=root+'/primary'
    backup=root+'/backup'
    wal=root+'/wal'
    restored=root+'/restored'
    pw=secrets.token_hex(22)
    def pg(args,**kwargs):return output(pgcmd+args,**kwargs)
    def sql(stmt):
        return pg([PG+'psql','-XqAt','-h',root,'-p',str(internal),'-U','postgres','-v','ON_ERROR_STOP=1'],input=stmt)
    def ctl(data,verb,*args):return pg([PG+'pg_ctl','-D',data,'-w',verb,*args])
    def redis_start():
        run(rcmd+['redis-server','--port',str(internal),'--bind','127.0.0.1','--daemonize','yes','--dir',rd,
                  '--pidfile',rd+'/redis.pid','--logfile',rd+'/redis.log','--save','','--appendonly','no'])
    def redis_stop():
        if sp.run(rcmd+['test','-f',rd+'/redis.pid']).returncode==0:
            owner_dir = output(rcmd+['redis-cli','--raw','-p',str(internal),'CONFIG','GET','dir'])
            if owner_dir.splitlines() != ['dir',rd]:
                raise RuntimeError('Private Redis directory did not match; refusing to stop this process')
            run(rcmd+['redis-cli','-p',str(internal),'shutdown','nosave'])
    pg(['mkdir','-m','700',root,wal])
    try:
      run(rcmd+['mkdir','-m','700',rd])
      if output(rcmd+['sh','-c',f'redis-cli -p {internal} ping 2>/dev/null || true']):
        raise RuntimeError('Random private Redis port already in use')
      redis_start()
      pg([PG+'initdb','-D',source,'-U','postgres','--encoding=UTF8','--locale=C','--auth-local=trust',
          '--auth-host=scram-sha-256','--pwfile=/dev/stdin'],input=pw+'\n')
      pg(['tee','-a',source+'/postgresql.conf'],input=f"""
listen_addresses='127.0.0.1'
port={internal}
unix_socket_directories='{root}'
shared_buffers='32MB'
max_connections=64
archive_mode=on
archive_command='test -f {wal}/%f.gz || (gzip -1c %p > {wal}/%f.tmp && mv {wal}/%f.tmp {wal}/%f.gz)'
""")
      ctl(source,'start','-l',root+'/primary.log')
      with tunnel(pgcmd+['perl','-e',PERL_RELAY,str(internal)]) as port, tunnel(
          rcmd+['nc','127.0.0.1',str(internal)]) as redis_port,tempfile.TemporaryDirectory(prefix='fw-operations-') as work:
        temp=Path(work)
        old=temp/'prior'
        old.mkdir()
        prior_checkout(old)
        env={k:v for k,v in os.environ.items() if not k.startswith(('FSM_','PG')) and k!='NODE_ENV'}
        env['NODE_ENV']='test'
        for key,role in [('FSM_TEST_DATABASE_URL','postgres'),('FSM_DATABASE_URL','fsm_core_api'),('FSM_IDENTITY_DATABASE_URL','fsm_core_identity'),('FSM_WORKER_DATABASE_URL','fsm_core_worker')]:
            env[key]=f'postgresql://{role}:{pw}@127.0.0.1:{port}/postgres'
        env.update(FSM_MIGRATION_DATABASE_URL=env['FSM_TEST_DATABASE_URL'],FSM_BOOTSTRAP_DATABASE_URL=env['FSM_TEST_DATABASE_URL'],
                   FSM_DEMO_PASSWORD=secrets.token_hex(18),FSM_MONEY_SIM_SECRET=secrets.token_hex(32),
                   FSM_REDIS_URL=f'redis://127.0.0.1:{redis_port}',FSM_DRILL_STATE=str(temp/'state.json'))
        def node(args,where=REPO):
            return output(['node',*args],env=env,cwd=where)
        print('Installing prior release and creating signed proposals and a settled recurring invoice',flush=True)
        print(node(['tools/migrate.ts'],old),flush=True)
        sql(';'.join(f"CREATE ROLE {name} LOGIN PASSWORD '{pw}' IN ROLE {group}" for name,group in
            [('fsm_core_api','fsm_app_runtime'),('fsm_core_identity','fsm_identity_runtime'),('fsm_core_worker','fsm_worker_runtime')])+';')
        node(['tools/local-owner.ts'],old)
        prior_test=sp.run(
                       ['node','--test','--test-concurrency=1','tests/runtime/e2e-02.test.ts','tests/runtime/e2e-04.test.ts'],
                       env=env,cwd=old,stdout=sp.PIPE,stderr=sp.STDOUT,text=True,timeout=180)
        assert prior_test.returncode==0,prior_test.stdout[-6000:]
        source_id=sql("SELECT id FROM tenants WHERE display_name='Linden Field Services';")
        assert len(source_id)==36
        env['FSM_DRILL_TENANT']=source_id
        # The older schema permits a future, undersized renewal alongside the currently valid term.
        sql(f"""WITH extra AS (INSERT INTO identities(email) SELECT 'drill-'||gen_random_uuid()||'@example.test'
        RETURNING id) INSERT INTO members(tenant_id,identity_id,role_key,state,display_name)
        SELECT '{source_id}',id,'field_crew','active','Original crew' FROM extra;
        BEGIN;
        UPDATE subscriptions SET valid_during=tstzrange(lower(valid_during),now()+interval '30 days','[)') WHERE tenant_id='{source_id}';
        INSERT INTO subscriptions(tenant_id,plan,included_seats,state,commitment,valid_during,regular_monthly_equivalent)
        VALUES('{source_id}','Core',1,'paid','month_to_month',tstzrange(now()+interval '30 days',NULL,'[)'),4900);
        COMMIT;""")
        signature_sql="""SELECT count(*), encode(digest(string_agg(encode(digest(signed_pdf,'sha256'),'hex'),',' ORDER BY tenant_id,quote_id,revision),'sha256'),'hex')
          FROM quote_acceptances;"""
        def durable():
            return [sql(signature_sql),sql('SELECT count(*),sum(debit_minor),sum(credit_minor) FROM journal_lines'),
                    sql('SELECT count(*),sum(principal_minor),sum(tip_minor) FROM payments'),sql('SELECT count(*) FROM members')]
        def history():
            return sql("SELECT count(*),md5(string_agg(position||':'||name||':'||sha256,',' ORDER BY position)) FROM fsm_migrations.history")
        receipts=durable()
        assert int(receipts[0].split('|')[0])>=2 and int(receipts[2].split('|')[0])>0,receipts
        old_history=history()
        wrong=sp.run(['node','tools/migrate.ts'],env=env,cwd=REPO,stdout=sp.PIPE,stderr=sp.STDOUT,text=True)
        assert wrong.returncode and 'occupied seats against capacity' in wrong.stdout,wrong.stdout[-600:]
        assert history()==old_history and receipts==durable()
        assert sql("SELECT to_regclass('public.webhook_subscriptions_enabled_endpoint') IS NULL")=='t'
        assert sql("SELECT count(*) FROM information_schema.columns WHERE table_name='members' AND column_name='management_priority_since'")=='0'
        # Use the actual prior HTTP runtime/identity service after rollback.
        verify_old = """
          import assert from 'node:assert/strict';
          import { Pool } from 'pg';
          import { buildServer } from './services/api/src/server.ts';
          const appPool = new Pool({connectionString: process.env.FSM_DATABASE_URL});
          const identityPool = new Pool({connectionString: process.env.FSM_IDENTITY_DATABASE_URL});
          const api = await buildServer({appPool, identityPool});
          const origin = await api.listen({host:'127.0.0.1', port:0});
          try {
            const r = await fetch(origin + '/v1/session/login', {
              method:'POST', headers:{'content-type':'application/json'},
              body:JSON.stringify({tenantId:process.env.FSM_DRILL_TENANT, email:'owner@fsm.test', password:process.env.FSM_DEMO_PASSWORD})
            });
            assert.equal(r.status, 200);
            const me = await fetch(origin + '/v1/me', {headers:{authorization:'Bearer ' + (await r.json()).accessToken}});
            assert.equal((await me.json()).tenantId, process.env.FSM_DRILL_TENANT);
          } finally {
            await api.close();
            await appPool.end();
            await identityPool.end();
          }"""
        node(['--input-type=module', '-e', verify_old], old)
        correction=sql(f"UPDATE subscriptions SET extra_seats=1 WHERE tenant_id='{source_id}' AND plan='Core' RETURNING included_seats+extra_seats")
        assert correction=='2'
        # Hold the same advisory lock while launching both CLIs. Observe both blocked in PG,
        # so a fast machine cannot accidentally turn this into two serial no-op invocations.
        lock_cmd = pgcmd + [PG+'psql','-XqAt','-h',root,'-p',str(internal),'-U','postgres','-v','ON_ERROR_STOP=1']
        with sp.Popen(lock_cmd, stdin=sp.PIPE, stdout=sp.PIPE, text=True) as gate:
            gate.stdin.write("SELECT pg_advisory_lock(147726,1); SELECT 'locked';\n")
            gate.stdin.flush()
            assert gate.stdout.readline().strip() == '' and gate.stdout.readline().strip() == 'locked'
            with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
                jobs = [pool.submit(node,['tools/migrate.ts']) for _ in range(2)]
                try:
                    deadline = time.monotonic()+20
                    while sql("SELECT count(*) FROM pg_stat_activity WHERE application_name='fsm_migration' AND wait_event='advisory'") != '2':
                        if time.monotonic() > deadline: raise RuntimeError('Both runners did not reach the migration lock')
                        time.sleep(.1)
                finally:
                    gate.stdin.close()  # Disconnecting this private gate releases the lock.
                migrated = [int(job.result().split()[1]) for job in jobs]
        assert min(migrated)==0 and max(migrated)>0 and node(['tools/migrate.ts'])=='Applied 0 migrations.'
        assert receipts==durable(),(receipts,durable())
        assert sql("SELECT to_regclass('public.webhook_subscriptions_enabled_endpoint') IS NOT NULL")=='t'
        result={'historical_commit':PRIOR,'historical_migrations':int(old_history.split('|')[0]),'upgrade_concurrent_applied':sorted(migrated),
                'historical_pdf_count':int(receipts[0].split('|')[0]),'historical_payments':int(receipts[2].split('|')[0]),
                'historical_principal_minor':int(receipts[2].split('|')[1]),'both_runners_observed_waiting':True,'full_migration_history_count':int(history().split('|')[0])}
        print('Rollback, historical HTTP login, capacity correction and concurrent migration retry passed',flush=True)
        pg([PG+'pg_basebackup','-h',root,'-p',str(internal),'-U','postgres','-D',backup,'-X','none','-c','fast'])
        node(['tests/operations/recovery-state.ts','prepare'])
        name='fw_drill_'+uuid4().hex
        before=sql("INSERT INTO tenants(display_name,country,currency) VALUES('Before recovery marker','US','USD') RETURNING id")
        lsn=sql(f"SELECT pg_create_restore_point('{name}')")
        cutoff=float(sql('SELECT extract(epoch from clock_timestamp())'))
        node(['tests/operations/recovery-state.ts','deliver'])
        after=sql("INSERT INTO tenants(display_name,country,currency) VALUES('After recovery marker','US','USD') RETURNING id")
        later=float(sql('SELECT extract(epoch from clock_timestamp())'))
        segment=sql('SELECT pg_walfile_name(pg_current_wal_lsn())')
        sql('SELECT pg_switch_wal()')
        for i in range(200):
            if sp.run(pgcmd+['test','-s',wal+'/'+segment+'.gz']).returncode==0:break
            time.sleep(.1)
        else:raise RuntimeError('WAL archive did not reach most recent committed segment')
        started=time.monotonic()
        ctl(source,'stop','-m','immediate')
        redis_stop();redis_start()
        assert output(rcmd+['redis-cli','-p',str(internal),'DBSIZE'])=='0'
        pg(['mv',backup,restored])
        pg(['tee','-a',restored+'/postgresql.conf'],input=f"""
archive_mode=off
restore_command='gzip -dc {wal}/%f.gz > %p'
recovery_target_name='{name}'
recovery_target_action='promote'
""")
        pg(['touch',restored+'/recovery.signal'])
        ctl(restored,'start','-l',root+'/restored.log')
        for i in range(200):
            if sql('SELECT NOT pg_is_in_recovery()')=='t':break
            time.sleep(.1)
        else:raise RuntimeError('Did not promote restored database')
        assert sql(f"SELECT count(*) FILTER(WHERE id='{before}'),count(*) FILTER(WHERE id='{after}') FROM tenants")=='1|0'
        assert sql(f"SELECT pg_last_wal_replay_lsn()>='{lsn}'::pg_lsn")=='t'
        ready_s=round(time.monotonic()-started,2)
        assert sql(signature_sql)==receipts[0]
        checks=json.loads(node(['tests/operations/recovery-state.ts','verify']).splitlines()[-1])
        result.update(restore_lsn=lsn,known_post_cutoff_commits_excluded=True,observed_after_marker_seconds=round(later-cutoff,2),
                      database_recovery_seconds=ready_s,end_to_end_recovery_seconds=round(time.monotonic()-started,2),**checks)
        print(json.dumps(result,indent=2),flush=True)
    finally:
      for d in (source,restored):
        if sp.run(pgcmd+['test','-s',d+'/postmaster.pid']).returncode==0:
            sp.run(pgcmd+[PG+'pg_ctl','-D',d,'-w','stop','-m','immediate'],stdout=sp.DEVNULL,stderr=sp.DEVNULL)
      try:redis_stop()
      finally:
        run(rcmd+['rm','-rf',rd]);pg(['rm','-rf',root])


if __name__=='__main__':
    if not __debug__:
        raise SystemExit('Run without Python optimization so all fixture assertions are active')
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--postgres-container',required=True)
    parser.add_argument('--redis-container',required=True)
    args=parser.parse_args()
    def stop(_sig, _frame):
        raise SystemExit('Stopping private recovery drill')
    signal.signal(signal.SIGTERM,stop)
    run_drill(args.postgres_container,args.redis_container)
