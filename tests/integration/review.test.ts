import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdirSync, readFileSync, writeFileSync, unlinkSync, symlinkSync } from 'fs';
import { join } from 'path';
import { ownkey, makeHome } from '../helpers/cli';
import { startMockOllama } from '../helpers/mock-ollama';

const CLEAN = ['function calculateTotal(items) {', '    let total = 0;', '    for (let i = 0; i < items.length; i++) {', '        total += items[i].price;', '    }', '    return total;', '}', ''].join('\n');
const BUGGY = CLEAN.replace('i < items.length', 'i <= items.length');
const FIX = [
    '--- a/src/total.js',
    '+++ b/src/total.js',
    '@@ -1,5 +1,5 @@',
    ' function calculateTotal(items) {',
    '     let total = 0;',
    '-    for (let i = 0; i <= items.length; i++) {',
    '+    for (let i = 0; i < items.length; i++) {',
    '         total += items[i].price;',
    '     }',
].join('\n');

const reply = JSON.stringify([
    { type: 'bug', severity: 'high', content: 'Off-by-one in loop', filePath: 'src/total.js', rationale: 'reads past end', diff: FIX },
    { type: 'style', severity: 'low', content: 'Outside the change', filePath: 'src/untouched.js', rationale: '', diff: '' },
]);

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf-8' });

describe('ownkey review', () => {
    let mock: Awaited<ReturnType<typeof startMockOllama>>;
    let home: string;
    let repo: string;

    beforeAll(async () => {
        mock = await startMockOllama();
        mock.state.reply = reply;
        home = makeHome();
        repo = join(home, 'repo');
        mkdirSync(join(repo, 'src'), { recursive: true });
        writeFileSync(join(repo, 'src', 'total.js'), CLEAN);
        writeFileSync(join(repo, 'src', 'untouched.js'), 'export const x = 1;\n');
        git(repo, 'init', '-q', '-b', 'main');
        git(repo, 'config', 'user.email', 't@t');
        git(repo, 'config', 'user.name', 't');
        git(repo, 'add', '.');
        git(repo, 'commit', '-qm', 'init');
        const cfg = await ownkey(['config', '--provider', 'ollama', '--endpoint', mock.url, '--model', 'mock-coder', '--no-database', '--yes'], { home });
        expect(cfg.code).toBe(0);
    });

    afterAll(async () => {
        await mock.close();
    });

    it('reports nothing when there are no changes', async () => {
        const r = await ownkey(['review'], { home, cwd: repo });
        expect(r.code).toBe(0);
        expect(r.out).toContain('Nothing to review');
        expect(mock.state.requests.length).toBe(0);
    });

    it('reviews deletion-only patches and missing staged files without exposing excluded blobs', async () => {
        const file = join(repo, 'src', 'untouched.js');
        const review = async () => {
            const start = mock.state.requests.length;
            const result = await ownkey(['review', '--staged', '--quick', '--format', 'json'], { home, cwd: repo });
            expect(result.code, result.out).toBe(0);
            return { coverage: JSON.parse(result.stdout).coverage, prompt: JSON.stringify(mock.state.requests.slice(start)) };
        };
        try {
            git(repo, 'rm', 'src/untouched.js');
            const deletion = await review();
            expect(deletion.coverage).toMatchObject({ changed: 1, selected: 1 });
            expect(deletion.prompt).toContain('deleted file mode');
            expect(deletion.prompt).toContain('-export const x = 1;');

            writeFileSync(file, 'export const stagedOnly = 42;\n');
            writeFileSync(join(repo, 'src', 'binary.js'), 'HIDDEN_BINARY\0');
            writeFileSync(join(repo, 'src', '.env'), 'HIDDEN_ENV');
            git(repo, 'add', '-f', 'src');
            unlinkSync(file);
            const staged = await review();
            expect(staged.coverage).toMatchObject({ changed: 3, selected: 1, excluded: 2 });
            expect(staged.prompt).toContain('export const stagedOnly = 42');
            expect(staged.prompt).not.toContain('HIDDEN_');
        } finally {
            git(repo, 'reset', '--hard', 'HEAD');
            mock.state.requests = [];
        }
    });

    it('reviews uncommitted changes and keeps findings to changed files', async () => {
        writeFileSync(join(repo, 'src', 'total.js'), BUGGY);
        const r = await ownkey(['review', '--format', 'json'], { home, cwd: repo });
        expect(r.code).toBe(0);
        const report = JSON.parse(r.stdout);
        expect(report.scope).toBe('uncommitted changes');
        const saved = JSON.parse(readFileSync(join(home, '.ownkey', 'storage', 'suggestions.json'), 'utf8'));
        expect(saved.find((s: any) => s.id === report.findings[0].id)).not.toHaveProperty('receipt');
        expect(report.findings[0].receipt).toMatchObject({ source: 'working', revision: null, reason: null, method: 'second-pass' });
        expect(report.findings).toHaveLength(1);
        expect(report.findings[0]).toMatchObject({ filePath: 'src/total.js', severity: 'high', line: 3 });
        const prompt = mock.state.requests.find((q: any) => String(q.prompt ?? '').includes('Changes Under Review')).prompt as string;
        expect(prompt).toContain('Changes Under Review');
        expect(prompt).not.toContain('untouched.js');
    });

    it('writes valid SARIF for staged changes and fails CI on --fail-on', async () => {
        git(repo, 'add', 'src/total.js');
        const r = await ownkey(['review', '--staged', '--format', 'sarif', '--fail-on', 'high'], { home, cwd: repo });
        expect(r.code).toBe(1);
        expect(r.stderr).toContain('confirmed issues');
        const sarif = JSON.parse(r.stdout);
        expect(sarif.version).toBe('2.1.0');
        const result = sarif.runs[0].results[0];
        expect(result.ruleId).toBe('ownkey/bug');
        expect(result.level).toBe('error');
        expect(result.locations[0].physicalLocation).toEqual({ artifactLocation: { uri: 'src/total.js' }, region: { startLine: 3 } });
    });

    it('reports a high finding as unverified when the verifier times out upstream', async () => {
        mock.state.script = [reply, 504];
        const r = await ownkey(['review', '--staged', '--format', 'json', '--fail-on', 'high'], { home, cwd: repo });
        expect(r.code).toBe(0);
        expect(r.stderr).toContain('Unverified findings: 1');
        expect(JSON.parse(r.stdout).findings).toMatchObject([{ severity: 'high', verification: 'unverified' }]);
        expect(JSON.parse(r.stdout).findings[0]).not.toHaveProperty('receipt');
    });

    it('reports findings from a partial response and gates on the confirmed severity only', async () => {
        const candidates = [
            ...JSON.parse(reply).slice(0, 1),
            { type: 'bug', severity: 'medium', content: 'Second finding', filePath: 'src/total.js', line: 4, rationale: '', diff: '' },
        ];
        const verdicts = JSON.stringify({ verdicts: [{ index: 1, verdict: 'confirmed' }] });
        mock.state.script = [JSON.stringify(candidates), verdicts];
        const high = await ownkey(['review', '--staged', '--format', 'json', '--fail-on', 'high'], { home, cwd: repo });
        expect(high.code).toBe(0);
        expect(JSON.parse(high.stdout).findings).toMatchObject([
            { severity: 'high', verification: 'unverified' },
            { severity: 'medium', verification: 'confirmed', receipt: { source: 'staged', revision: null, line: 4, reason: null } },
        ]);
        mock.state.script = [JSON.stringify(candidates), verdicts];
        const medium = await ownkey(['review', '--staged', '--format', 'json', '--fail-on', 'medium'], { home, cwd: repo });
        expect(medium.code).toBe(1);
    });

    it('reviews a branch against its base as markdown', async () => {
        git(repo, 'checkout', '-qb', 'feature');
        git(repo, 'commit', '-qm', 'bug');
        const r = await ownkey(['review', '--base', 'main', '--format', 'markdown'], { home, cwd: repo });
        expect(r.code).toBe(0);
        expect(r.stdout).toContain('## OwnKey review');
        expect(r.stdout).toMatch(/changes since main/);
        expect(r.stdout).toContain('`src/total.js:3`');
    });

    it('does not duplicate pending suggestions across reviews', async () => {
        const alias = join(home, 'repo-alias');
        symlinkSync(repo, alias, process.platform === 'win32' ? 'junction' : 'dir');
        for (const project of [repo, alias]) {
            const list = await ownkey(['apply', '--project', project], { home, cwd: repo });
            expect(list.code, list.out).toBe(0);
            const stored = JSON.parse(readFileSync(join(home, '.ownkey', 'storage', 'suggestions.json'), 'utf8'));
            // This fixture contains synthetic repository paths and suggestions only.
            const roots = stored.map((s: { projectPath: string }) => s.projectPath);
            expect((list.out.match(/local-\d+-\d+/g) || []).length, `requested=${project}; stored=${JSON.stringify(roots)}; ${list.out}`).toBe(1);
        }
    });

    it('apply --verify reverts when the check fails and keeps the change when it passes', async () => {
        const failed = await ownkey(['apply', '--all', '--auto', '--verify', 'node -e "process.exit(3)"'], { home, cwd: repo });
        expect(failed.code).toBe(1);
        expect(failed.out).toContain('reverted');
        expect(readFileSync(join(repo, 'src', 'total.js'), 'utf-8')).toBe(BUGGY);

        const command = `node -e "require('fs').appendFileSync('src/total.js','// formatter');process.exit(3)"`;
        const modified = await ownkey(['apply', '--all', '--auto', '--verify', command], { home, cwd: repo });
        expect(modified.code).toBe(1);
        expect(modified.out).toContain('change reverted');
        expect(readFileSync(join(repo, 'src', 'total.js'), 'utf-8')).toBe(BUGGY);
        const id = modified.out.match(/ownkey undo ([^ )]+)/)![1];
        expect(readFileSync(join(home, '.ownkey', 'backups', id, 'verification', 'src', 'total.js'), 'utf8')).toBe(CLEAN + '// formatter');

        const passed = await ownkey(['apply', '--all', '--auto', '--verify', 'node -e "process.exit(0)"'], { home, cwd: repo });
        expect(passed.code).toBe(0);
        expect(readFileSync(join(repo, 'src', 'total.js'), 'utf-8')).toBe(CLEAN);

        const undo = await ownkey(['undo', '--last', '--yes'], { home, cwd: repo });
        expect(undo.code).toBe(0);
        expect(readFileSync(join(repo, 'src', 'total.js'), 'utf-8')).toBe(BUGGY);
    });

    it('investigates the repository with tools before reporting', async () => {
        git(repo, 'checkout', '-qf', 'main');
        writeFileSync(join(repo, 'src', 'total.js'), BUGGY);
        mock.state.requests = [];
        mock.state.script = [
            JSON.stringify({ calls: [{ tool: 'search', pattern: 'i <= items' }, { tool: 'read_file', path: 'src/untouched.js' }, { tool: 'read_file', path: '.env' }] }),
            reply,
        ];
        const r = await ownkey(['review', '--format', 'json'], { home, cwd: repo });
        expect(r.code).toBe(0);
        expect(r.stderr).toContain('│ search /i <= items/');
        expect(r.stderr).toContain('│ read src/untouched.js');
        // Tool round, final answer, then the double check of the findings
        expect(mock.state.requests).toHaveLength(3);
        expect(mock.state.requests[2].system).toContain('double-checking');
        expect(mock.state.requests[1].url).toBe('/api/chat');
        const toolTurn = mock.state.requests[1].messages.at(-1).content as string;
        expect(toolTurn).toContain('src/total.js:3:');
        expect(toolTurn).toContain('export const x = 1;');
        expect(toolTurn).toContain('.env is not an available file');
        expect(JSON.parse(r.stdout).findings.map((f: any) => f.filePath)).toEqual(['src/total.js']);
    });

    it('--quick sends a single request with no tools', async () => {
        mock.state.requests = [];
        mock.state.script = [];
        const r = await ownkey(['review', '--quick', '--format', 'json'], { home, cwd: repo });
        expect(r.code).toBe(0);
        expect(mock.state.requests).toHaveLength(1);
        expect(JSON.parse(r.stdout).findings[0]).not.toHaveProperty('receipt');
        expect(mock.state.requests[0].system).not.toContain('Working as an agent');
        git(repo, 'checkout', '--', 'src/total.js');
    });

    it('keeps filtered and capped paths out of the diff and repository lookups', async () => {
        const filters = join(repo, '.ownkey.yml');
        writeFileSync(filters, 'reviews:\n  path_filters: ["!src/filtered.js"]\n');
        writeFileSync(join(repo, 'src', 'a[1].js'), 'export const included = "REVIEW_THIS";\n');
        writeFileSync(join(repo, 'src', 'filtered.js'), 'export const filtered = "FILTER_THIS";\n');
        writeFileSync(join(repo, 'src', 'z-capped.js'), 'export const capped = "CAP_THIS";\n');
        git(repo, 'add', 'src');
        const start = mock.state.requests.length;
        mock.state.script = [
            JSON.stringify({ calls: [{ tool: 'read_file', args: { path: 'src/filtered.js' } }, { tool: 'read_file', args: { path: 'src/z-capped.js' } }] }),
            '[]',
        ];
        const result = await ownkey(['review', '--staged', '--format', 'json', '--max-files', '1'], { home, cwd: repo });
        expect(result.code, result.out).toBe(0);
        const requests = JSON.stringify(mock.state.requests.slice(start));
        expect(JSON.parse(result.stdout).coverage).toMatchObject({ selected: 1, excluded: 1 });
        expect(JSON.parse(result.stdout).coverage.overLimit).toBeGreaterThan(0);
        expect(requests).toContain('REVIEW_THIS');
        expect(requests).toContain('not an available file');
        expect(requests).not.toContain('FILTER_THIS');
        expect(requests).not.toContain('CAP_THIS');
    });

    it('reports zero review coverage when every changed file is excluded', async () => {
        writeFileSync(join(repo, '.ownkey.yml'), 'reviews:\n  path_filters: ["!src/**"]\n');
        const before = mock.state.requests.length;
        const result = await ownkey(['review', '--staged', '--format', 'markdown'], { home, cwd: repo });
        expect(result.code, result.out).toBe(0);
        expect(result.stdout).toContain('No changed files were selected for review');
        expect(result.stdout).not.toContain('No issues found');
        expect(mock.state.requests).toHaveLength(before);
    });

    it('pins clean files and deletions to different revisions and refuses dirty links', async () => {
        const cwd = join(home, 'receipt-repo');
        mkdirSync(cwd);
        git(cwd, 'init', '-q', '-b', 'main');
        git(cwd, 'config', 'user.email', 't@t');
        git(cwd, 'config', 'user.name', 't');
        const commit = () => {
            git(cwd, 'add', '-A');
            git(cwd, 'commit', '-qm', 'fixture');
            return git(cwd, 'rev-parse', 'HEAD').trim();
        };
        writeFileSync(join(cwd, 'old.ts'), 'export const old = 1;\n');
        const base = commit();
        git(cwd, 'checkout', '-qb', 'feature');
        git(cwd, 'rm', 'old.ts');
        const file = join(cwd, 'live.ts');
        writeFileSync(file, 'export const n = 2;\n');
        const head = commit();
        const run = async () => {
            const start = mock.state.requests.length;
            mock.state.script = [
                JSON.stringify(['live.ts', 'old.ts'].map(filePath => ({ ...JSON.parse(reply)[0], filePath, line: 1, diff: '' }))),
                JSON.stringify({ verdicts: [0, 1].map(index => ({ index, verdict: 'confirmed', reason: 'Checked line 1' })) }),
            ];
            const r = await ownkey(['review', '--base', 'main', '--format', 'json'], { home, cwd });
            expect(r.code, r.out).toBe(0);
            expect(mock.state.requests.length - start).toBe(2);
            return Object.fromEntries(JSON.parse(r.stdout).findings.map((f: any) => [f.filePath, f.receipt]));
        };
        const clean = await run();
        expect(clean['live.ts']).toMatchObject({ source: 'head', revision: head, reason: 'Checked line 1' });
        expect(clean['old.ts']).toMatchObject({ source: 'deleted', revision: base, endLine: 1 });
        writeFileSync(file, 'export const n = 3;\n');
        expect((await run())['live.ts']).toMatchObject({ source: 'working', revision: null });
    });

    it('explains when run outside a git repository', async () => {
        const r = await ownkey(['review'], { home, cwd: home });
        expect(r.code).toBe(2);
        expect(r.out).toContain('Not a git repository');
    });
});
