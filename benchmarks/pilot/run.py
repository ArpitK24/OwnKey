"""Run from the OwnKey root. Never install or execute benchmark projects."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time

root = Path.cwd()
tmp = Path(os.environ['RUNNER_TEMP'])
cases = json.loads(Path(__file__).with_name('cases.json').read_text())
mode = sys.argv[1]


def prepare(case, folder):
    def git(*args):
        return subprocess.check_output(['git', *args], cwd=folder, text=True).strip()
    folder.mkdir()
    mirror = 'https://github.com/review-bench/' + case['nwo'].replace('/', '_') + '.git'
    base, head = case['base'], case['head']
    git('init', '-q')
    git('remote', 'add', 'origin', mirror)
    git('fetch', '--quiet', '--no-tags', '--depth=30', 'origin', base, head)
    if git('merge-base', base, head) != base:
        raise ValueError('unexpected base')
    git('checkout', '-q', '-b', 'pilot-head', head)
    git('branch', 'pilot-base', base)
    if len(git('diff', '--name-only', base, head).splitlines()) != case['files_changed']:
        raise ValueError('unexpected diff')


def classify(message):
    return [x for x in ('agentic','user api key','user key','invalid','expired','seat',
        'permission','access denied','not authorized','unauthorized','401','403',
        'subscription','plan','unsupported','api key','api-key','rate_limit',
        'authentication','not authenticated','organization','billing','token','login',
        'network','timeout','forbidden','required') if x in message.lower()]


def review(folder, home, key):
    env = dict(PATH=os.environ['PATH'], HOME=home, CI='true', NO_COLOR='1')
    cli = ['node', root / 'dist/index.js']
    if mode == 'gemini':
        args = ['gemini', '--api-key', key, '--model', model]
        setup = subprocess.run(cli + ['config', '--provider', *args, '--no-database', '--yes'],
            env=env, capture_output=True, timeout=60)
        if setup.returncode:
            return dict(status='config_failed')
        env['NODE_OPTIONS'] = '--require=' + str(root / 'benchmarks/pilot/status.cjs')
        cmd = cli + ['review', '--quick', '--base', 'pilot-base', '--format', 'json']
    else:
        cr = tmp / 'cli/node_modules/.bin/coderabbit'
        login = subprocess.run([cr,'auth','login','--api-key',key], env=env,
                               capture_output=True, text=True, timeout=60)
        if login.returncode:
            return dict(status='login_failed', diagnostics=classify(login.stdout + login.stderr))
        print('CLI login succeeded', flush=True)
        cmd = [cr, 'review', '--agent',
               '--fresh', '--committed', '--base', 'pilot-base']
    start = time.monotonic()
    proc = subprocess.run(cmd, cwd=folder, env=env, capture_output=True, text=True, timeout=960)
    result = dict(status='failed', seconds=round(time.monotonic()-start, 2), exit=proc.returncode)
    output = proc.stdout.replace(key, '[redacted]')
    for line in proc.stderr.splitlines():
        if line.startswith('metrics '):
            result['usage'] = json.loads(line[8:])
    if proc.returncode:
        message = output + proc.stderr
        import re
        result['http'] = re.findall(r'pilot-http=(\d{3})', proc.stderr)

        result['diagnostics'] = classify(message) + [x for x in ('rejected the request (401)', 'rejected the request (403)', '429',
            'ollama api error', 'cannot reach', 'not installed', 'no ai provider',
            'invalid', 'parse', 'incomplete', 'not configured', 'not a git', 'git diff',
            'quota', 'bad request', 'internal server error', 'api key', 'fetch failed',
            'forbidden', 'permission denied', 'no such file', 'model not found', 'payment required','rate_limit','environment_unsupported',
            'unauthorized','forbidden','not found','review_skipped','timeout') if x in message.lower()]
    elif mode == 'gemini':
        data = json.loads(output)
        if isinstance(data.get('findings'), list):
            result.update(status='complete', report=data)
    else:
        events = [json.loads(line) for line in output.splitlines() if line.startswith('{')]
        if any(e.get('type') in ('error','review_skipped') for e in events):
            return result
        if events and events[-1].get('type') == 'complete':
            result.update(status='reused' if events[-1].get('reused') else 'complete',
                          report=[e for e in events if e.get('type') in ('finding','complete','review_context')])
    return result


failed = False
for i, case in enumerate(cases[:1]):
    folder = tmp / f'pilot-{i}'
    if mode == 'prepare':
        prepare(case, folder)
        continue
    name = {'coderabbit':'CODERABBIT_API_KEY','gemini':'GEMINI_API_KEY'}[mode]
    key = os.environ.get(name, '').strip()
    if not key:
        sys.exit('Missing secret ' + name)
    def metadata(url, header):
        r = subprocess.run(['curl','--silent','--fail','--max-time','25','-H',header+': '+key,url],
                           capture_output=True)
        if r.returncode:
            sys.exit('Metadata unavailable')
        return json.loads(r.stdout)
    if mode == 'coderabbit':
        info = metadata('https://api.coderabbit.ai/v1/me','x-coderabbitai-api-key')
        def types(obj):
            if isinstance(obj, dict):
                for k,v in obj.items():
                    if k in ('key_type','keyType','api_key_type','apiKeyType'):
                        yield str(v).lower()
                    yield from types(v)
            elif isinstance(obj, list):
                for v in obj:
                    yield from types(v)
        kinds = set(types(info))
        kind = next(iter(kinds)) if len(kinds) == 1 else 'unknown'
        print('Key type', kind if kind in ('agentic','user') else 'unknown', flush=True)
        if kind == 'user':
            sys.exit('Agentic key required')
    else:
        info = metadata('https://generativelanguage.googleapis.com/v1/models?pageSize=100','x-goog-api-key')
        import re
        models = [m['name'].split('/')[-1] for m in info['models']
                  if 'generateContent' in m.get('supportedGenerationMethods',[])
                  and re.fullmatch(r'models/gemini-[0-9.]+-flash(-lite)?', m['name'])]
        model = next((m for m in sorted(models,reverse=True) if 'lite' in m),max(models,default=None))
        if not model:
            sys.exit('No stable Flash model')
        print('Selected model', model, flush=True)
    with tempfile.TemporaryDirectory() as home:
        try:
            result = review(folder, home, key)
        except Exception as exc:
            result = dict(status='failed', error=type(exc).__name__)
    print(i, {k:v for k,v in result.items() if k != 'report'}, flush=True)
    if isinstance(result.get('report'), list):
        for f in result['report']:
            if f.get('type') == 'finding':
                print('finding', json.dumps([f.get(k) for k in ('fileName','startLine','severity','title','comment')])[:650])
    elif 'report' in result:
        report = result['report']
        print('coverage', report.get('coverage'), 'count', len(report['findings']))
        for f in report['findings']:
            print('finding', json.dumps([f.get(k) for k in ('filePath','line','severity','verification','content')])[:650])
    sys.exit(int(result['status'] != 'complete'))
