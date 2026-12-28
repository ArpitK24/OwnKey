import { rollbackBackup } from '../../src/core/backup/rollback';
import { localStorage } from '../../src/storage/local';
import { dbClient } from '../../src/db/client';
import { expect, it, vi } from 'vitest';
import { mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { BackupManager } from '../../src/core/backup/manager';
import { makeHome, ownkey } from '../helpers/cli';

it('resumes undo after a conflict without replaying completed restores', async () => {
    const home = makeHome();
    const manager = new BackupManager(join(home, '.ownkey', 'backups'));
    const a = join(home, 'a.txt');
    const b = join(home, 'b.txt');
    const apply = async (file: string) => {
        writeFileSync(file, 'before');
        await manager.createBackup([file], 'apply', home, new Map([[file, 'after']]));
        writeFileSync(file, 'after');
    };
    await apply(a);
    // Different timestamps make the ordering deterministic even on fast filesystems.
    await new Promise(resolve => setTimeout(resolve, 20));
    await apply(b);
    writeFileSync(a, 'local edit');
    const undo = () => ownkey(['undo', '--all', '--yes'], { home });
    const conflict = await undo();
    expect(conflict.code).toBe(1);
    expect(conflict.out).toContain('Changed since apply: a.txt');
    expect(readFileSync(b, 'utf8')).toBe('before');
    expect(readFileSync(a, 'utf8')).toBe('local edit');
    writeFileSync(b, 'newer edit');
    writeFileSync(a, 'after');
    expect((await undo()).code).toBe(0);
    expect(readFileSync(b, 'utf8')).toBe('newer edit');
    expect(readFileSync(a, 'utf8')).toBe('before');
    expect(await manager.listBackups(true)).toHaveLength(0);
    expect(await manager.listBackups()).toHaveLength(2);
});

it('finishes an interrupted restore when one path already has original bytes', async () => {
    const home = makeHome();
    const manager = new BackupManager(join(home, 'backups'));
    const paths = ['a', 'b'].map(name => join(home, name));
    for (const path of paths) writeFileSync(path, 'original');
    const id = await manager.createBackup(paths, 'apply', home, new Map(paths.map(path => [path, 'applied'])));
    writeFileSync(paths[1], 'applied');
    await manager.restore(id);
    expect(readFileSync(paths[1], 'utf8')).toBe('original');
    expect(await manager.listBackups(true)).toMatchObject([{ id, cleanupPending: true }]);
});

it('reports failed storage writes and retries cleanup without overwriting later edits', async () => {
    const home = makeHome();
    const manager = new BackupManager(join(home, '.ownkey', 'backups'));
    const file = join(home, 'a.txt');
    writeFileSync(file, 'before');
    const id = await manager.createBackup([file], 'apply', home, new Map([[file, 'after']]));
    writeFileSync(file, 'after');
    const storage = join(home, '.ownkey', 'storage');
    mkdirSync(storage);
    const db = join(storage, 'suggestions.json');
    writeFileSync(db, JSON.stringify([{ id: 'local-1-0', backupId: id, appliedAt: 'today' }]));
    const hook = join(home, 'fail-write.cjs');
    writeFileSync(hook, `
        const fs = require('node:fs/promises');
        const rename = fs.rename;
        fs.rename = async (from, to) => {
            if (to.endsWith('suggestions.json')) throw Error('simulated storage failure');
            return rename(from, to);
        };
        require('node:module').syncBuiltinESMExports();
    `);
    const failed = await ownkey(['undo', '--last', '--yes'], { home, env: { NODE_OPTIONS: `--require="${hook.replace(/\\/g, '/')}"` } });
    expect(failed.code, failed.out).toBe(1);
    expect(failed.out).toContain('cleanup pending');
    expect(readFileSync(file, 'utf8')).toBe('before');
    expect(JSON.parse(readFileSync(db, 'utf8'))[0].backupId).toBe(id);
    expect(await manager.cleanOldBackups(0)).toBe(0);
    expect((await ownkey(['undo', '--list'], { home })).out).toContain('cleanup pending');
    writeFileSync(file, 'later edits');
    const retry = await ownkey(['undo', '--last', '--yes'], { home });
    expect(retry.code, retry.out).toBe(0);
    expect(readFileSync(file, 'utf8')).toBe('later edits');
    expect(JSON.parse(readFileSync(db, 'utf8'))).toEqual([{ id: 'local-1-0' }]);
    expect(await manager.listBackups(true)).toHaveLength(0);
});

it('keeps a database failure pending across disconnected retries', async () => {
    const home = makeHome();
    const manager = new BackupManager(join(home, 'backups'));
    const file = join(home, 'a.txt');
    writeFileSync(file, 'before');
    const id = await manager.createBackup([file], 'apply', home, new Map([[file, 'after']]));
    writeFileSync(file, 'after');
    const sql = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue([]);
    try {
        vi.spyOn(localStorage, 'clearApplied').mockResolvedValue(undefined);
        const connected = vi.spyOn(dbClient, 'isConnected').mockReturnValue(true);
        vi.spyOn(dbClient, 'getClient').mockReturnValue(sql as unknown as ReturnType<typeof dbClient.getClient>);
        await expect(rollbackBackup(id, manager)).rejects.toThrow('offline');
        writeFileSync(file, 'later edit');
        connected.mockReturnValue(false);
        await expect(rollbackBackup(id, manager)).rejects.toThrow('Reconnect');
        expect(await manager.listBackups(true)).toMatchObject([{ id, cleanupPending: true }]);
        connected.mockReturnValue(true);
        await rollbackBackup(id, manager);
        expect(sql).toHaveBeenCalledTimes(2);
        expect(await manager.listBackups(true)).toHaveLength(0);
        expect(readFileSync(file, 'utf8')).toBe('later edit');
    } finally {
        vi.restoreAllMocks();
    }
});
