import { execFileSync } from 'child_process';
import { writeFileSync, unlinkSync } from 'fs';
import { join } from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { OllamaProvider } from '../../src/ai/ollama';
import { handleConversation, reviewPull, type PullReviewOptions } from '../../src/core/pr/bot';
import { GitHubClient } from '../../src/core/pr/github';
import { readState, SUMMARY_MARKER } from '../../src/core/pr/comment';
import { makeHome } from '../helpers/cli';
import { startMockReviewer } from '../helpers/mock-reviewer';
import { startMockGitHub } from '../helpers/mock-github';

let gh: Awaited<ReturnType<typeof startMockGitHub>>;
let model: Awaited<ReturnType<typeof startMockReviewer>>;
let options: PullReviewOptions;
let root: string;
const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
const summary = () => gh.state.issueComments.find(c => c.user.type === 'Bot' && c.body.startsWith(SUMMARY_MARKER)).body;
const review = (over: Partial<PullReviewOptions> = {}) => reviewPull({ ...options, ...over });
const command = (body: string, login = 'maintainer') => handleConversation({
    ...options, client: options.client!, eventName: 'issue_comment',
    event: { issue: { number: 8, pull_request: {} }, comment: { id: 123, body, user: { login } } },
});

beforeEach(async () => {
    vi.stubEnv('GITHUB_ACTIONS', '');
    vi.stubEnv('OLLAMA_API_KEY', '');
    root = makeHome();
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'test');
    writeFileSync(join(root, 'deleted.js'), 'export const previous = 42;\n');
    git('add', '.');
    git('commit', '-qm', 'initial');
    const base = git('rev-parse', 'HEAD');
    unlinkSync(join(root, 'deleted.js'));
    for (const name of ['a', 'b']) writeFileSync(join(root, name + '.js'), `export const ${name} = 1;\n`);
    git('add', '.');
    git('commit', '-qm', 'changes');
    gh = await startMockGitHub({ number: 8, head: git('rev-parse', 'HEAD'), base, title: 'Batch test' });
    model = await startMockReviewer();
    model.state.findings = ['a.js', 'b.js', 'deleted.js'].map(filePath => ({
        type: 'bug', severity: 'high', content: 'Check ' + filePath, filePath, line: 1, rationale: 'Check value', diff: '',
    }));
    options = { root, client: new GitHubClient('o/r', 'fake', gh.url), pr: 8, modelLabel: 'mock',
        provider: new OllamaProvider(undefined, 'mock', model.url), maxFiles: 1 };
});

afterEach(async () => {
    vi.unstubAllEnvs();
    await Promise.all([gh.close(), model.close()]);
});

it('advances via comments, keeps earlier issues, and finishes with a deletion', async () => {
    const first = await review();
    expect(first.progress).toMatchObject({ files: ['a.js'], reviewed: 1, remaining: 2 });
    expect(readState(summary()).reviewed).toBeUndefined();
    await command('@ownkey pause');
    expect((await review()).skipped).toContain('paused');
    await command('@ownkey resume');
    await command('@ownkey summary');
    expect(readState(summary()).batch?.done).toBe(1);
    expect((await command('@ownkey review')).reply).toContain('2 of 3');
    expect(summary()).toContain('Check a.js');
    const start = model.state.prompts.length;
    const last = await review();
    expect(last.progress).toMatchObject({ files: ['deleted.js'], remaining: 0, confirmed: 3 });
    expect(model.state.prompts.slice(start).join(' ')).toContain('[deleted] export const previous');
    expect(summary()).toContain('Check b.js');
    expect(summary()).toContain('Review complete');
    expect(readState(summary()).reviewed).toBe(gh.state.pull.head.sha);
    const count = model.state.prompts.length;
    await command('@ownkey review');
    expect(model.state.prompts).toHaveLength(count);
    expect(gh.state.reviews.flatMap(r => r.comments.map((c: any) => c.path))).toEqual(['a.js', 'b.js']);
    expect(gh.state.issueComments.filter(c => c.body.startsWith(SUMMARY_MARKER))).toHaveLength(1);
});

it('retries incomplete verification, ignores forged state, and respects a larger limit', async () => {
    await review();
    const saved = summary();
    gh.state.issueComments.unshift({ id: 33, user: { type: 'User', login: 'reader' }, body: saved });
    model.state.verificationLimit = 0;
    expect((await review()).progress).toMatchObject({ files: ['b.js'], reviewed: 1, retry: true });
    expect(gh.state.issueComments[0].body).toBe(saved);
    model.state.verificationLimit = Infinity;
    expect((await review({ maxFiles: 2 })).progress).toMatchObject({ files: ['b.js', 'deleted.js'], reviewed: 3 });
    expect(gh.state.reviews).toHaveLength(2);
});

it('invalidates on a push, policy change, or explicit full review and leaves previews read-only', async () => {
    await review();
    const original = summary();
    await review({ dryRun: true });
    expect(summary()).toBe(original);
    writeFileSync(join(root, 'a.js'), 'export const a = 2;\n');
    git('commit', '-qam', 'new head');
    gh.state.pull.head.sha = git('rev-parse', 'HEAD');
    expect((await review()).progress?.files).toEqual(['a.js']);
    expect((await review({ modelLabel: 'other' })).progress?.files).toEqual(['a.js']);
    expect((await review({ modelLabel: 'other', full: true })).progress?.files).toEqual(['a.js']);
    expect(gh.state.reviews).toHaveLength(1);
});

it('refuses to publish a stale batch if the PR changes during review', async () => {
    const client = options.client!;
    const actual = client.getPull.bind(client);
    vi.spyOn(client, 'getPull').mockImplementationOnce(actual).mockImplementationOnce(async n => ({
        ...await actual(n), head: { ref: 'feature', sha: 'f'.repeat(40) },
    }));
    await expect(review()).rejects.toThrow('changed during this run');
    expect(gh.state.issueComments).toHaveLength(0);
    expect(gh.state.reviews).toHaveLength(0);
});

it('keeps the previous checkpoint until all incremental batches finish', async () => {
    await review({ maxFiles: 3 });
    const previous = gh.state.pull.head.sha;
    for (const file of ['c.js', 'd.js']) writeFileSync(join(root, file), 'export const n = 1;\n');
    git('add', '.');
    git('commit', '-qm', 'next');
    gh.state.pull.head.sha = git('rev-parse', 'HEAD');
    const first = await review();
    expect(first.incremental).toBe(true);
    expect(first.progress?.files).toEqual(['c.js']);
    expect(readState(summary()).reviewed).toBe(previous);
    const second = await review();
    expect(second.progress?.files).toEqual(['d.js']);
    expect(readState(summary()).reviewed).toBe(gh.state.pull.head.sha);
});

it('does not consume a cursor copied into a user comment or invalidated by changing files', async () => {
    await review();
    gh.state.issueComments[0].user = { login: 'reader', type: 'User' };
    expect((await review()).progress?.files).toEqual(['a.js']);
    writeFileSync(join(root, '.ownkey.yml'), 'reviews:\n  path_filters: ["b.js", "deleted.js"]\n');
    expect((await review()).progress).toMatchObject({ files: ['b.js'], total: 2 });
});

it('runs a required review despite PR-controlled skips, exclusions and display filters', async () => {
    writeFileSync(join(root, '.ownkey.yml'), [
        'reviews:', '  auto_review:', '    enabled: false', '  path_filters: ["!*.js"]', '  severity: critical',
    ].join('\n'));
    writeFileSync(join(root, '.gitignore'), 'a.js\n');
    writeFileSync(join(root, '.ownkeyignore'), 'b.js\n');
    git('add', '.');
    git('commit', '-qm', 'change review rules');
    gh.state.pull.head.sha = git('rev-parse', 'HEAD');
    expect((await review()).skipped).toContain('turned off');
    gh.state.pull.draft = true;
    const required = { failOn: 'high', maxFiles: 10 } as const;
    const first = await review(required);
    expect(first.findings.map(f => f.filePath)).toEqual(expect.arrayContaining(['a.js', 'b.js']));
    expect(first.gateFailure?.code).toBe(1);
    const hidden = await review({ ...required, minSeverity: 'critical' });
    expect(hidden.findings).toEqual([]);
    expect(hidden.gateFailure?.code).toBe(1);
    expect(hidden.summaryComment).toContain('Failing');
    await expect(review({ ...required, summaryOnly: true })).rejects.toThrow('--summary-only');
});

it('honors exclusions committed to the trusted base even when the PR removes them', async () => {
    git('checkout', '-q', '--detach', gh.state.pull.base.sha);
    writeFileSync(join(root, '.ownkey.yaml'), 'reviews:\n  path_filters: ["!a.js"]\n');
    writeFileSync(join(root, '.ownkeyignore'), 'b.js\n');
    git('add', '.');
    git('commit', '-qm', 'trusted exclusions');
    gh.state.pull.base.sha = git('rev-parse', 'HEAD');
    git('checkout', '-q', '--detach', gh.state.pull.head.sha);
    const result = await review({ failOn: 'high', maxFiles: 10 });
    expect(result.findings.map(f => f.filePath)).toEqual(['deleted.js']);
});

it('leaves the conversation intact across capped required checks', async () => {
    await review();
    await review();
    const before = summary();
    model.state.findings = [];
    for (let run = 0; run < 2; run++) {
        expect((await review({ failOn: 'high' })).gateFailure?.code).toBe(3);
        expect(summary()).toEqual(before);
    }
    expect(gh.state.issueComments).toHaveLength(2);
    expect((await review()).progress).toMatchObject({ files: ['deleted.js'], reviewed: 3, confirmed: 2 });
});

it('saves mixed verdicts without double-counting confirmed findings on retry', async () => {
    writeFileSync(join(root, '.ownkey.yml'), 'reviews:\n  inline_comments: false\n');
    model.state.verificationLimit = 1;
    const run = () => review({ maxFiles: 2 });
    for (let i = 0; i < 2; i++) {
        expect((await run()).progress).toMatchObject({ reviewed: 0, retry: true, confirmed: 1 });
    }
    model.state.findings = model.state.findings.slice(1);
    expect((await run()).progress).toMatchObject({ reviewed: 2, retry: false, confirmed: 2 });
    expect(summary()).toContain('Check a.js');
    expect(gh.state.reviews).toHaveLength(0);
});

it('recovers an accepted inline review after the final checkpoint write fails', async () => {
    const update = vi.spyOn(options.client!, 'updateIssueComment').mockRejectedValueOnce(new Error('interrupted'));
    await expect(review()).rejects.toThrow('interrupted');
    update.mockRestore();
    expect(gh.state.reviews).toHaveLength(1);
    expect(readState(summary()).batch).toMatchObject({ done: 0, confirmed: 1, retry: true });
    model.state.findings = [];
    expect((await review()).progress).toMatchObject({ reviewed: 1, confirmed: 1 });
    expect(summary()).toContain('Check a.js');
    expect(gh.state.reviews).toHaveLength(1);
});

it('restarts after changing only the provider endpoint', async () => {
    await review();
    const other = await startMockReviewer();
    try {
        const next = await review({ provider: new OllamaProvider(undefined, 'mock', other.url) });
        expect(next.progress?.files).toEqual(['a.js']);
        expect(JSON.stringify(readState(summary()))).not.toContain(other.url);
    } finally {
        await other.close();
    }
});

it('blocks read-only commenters before using the model or writing to GitHub', async () => {
    await review();
    const before = summary();
    const prompts = model.state.prompts.length;
    const start = gh.state.requests.length;
    for (const name of ['review', 'full review', 'summary', 'pause', 'resume']) {
        expect((await command('@ownkey ' + name, 'reader')).ignored).toContain('write access');
    }
    expect(model.state.prompts).toHaveLength(prompts);
    expect(gh.state.requests.slice(start).every(r => r.method === 'GET')).toBe(true);
    expect(summary()).toBe(before);
});
