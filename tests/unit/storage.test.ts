import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { writeFileSync, mkdirSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';
import { LocalStorage } from '../../src/storage/local.js';

describe('LocalStorage backward compatibility (Windows paths)', () => {
    let storage: LocalStorage;
    let home: string;
    let originalHome: string | undefined;
    let originalUserProfile: string | undefined;

    beforeEach(() => {
        home = join(require('os').tmpdir(), `ownkey-storage-${Date.now()}-${Math.random().toString(36).slice(2)}`);
        mkdirSync(home, { recursive: true });
        originalHome = process.env.HOME;
        originalUserProfile = process.env.USERPROFILE;
        process.env.HOME = home;
        process.env.USERPROFILE = home;
        storage = new LocalStorage();
    });

    afterEach(async () => {
        await storage.clear();
        if (originalHome !== undefined) process.env.HOME = originalHome;
        else delete process.env.HOME;
        if (originalUserProfile !== undefined) process.env.USERPROFILE = originalUserProfile;
        else delete process.env.USERPROFILE;
    });

    it('loads old suggestions saved with Windows backslash paths', async () => {
        const oldPath = `C:\\Users\\Admin\\Projects\\OwnKey`;
        const suggestionsFile = join(homedir(), '.ownkey', 'storage', 'suggestions.json');
        mkdirSync(join(homedir(), '.ownkey', 'storage'), { recursive: true });
        writeFileSync(
            suggestionsFile,
            JSON.stringify([
                {
                    id: 'old-1',
                    filePath: 'src/foo.js',
                    projectPath: oldPath,
                    projectName: 'OwnKey',
                    createdAt: new Date().toISOString(),
                    diff: '--- a/src/foo.js\n+++ b/src/foo.js\n@@ -1 +1 @@\n-foo\n+bar',
                },
            ]),
            'utf-8',
        );

        // Load using a forward-slash path (as gitRoot returns on Windows)
        const loaded = await storage.loadSuggestionsForProject('C:/Users/Admin/Projects/OwnKey');
        expect(loaded).toHaveLength(1);
        expect(loaded[0].id).toBe('old-1');
        expect(loaded[0].projectPath).toBe(oldPath);
    });

    it('still loads suggestions saved with forward-slash paths', async () => {
        const forwardPath = 'C:/Users/Admin/Projects/OwnKey';
        const suggestionsFile = join(homedir(), '.ownkey', 'storage', 'suggestions.json');
        mkdirSync(join(homedir(), '.ownkey', 'storage'), { recursive: true });
        writeFileSync(
            suggestionsFile,
            JSON.stringify([
                {
                    id: 'new-1',
                    filePath: 'src/foo.js',
                    projectPath: forwardPath,
                    projectName: 'OwnKey',
                    createdAt: new Date().toISOString(),
                    diff: '--- a/src/foo.js\n+++ b/src/foo.js\n@@ -1 +1 @@\n-foo\n+bar',
                },
            ]),
            'utf-8',
        );

        const loaded = await storage.loadSuggestionsForProject('C:/Users/Admin/Projects/OwnKey');
        expect(loaded).toHaveLength(1);
        expect(loaded[0].id).toBe('new-1');
    });
});
