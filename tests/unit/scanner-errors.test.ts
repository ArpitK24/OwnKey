import { expect, it, vi } from 'vitest';
import { join } from 'path';
import { writeFileSync } from 'fs';
import { makeHome } from '../helpers/cli';
import { FileScanner } from '../../src/core/scanner';

vi.mock('fs/promises', async importOriginal => {
    const fs = await importOriginal<typeof import('fs/promises')>();
    return {
        ...fs,
        readFile: async (file: string) => {
            if (file.endsWith('blocked.ts')) throw new Error('EACCES');
            return fs.readFile(file);
        },
    };
});

it('distinguishes read errors after stat from actual binary content', async () => {
    const root = makeHome();
    writeFileSync(join(root, 'blocked.ts'), 'text');
    writeFileSync(join(root, 'binary.ts'), 'a\0b');
    const scanner = new FileScanner(root);
    const result = await scanner.scan();
    expect(result.files).toHaveLength(0);
    expect(scanner.exclusion('blocked.ts')).toBe('unreadable');
    expect(scanner.exclusion('binary.ts')).toBe('binary');
});
