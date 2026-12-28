import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { writeFileSync, mkdirSync, existsSync, symlinkSync, realpathSync, rmSync, mkdtempSync } from 'fs';
import { join } from 'path';
import { homedir, tmpdir } from 'os';
import { LocalStorage } from '../../src/storage/local.js';

describe('LocalStorage backward compatibility (Windows paths)', () => {
    let storage: LocalStorage;
    let home: string;
    let originalHome: string | undefined;
    let originalUserProfile: string | undefined;

    beforeEach(() => {
        home = mkdtempSync(join(tmpdir(), 'ownkey-storage-'));
        originalHome = process.env.HOME;
        originalUserProfile = process.env.USERPROFILE;
        process.env.HOME = home;
        process.env.USERPROFILE = home;
        storage = new LocalStorage();
    });

    afterEach(() => {
        if (originalHome !== undefined) process.env.HOME = originalHome;
        else delete process.env.HOME;
        if (originalUserProfile !== undefined) process.env.USERPROFILE = originalUserProfile;
        else delete process.env.USERPROFILE;
        rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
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

    it('matches physical roots and directory aliases while keeping unrelated projects separate', async () => {
        const real = join(home, 'physical');
        const alias = join(home, 'alias');
        const other = join(home, 'other');
        mkdirSync(real);
        mkdirSync(other);
        symlinkSync(real, alias, process.platform === 'win32' ? 'junction' : 'dir');
        const suggestionsFile = join(homedir(), '.ownkey', 'storage', 'suggestions.json');
        mkdirSync(join(homedir(), '.ownkey', 'storage'), { recursive: true });
        const fixture = {
            filePath: 'src/foo.js',
            projectName: 'OwnKey',
            createdAt: new Date().toISOString(),
            diff: '--- a/src/foo.js\n+++ b/src/foo.js\n@@ -1 +1 @@\n-foo\n+bar',
        };
        writeFileSync(suggestionsFile, JSON.stringify([
            { ...fixture, id: 'physical', projectPath: realpathSync.native(real) },
            { ...fixture, id: 'legacy-alias', projectPath: alias },
            { ...fixture, id: 'unrelated', projectPath: other },
        ]));
        for (const path of [real, alias]) {
            expect((await storage.loadSuggestionsForProject(path)).map(s => s.id))
                .toEqual(['physical', 'legacy-alias']);
        }
        expect((await storage.loadSuggestionsForProject(other)).map(s => s.id)).toEqual(['unrelated']);
        expect((await storage.getStats()).projectCount).toBe(2);
        // Matching legacy records does not rewrite their paths or IDs.
        expect((await storage.loadSuggestion('legacy-alias'))?.projectPath).toBe(alias);
        const [saved] = await storage.saveSuggestions(alias, 'OwnKey', [{
            type: 'bug', severity: 'high', content: 'Fix', rationale: 'Regression',
            filePath: 'src/foo.js', diff: fixture.diff,
        }]);
        expect(saved.projectPath).toBe(process.platform === 'win32'
            ? realpathSync.native(real).replace(/\\/g, '/') : realpathSync.native(real));
        expect((await storage.loadSuggestionsForProject(real)).map(s => s.id)).toContain(saved.id);
        expect((await storage.loadSuggestionsForProject(other)).map(s => s.id)).not.toContain(saved.id);
        // A differently cased spelling may identify the same directory or a
        // distinct project depending on the actual filesystem.
        const variant = join(home, 'PHYSICAL');
        if (existsSync(variant)) {
            expect((await storage.loadSuggestionsForProject(variant)).map(s => s.id)).toContain(saved.id);
        } else {
            mkdirSync(variant);
            expect(await storage.loadSuggestionsForProject(variant)).toEqual([]);
        }
    });
});
