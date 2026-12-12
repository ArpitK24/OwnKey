import { expect, it } from 'vitest';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { makeHome, ownkey } from '../helpers/cli';
import { startMockOllama } from '../helpers/mock-ollama';

it('reports a locked reset as unsuccessful and keeps the existing config and keys', async () => {
    const home = makeHome();
    const dir = join(home, '.ownkey');
    const configured = await ownkey(['config', '--provider', 'gemini', '--api-key', 'test-key'], { home });
    expect(configured.code, configured.out).toBe(0);
    const config = readFileSync(join(dir, 'config.json'));
    const encrypted = readFileSync(join(dir, 'keys.enc'));
    mkdirSync(join(dir, 'keys.enc.lock'));

    const reset = await ownkey(['config', '--reset', '--yes'], { home });
    expect(reset.code, reset.out).toBe(1);
    expect(reset.out).toContain('Credential store busy');
    expect(reset.out).not.toContain('stored API keys reset');
    expect(readFileSync(join(dir, 'config.json'))).toEqual(config);
    expect(readFileSync(join(dir, 'keys.enc'))).toEqual(encrypted);
});

it('explicitly resets an unreadable store and allows provider setup to work again', async () => {
    const home = makeHome();
    const dir = join(home, '.ownkey');
    mkdirSync(dir);
    writeFileSync(join(dir, 'keys.enc'), 'unreadable ciphertext');
    writeFileSync(join(dir, 'keys.json'), JSON.stringify({ gemini: 'old-fallback' }));

    const reset = await ownkey(['config', '--reset', '--yes'], { home });
    expect(reset.code, reset.out).toBe(0);
    expect(reset.out).toContain('OS keychain unchecked');
    expect(existsSync(join(dir, 'keys.enc'))).toBe(false);
    expect(existsSync(join(dir, 'keys.json'))).toBe(false);
    const configured = await ownkey(['config', '--provider', 'gemini', '--api-key', 'test-key'], { home });
    expect(configured.code, configured.out).toBe(0);
});

it('runs keyless Ollama even with unreadable cloud credentials', async () => {
    const home = makeHome();
    const cwd = join(home, 'project');
    mkdirSync(cwd);
    writeFileSync(join(cwd, 'example.js'), 'export const answer = 42;');
    const mock = await startMockOllama();
    try {
        const setup = await ownkey(['config', '--provider', 'ollama', '--endpoint', mock.url, '--model', 'mock-coder'], { home });
        expect(setup.code, setup.out).toBe(0);
        const store = join(home, '.ownkey', 'keys.enc');
        writeFileSync(store, 'unreadable ciphertext');

        const result = await ownkey(['suggest'], { home, cwd });
        expect(result.code, result.out).toBe(0);
        expect(mock.state.requests.length).toBeGreaterThan(0);
        expect(readFileSync(store, 'utf8')).toBe('unreadable ciphertext');
    } finally {
        await mock.close();
    }
});

it('recovers a lock left by a terminated writer', async () => {
    const { spawn } = await import('child_process');
    const { once } = await import('events');
    const home = makeHome();
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
        import { keychainManager } from './src/config/keychain.ts';
        await keychainManager.withStoreLock(async () => {
            process.send('locked');
            await new Promise(resolve => setTimeout(resolve, 30000));
        });
    `], {
        cwd: join(__dirname, '..', '..'),
        env: { ...process.env, HOME: home, USERPROFILE: home, OWNKEY_NO_KEYCHAIN: '1' },
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    const exited = once(child, 'exit');
    try {
        expect(await Promise.race([once(child, 'message'), exited])).toContain('locked');
    } finally {
        child.kill('SIGKILL');
        await exited;
    }
    const reset = await ownkey(['config', '--reset', '--yes'], { home });
    expect(reset.code, reset.out).toBe(0);
    expect(existsSync(join(home, '.ownkey', 'keys.enc.lock'))).toBe(false);
});

it('resumes a partial cleanup and rejects the same retry after setup changes', async () => {
    const { rmdirSync } = await import('fs');
    const home = makeHome();
    const dir = join(home, '.ownkey');
    const blocked = join(dir, 'keys.enc');
    mkdirSync(blocked, { recursive: true });
    const failed = await ownkey(['config', '--reset', '--yes'], { home });
    expect(failed.code).toBe(1);
    expect(failed.out).toContain('--resume-reset');
    rmdirSync(blocked);
    const resume = () => ownkey(['config', '--resume-reset'], { home });
    const resumed = await resume();
    expect(resumed.code, resumed.out).toBe(0);
    expect((await ownkey(['config', '--provider', 'gemini', '--api-key', 'fake-key'], { home })).code).toBe(0);
    const settings = readFileSync(join(dir, 'config.json'));
    const keys = readFileSync(blocked);
    const stale = await resume();
    expect(stale.code).toBe(1);
    expect(stale.out).toContain('No pending reset');
    expect(readFileSync(join(dir, 'config.json'))).toEqual(settings);
    expect(readFileSync(blocked)).toEqual(keys);
});

it('only a fresh reset can recover malformed settings', async () => {
    const home = makeHome();
    const dir = join(home, '.ownkey');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'config.json');
    writeFileSync(file, '{broken');
    writeFileSync(join(dir, 'keys.enc'), 'old');
    const resume = await ownkey(['config', '--resume-reset'], { home });
    expect(resume.code).toBe(1);
    expect(readFileSync(file, 'utf8')).toBe('{broken');
    expect(existsSync(join(dir, 'keys.enc'))).toBe(true);
    const reset = await ownkey(['config', '--reset', '--yes'], { home });
    expect(reset.code, reset.out).toBe(0);
    expect(JSON.parse(readFileSync(file, 'utf8')).ignoreLegacyKeys).toBe(true);
    expect(existsSync(join(dir, 'keys.enc'))).toBe(false);
});
