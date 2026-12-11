import { Encryption } from '../../src/utils/encryption';
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import { readFileSync, readdirSync, existsSync, mkdirSync, unlinkSync, writeFileSync } from 'fs';
import { join } from 'path';
import { makeHome, ownkey } from '../helpers/cli';
import { startMockOllama } from '../helpers/mock-ollama';

function fixture(endpoint = 'http://127.0.0.1:1') {
    const home = makeHome();
    const cwd = join(home, 'repo');
    mkdirSync(cwd);
    const git = (...args: string[]) => execFileSync('git', args, { cwd });
    const write = (file: string, value: string) => writeFileSync(join(cwd, file), value);
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Test');
    write('old.ts', 'old');
    git('add', '.');
    git('commit', '-qm', 'initial');
    mkdirSync(join(home, '.ownkey'));
    const config = join(home, '.ownkey', 'config.json');
    writeFileSync(config, JSON.stringify({
        activeProvider: 'ollama', providers: { ollama: { model: 'mock-coder', endpoint } },
        databaseUrl: 'postgres://invalid:secret@localhost:1/no',
    }));
    const run = (...args: string[]) => ownkey(['doctor', '--format', 'json', ...args], { home, cwd });
    return { git, write, run, config, cwd, home };
}

describe('ownkey doctor', () => {
    it('keeps verbose diagnostics on stderr without writing to an existing logs folder', async () => {
        const { cwd, home } = fixture();
        const logs = join(home, '.ownkey', 'logs');
        mkdirSync(logs);
        const result = await ownkey(['--verbose', 'doctor', '--offline', '--format', 'json'], { cwd, home });
        expect(JSON.parse(result.stdout).ok).toBe(true);
        expect(result.stderr).toContain('Loaded configuration');
        expect(readdirSync(logs)).toEqual([]);
    });

    it('matches staged review selection and explains every skipped file without generating a review', async () => {
        const mock = await startMockOllama();
        try {
            const { git, write, run, home, cwd } = fixture(mock.url);
            write('.ownkeyignore', 'ignored.ts\n');
            write('.ownkey.yml', 'reviews:\n  max_files: 1\n  path_filters: ["!filtered.ts"]\n');
            for (const file of ['a.ts', 'b.ts', 'ignored.ts', 'filtered.ts']) write(file, 'private code');
            write('binary.ts', 'a\0b');
            write('large.ts', 'a'.repeat(512001));
            git('add', '*.ts');
            git('rm', 'old.ts');
            unlinkSync(join(cwd, 'a.ts'));
            const result = await run();
            expect(result.code, result.out).toBe(0);
            const { checks, coverage } = JSON.parse(result.stdout);
            expect(checks.provider.status).toBe('pass');
            expect(checks.coverage.message).toContain('--max-files 3');
            expect(coverage.scope).toBe('staged changes');
            expect(coverage.selected).toEqual(['a.ts']);
            expect(coverage.counts).toEqual({ changed: 7, selected: 1, excluded: 4, overLimit: 2 });
            expect(Object.fromEntries(coverage.skipped.map((s: any) => [s.file, s.reason]))).toEqual({
                'b.ts': 'max-files', 'old.ts': 'max-files', 'ignored.ts': 'ignored',
                'filtered.ts': 'path filter', 'binary.ts': 'binary', 'large.ts': 'too large',
            });
            expect(result.out).not.toMatch(/private code|secret/);
            expect(existsSync(join(home, '.ownkey', 'storage', 'suggestions.json'))).toBe(false);
            expect(mock.state.requests).toHaveLength(0);
            const more = await run('--offline', '--staged', '--max-files', '3');
            expect(JSON.parse(more.stdout).coverage.selected).toEqual(['a.ts', 'b.ts', 'old.ts']);
        } finally {
            await mock.close();
        }
    });

    it('checks branch and working changes offline even if the service is down', async () => {
        const { write, run, cwd, home } = fixture();
        write('old.ts', 'a\0b');
        const offline = await run('--offline', '--base', 'main');
        expect(offline.code).toBe(0);
        expect(JSON.parse(offline.stdout).checks.provider.status).toBe('skipped');
        expect(JSON.parse(offline.stdout).coverage.skipped).toEqual([{ file: 'old.ts', reason: 'binary' }]);
        const online = await ownkey(['doctor'], { cwd, home });
        expect(online.code).toBe(1);
        expect(online.stdout).toContain('old.ts (binary)');
        expect(online.stdout).toContain('[fail] provider');
        expect(online.out).not.toContain('postgres');
    });

    it('reports provider and YAML failures together without printing values', async () => {
        const { write, run, config } = fixture();
        unlinkSync(config);
        write('.ownkey.yml', 'reviews: [secret');
        const bad = await run('--offline');
        expect(bad.code).toBe(1);
        expect(bad.out).not.toContain('secret');
        expect(JSON.parse(bad.stdout).checks).toMatchObject({ config: { status: 'fail' }, provider: { status: 'fail' } });
        write('.ownkey.yml', 'reviews: {max_files: -1, severity: typo, path_filters: false}');
        const invalid = JSON.parse((await run('--offline')).stdout);
        expect(invalid.checks.config.message).toContain('max_files');
        expect(invalid.checks.config.message).toContain('severity');
        expect(invalid.checks.config.message).toContain('path_filters');
        write('.ownkey.yaml', 'reviews: {}');
        write('.ownkey.yml', 'reviews: {autoReview: {drafts: 1}, secret_typo: true}');
        const nested = await run('--offline');
        expect(nested.out).not.toContain('secret_typo');
        expect(nested.out).toContain('auto_review.drafts');
        expect(nested.out).toContain('unknown setting');
    });

    it('distinguishes empty diffs from bad refs, invalid limits and non-repositories', async () => {
        const { run, home } = fixture();
        const clean = await run('--offline');
        expect(clean.code).toBe(0);
        expect(JSON.parse(clean.stdout).checks.coverage.status).toBe('warn');
        for (const args of [['--base', 'missing'], ['--max-files', '0'], ['--base', 'main', '--staged'], [home]]) {
            const result = await run('--offline', ...args);
            expect(result.code).toBe(1);
            expect(JSON.parse(result.stdout).coverage).toBeNull();
        }
    });
});

it('flags an authenticated HTTP endpoint even offline and never prints the token', async () => {
    const { home, cwd } = fixture();
    const result = await ownkey(['doctor', '--offline'], { home, cwd, env: { OLLAMA_API_KEY: 'private-test-key' } });
    expect(result.code).toBe(1);
    expect(result.out).toContain('HTTPS');
    expect(result.out).not.toContain('private-test-key');
});

it('never migrates legacy keys during either online or offline diagnostics', async () => {
    const { home, config, run } = fixture();
    const dir = join(home, '.ownkey');
    // A closed local endpoint ensures that no credential can leave the test machine.
    writeFileSync(config, JSON.stringify({ activeProvider: 'openai', providers: { openai: { endpoint: 'https://127.0.0.1:1' } } }));
    const data = await Encryption.encrypt(JSON.stringify({ openai: 'test-secret' }), 'ownkey-local-encryption-key');
    writeFileSync(join(dir, 'keys.enc'), data);
    for (const args of [['--offline'], []]) {
        const result = await run(...args);
        expect(JSON.parse(result.stdout).checks.provider.status).toBe(args.length ? 'skipped' : 'fail');
        expect(result.out).not.toContain('test-secret');
        expect(readFileSync(join(dir, 'keys.enc'), 'utf8')).toBe(data);
        expect(readdirSync(dir).sort()).toEqual(['config.json', 'keys.enc']);
    }
});
