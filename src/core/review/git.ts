import { readRepoConfig } from '../../config/repo-config.js';
import { createHash } from 'crypto';
import { execFileSync } from 'child_process';
import { readFileSync } from 'fs';
import { join } from 'path';

export type ReviewScope =
    | { kind: 'staged' }
    | { kind: 'working' }
    | { kind: 'base'; ref: string; mergeBase: string };

export interface ChangeSet {
    root: string;
    scope: ReviewScope;
    /** Changed files (added, modified, deleted), relative to the repo root */
    files: string[];
    /** Unified diff of those files, used as review focus for the model */
    patch: string;
    /** Changed line ranges per file in the new version, for SARIF/inline locations */
    changedLines: Map<string, Array<[number, number]>>;
}

function git(cwd: string, args: string[]): string {
    return execFileSync('git', args, { cwd, encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
}

/** Read policy from the base tree even if Actions already checked out a merge or PR head. */
function policyReader(root: string, ref: string) {
    const commit = git(root, ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}']).trim();
    return (name: string) => {
        const entry = git(root, ['ls-tree', commit, '--', name]);
        if (!entry) return undefined;
        if (!entry.startsWith('100')) throw new Error('Expected a regular policy file at ' + name);
        return git(root, ['show', commit + ':' + name]);
    };
}

export function revisionIgnores(root: string, ref: string): string[] {
    const read = policyReader(root, ref);
    return ['.gitignore', '.ownkeyignore'].map(name => read(name) ?? '');
}

export function basePolicy(root: string, ref: string) {
    const read = policyReader(root, ref);
    return {
        config: readRepoConfig(read),
        ignoreRules: ['.gitignore', '.ownkeyignore'].map(name => read(name) ?? ''),
    };
}

export function gitRoot(cwd: string): string {
    try {
        return git(cwd, ['rev-parse', '--show-toplevel']).trim();
    } catch {
        throw new Error('Not a git repository. `ownkey review` reviews git changes; use `ownkey suggest` for any folder.');
    }
}

function diffArgs(scope: ReviewScope): string[] {
    switch (scope.kind) {
        case 'staged':
            return ['--cached'];
        case 'working':
            return ['HEAD'];
        case 'base':
            return [scope.mergeBase];
    }
}

/**
 * Resolve what to review. Default: staged changes if any, otherwise uncommitted changes against HEAD.
 */
export function resolveScope(root: string, opts: { staged?: boolean; base?: string }): ReviewScope {
    if (opts.base) {
        let mergeBase: string;
        try {
            mergeBase = git(root, ['merge-base', opts.base, 'HEAD']).trim();
        } catch {
            throw new Error(`Cannot find a merge base with "${opts.base}". Fetch it first (git fetch origin) or check the name.`);
        }
        return { kind: 'base', ref: opts.base, mergeBase };
    }
    if (opts.staged) return { kind: 'staged' };
    const staged = git(root, ['diff', '--cached', '--name-only']).trim();
    return staged ? { kind: 'staged' } : { kind: 'working' };
}

interface ChangedPath {
    file: string;
    deleted: boolean;
    /** Index blob for staged content, or the preimage for a deletion. */
    blob?: string;
    regular: boolean;
}

export function changedPaths(root: string, scope: ReviewScope): ChangedPath[] {
    // Raw -z records preserve spaces and tabs. Disable rename detection so each
    // side is checked independently against the repository's privacy filters.
    const records = git(root, ['diff', ...diffArgs(scope), '--raw', '--no-abbrev', '--no-renames', '--diff-filter=AMD', '-z']).split('\0');
    const paths: ChangedPath[] = [];
    for (let i = 0; i + 1 < records.length; i += 2) {
        const [before, after, oldId, newId, status] = records[i].slice(1).split(' ');
        const deleted = status === 'D';
        const regular = (deleted ? before : after).startsWith('100');
        const blob = deleted ? oldId : scope.kind === 'staged' ? newId : undefined;
        paths.push({ file: records[i + 1], deleted, regular, blob });
    }
    return paths;
}

export function readTextBlob(root: string, id: string, maxBytes: number, onSkip?: (reason: string) => void): string | undefined {
    if (Number(git(root, ['cat-file', '-s', id])) > maxBytes) {
        onSkip?.('too large');
        return;
    }
    const text = git(root, ['cat-file', 'blob', id]);
    if (text.includes('\0')) {
        onSkip?.('binary');
        return;
    }
    return text;
}

export function collectChanges(root: string, scope: ReviewScope, files: string[], deleted = new Set<string>()): ChangeSet {
    // Literal pathspecs still match descendants. Split deletions from additions
    // so replacing a file with a directory cannot pull in excluded children.
    const diff = (paths: string[], filter: string) => paths.length
        ? git(root, ['--literal-pathspecs', 'diff', ...diffArgs(scope), '--no-renames', `--diff-filter=${filter}`, '--unified=3', '--no-color', '--no-ext-diff', '--no-textconv', '--', ...paths])
        : '';
    const patch = diff(files.filter(f => !deleted.has(f)), 'AM') + diff(files.filter(f => deleted.has(f)), 'D');
    return { root, scope, files, patch, changedLines: parseChangedLines(patch) };
}

/** Content of a file as it will be committed (index for staged reviews, working tree otherwise). */
export function readForReview(root: string, scope: ReviewScope, file: string): string {
    if (scope.kind === 'staged') return git(root, ['show', `:${file}`]);
    return readFileSync(join(root, file), 'utf-8');
}

export function describeScope(scope: ReviewScope): string {
    switch (scope.kind) {
        case 'staged':
            return 'staged changes';
        case 'working':
            return 'uncommitted changes';
        case 'base':
            return `changes since ${scope.ref} (${scope.mergeBase.slice(0, 7)})`;
    }
}

export function parseChangedLines(patch: string): Map<string, Array<[number, number]>> {
    const out = new Map<string, Array<[number, number]>>();
    let current: string | null = null;
    // Track lines left in each hunk so a change line that starts with "++" or "--"
    // is not taken for a file header.
    let oldLeft = 0;
    let newLeft = 0;
    for (const line of patch.split('\n')) {
        const inHunkBody = oldLeft > 0 || newLeft > 0;
        if (!inHunkBody && line.startsWith('+++ ')) {
            const p = line.slice(4).trim();
            current = p === '/dev/null' ? null : p.replace(/^b\//, '');
            if (current && !out.has(current)) out.set(current, []);
            continue;
        }
        const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
        if (m) {
            oldLeft = m[2] === undefined ? 1 : parseInt(m[2], 10);
            newLeft = m[4] === undefined ? 1 : parseInt(m[4], 10);
            if (current) {
                const start = parseInt(m[3], 10);
                if (newLeft > 0) out.get(current)!.push([start, start + newLeft - 1]);
            }
            continue;
        }
        if (inHunkBody) {
            if (line.startsWith('+')) {
                if (newLeft > 0) newLeft--;
            } else if (line.startsWith('-')) {
                if (oldLeft > 0) oldLeft--;
            } else if (line.startsWith(' ') || line === '') {
                if (oldLeft > 0) oldLeft--;
                if (newLeft > 0) newLeft--;
            }
        }
    }
    return out;
}

/** Pin the candidate revision before the model runs. An unborn branch has no HEAD. */
export function reviewHead(root: string): string | null {
    try {
        return git(root, ['rev-parse', '--verify', 'HEAD']).trim();
    } catch {
        return null;
    }
}

/** Never attribute working-tree edits or a different deletion preimage to a commit. */
export function matchesRevision(root: string, revision: string, file: string, text: string): boolean {
    try {
        const blob = git(root, ['rev-parse', '--verify', `${revision}:${file}`]).trim();
        const bytes = Buffer.from(text);
        const hash = createHash(blob.length === 64 ? 'sha256' : 'sha1');
        return hash.update(`blob ${bytes.length}\0`).update(bytes).digest('hex') === blob;
    } catch {
        return false;
    }
}
