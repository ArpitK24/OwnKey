import { expect, it } from 'vitest';
import { readFileSync, writeFileSync } from 'fs';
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
    expect(await manager.listBackups(true)).toHaveLength(0);
});
