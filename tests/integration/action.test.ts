import { spawnSync } from 'child_process';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { parse } from 'yaml';
import { expect, it } from 'vitest';

const steps = parse(readFileSync('action.yml', 'utf8')).runs.steps;
const step = (id: string) => steps.find((s: { id: string }) => s.id === id);

// On Windows, PATH may resolve `bash` to WSL bash (C:\Windows\system32\bash.exe) which
// does not honour env vars or variable assignments. Use Git Bash when available.
const BASH = (() => {
    if (process.platform !== 'win32') return 'bash';
    const candidates = [
        'C:\\Program Files\\Git\\bin\\bash.exe',
        'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
    ];
    const { existsSync } = require('fs');
    for (const c of candidates) if (existsSync(c)) return c;
    return 'bash';
})();

/** rmSync with retries for Windows file-locking (EBUSY/EPERM). */
function rmDir(dir: string): void {
    let lastError: Error | undefined;
    for (let i = 0; i < 10; i++) {
        try {
            rmSync(dir, { recursive: true, force: true });
            return;
        } catch (error) {
            lastError = error as Error;
            if ((lastError.code !== 'EBUSY' && lastError.code !== 'EPERM') || i === 9) throw lastError;
            // Windows may hold file handles briefly after a process exits; wait and retry.
            const start = Date.now();
            while (Date.now() - start < 100) { /* spin */ }
        }
    }
    throw lastError;
}

it.each([
    ['true', 'anthropic', '', '', '', 0],
    ['true', 'anthropic', '', '', 'high', 1],
    ['true', 'ollama', 'https://ollama.com', '', '', 0],
    ['true', 'ollama', 'http://localhost:11434', '', '', 42],
    ['true', 'anthropic', '', 'dummy', '', 42],
    ['false', 'anthropic', '', '', '', 42],
])('checks fork=%s provider=%s endpoint=%s key=%s gate=%s', (fork, provider, endpoint, key, gate, expected) => {
    const dir = mkdtempSync(join(tmpdir(), 'ownkey-action-'));
    try {
        // Exit 42 proves that normal configuration was reached without running a real provider.
        // Export vars inside the script so they are visible to bash even when the host
        // shell (e.g. WSL bash on Windows) does not inherit spawnSync env overrides.
        const exported = [
            ['OK_FORK', fork], ['OK_PROVIDER', provider], ['OK_ENDPOINT', endpoint],
            ['OK_KEY', key], ['OK_FAIL_ON', gate], ['GITHUB_OUTPUT', 'outputs'],
            ['GITHUB_STEP_SUMMARY', 'summary'],
        ].map(([k, v]) => `export ${k}=${JSON.stringify(v)}`).join('\n');
        const result = spawnSync(BASH, ['-ec', exported + '\nownkey() { exit 42; }\n' + step('provider').run], {
            cwd: dir, encoding: 'utf8',
            env: process.env,
        });
        expect(result.status, result.stderr).toBe(expected);
        if (expected !== 42) {
            expect(readFileSync(join(dir, 'outputs'), 'utf8')).toContain('skipped=true');
            expect(step('review').if).toContain("steps.provider.outputs.skipped != 'true'");
        }
    } finally {
        rmDir(dir);
    }
});

it('keeps fork PRs eligible for the severity gate in the README workflow', () => {
    const example = readFileSync('README.md', 'utf8').split('# .github/workflows/ownkey.yml')[1].split('```')[0];
    const job = parse(example).jobs.review;
    expect(parse(example).concurrency.queue).toBe("max");
    expect(job.if).toBe("github.event_name != 'issue_comment' || github.event.issue.pull_request");
    const review = job.steps.find((s: { uses: string }) => s.uses.startsWith('ArpitK24/OwnKey@'));
    expect(review.if).toBeUndefined();
    expect(review.with['fail-on']).toBe('${{ vars.OWNKEY_FAIL_ON }}');
});

it('forwards the same review limits to @ownkey review as the initial PR run', () => {
    const reply = steps.find((s: { name: string }) => s.name === 'Answer @ownkey');
    expect(reply.env.OWNKEY_REPLY_MAX_FILES).toBe(step('review').env.OK_MAX_FILES);
    expect(reply.env.OWNKEY_REPLY_MAX_STEPS).toBe(step('review').env.OK_MAX_STEPS);
    expect(reply.env.OWNKEY_REPLY_SEVERITY).toBe(step('review').env.OK_SEVERITY);
});
