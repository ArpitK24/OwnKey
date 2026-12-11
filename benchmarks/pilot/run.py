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
    if mode in ('ownkey','nim'):
        env['OLLAMA_API_KEY'] = key
        args = ['ollama', '--model', 'gpt-oss:120b', '--endpoint', 'https://ollama.com']
        if mode == 'nim':
            del env['OLLAMA_API_KEY']
            env['NODE_OPTIONS'] = '--require=' + str(root / 'benchmarks/pilot/status.cjs')
            args = ['openai', '--api-key', key, '--model', nim_model,
                    '--endpoint', 'https://integrate.api.nvidia.com/v1']
        setup = subprocess.run(cli + ['config', '--provider', *args, '--no-database', '--yes'],
            env=env, capture_output=True, timeout=60)
        if setup.returncode:
            return dict(status='config_failed')
        cmd = cli + ['review', '--base', 'pilot-base', '--format', 'json']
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
    elif mode in ('ownkey','nim'):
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
for i, case in enumerate(cases):
    folder = tmp / f'pilot-{i}'
    if mode == 'prepare':
        prepare(case, folder)
        continue
    name = {'ownkey':'OLLAMA_API_KEY','coderabbit':'CODERABBIT_API_KEY','nim':'NVIDIA_NIM_API_KEY'}[mode]
    key = os.environ.get(name, '').strip()
    if not key:
        sys.exit('Missing secret ' + name)
    if mode == 'nim' and i == 0:
        import urllib.request
        req = urllib.request.Request('https://integrate.api.nvidia.com/v1/models',
                                     headers={'Authorization':'Bearer ' + key})
        with urllib.request.urlopen(req, timeout=30) as response:
            available = {m['id'] for m in json.load(response)['data']}
        candidates = ['qwen/qwen3-coder-480b-a35b-instruct','qwen/qwen3.5-397b-a17b',
            'moonshotai/kimi-k2.5','deepseek-ai/deepseek-v3.2','z-ai/glm5',
            'nvidia/nemotron-3-super-120b-a12b','meta/llama-3.3-70b-instruct']
        nim_model = next((model for model in candidates if model in available), None)
        import re
        choices = sorted(m for m in available if re.fullmatch('[a-zA-Z0-9._/-]{3,100}', m)
            and re.search('coder|instruct|nemotron|deepseek|kimi|glm-|qwen|gpt-oss|minimax', m.lower())
            and not re.search('embed|rerank|guard|reward|vision|safety|audio|gpt-oss-120b|parse|judge|translate|asr|retriev|ocr|scor|vl-',m.lower()))
        print('NIM catalog', len(available), choices[:80])
        if choices:
            nim_model = min(choices, key=lambda m: next((i for i,term in enumerate(
                ['qwen3-coder','qwen3.6','qwen3.5','kimi-k2','glm-5','minimax-m2','deepseek-v3',
                 'nemotron-3-super','nemotron-3-ultra','gpt-oss-20b','70b-instruct','coder','instruct'])
                if term in m.lower()),100))
        print('NIM model', nim_model, flush=True)
        if not nim_model:
            sys.exit('No matching NIM model')
    with tempfile.TemporaryDirectory() as home:
        try:
            result = review(folder, home, key)
        except Exception as exc:
            result = dict(status='failed', error=type(exc).__name__)
    print(i, {k:v for k,v in result.items() if k != 'report'}, flush=True)
    if isinstance(result.get('report'), list):
        for f in result['report']:
            if f.get('type') == 'finding':
                print('finding', json.dumps([f.get(k) for k in ('fileName','startLine','severity','title')])[:400])
    elif 'report' in result:
        report = result['report']
        print('coverage', report.get('coverage'), 'count', len(report['findings']))
        for f in report['findings']:
            print('finding', json.dumps([f.get(k) for k in ('filePath','line','severity','verification','title')])[:400])
    (root/'results').mkdir(exist_ok=True)
    (root/'results'/f'{mode}-{i}.json').write_text(json.dumps(dict(case=case, **result)))
    if result['status'] != 'complete':
        failed = True
        if i == 0 or result.get('diagnostics'):
            break
sys.exit(int(failed))
