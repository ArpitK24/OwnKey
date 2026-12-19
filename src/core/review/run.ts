import { MAX_FILE_SIZE_BYTES } from '../../config/defaults.js';
import { basename, extname, join } from 'path';
import ignore from 'ignore';
import { checkoutIgnores, FileScanner } from '../scanner.js';
import { revisionIgnores, matchesRevision, reviewHead, changedPaths, readTextBlob, collectChanges, readForReview, type ChangeSet, type ReviewScope } from './git.js';
import type { AIProvider } from '../../ai/provider.js';
import type { ReceiptOrigin } from './receipt.js';
import { verifyFindings, type ReviewedSuggestion } from './verify.js';
import { RepoTools, runAgentReview, type AgentStep } from './agent.js';
import type { CodeContext, FileContent, FileMetadata, Suggestion } from '../../types/index.js';
import { passesPathFilters, reviewGuidance, type RepoConfig } from '../../config/repo-config.js';

export interface ReviewTarget {
    changes: ChangeSet;
    snapshots: Map<string, string>;
    deleted: Set<string>;
    head: string | null;
    changedFileCount: number;
    /** Changed files that pass ignore/size/binary rules */
    reviewable: string[];
    /** Files actually sent to the model (reviewable, capped by maxFiles) */
    selected: string[];
    /** Scanner metadata by repo-relative path */
    metadata: Map<string, FileMetadata>;
}

/** Work out which changed files to review, honouring .gitignore/.ownkeyignore, size and binary rules. */
export async function prepareReview(root: string, scope: ReviewScope, maxFiles = 25, pathFilters: string[] = [],
    onSkip?: (file: string, reason: string) => void,
    offset = 0,
    ignoreRules?: string[],
    initialIgnores?: string[]
): Promise<ReviewTarget> {
    if (!Number.isSafeInteger(maxFiles) || maxFiles < 1) throw new Error('--max-files must be a positive integer');
    const head = reviewHead(root);
    // Stable sort preserves Git order within each group, including before snapshot capture.
    const paths = changedPaths(root, scope).sort((a, b) => Number(a.deleted) - Number(b.deleted));
    const scanner = new FileScanner(root);
    // Match each revision separately. A negation in one cannot reopen a private path in another.
    const restrictions = ignoreRules === undefined ? [] : [
        initialIgnores ?? [], checkoutIgnores(root), revisionIgnores(root, 'HEAD'),
    ].map(rules => ignore().add(rules.join('\n')));
    const privatePath = (file: string) => restrictions.some(rules => rules.ignores(file));
    const scanned = await scanner.scan(ignoreRules, privatePath);
    const metadata = new Map(scanned.files
        .map((f) => [f.relativePath.replace(/\\/g, '/'), f] as const)
        .filter(([file]) => passesPathFilters(file, pathFilters)));
    const snapshots = new Map<string, string>();
    const reviewable: string[] = [];
    for (const { file, deleted, regular, blob } of paths) {
        if (!regular) {
            onSkip?.(file, 'non-regular file');
            metadata.delete(file);
            continue;
        }
        if (!passesPathFilters(file, pathFilters)) {
            onSkip?.(file, 'path filter');
            continue;
        }
        // Never convert an unmet requirement into a successful exclusion, even beyond the cap.
        if (privatePath(file) && scanner.allowsBlob(file)) {
            throw new Error('Incomplete required review. Checkout or HEAD ignore rules block a required path. Reconcile privacy rules with the base policy before retrying.');
        }
        if (!blob) {
            if (metadata.has(file)) reviewable.push(file);
            else onSkip?.(file, scanner.exclusion(file) ?? 'unavailable');
            continue;
        }
        // A working copy may be missing, recreated or different from the index.
        metadata.delete(file);
        if (!scanner.allowsBlob(file)) {
            onSkip?.(file, scanner.exclusion(file) ?? 'ignored');
            continue;
        }
        const text = readTextBlob(root, blob, MAX_FILE_SIZE_BYTES, reason => onSkip?.(file, reason));
        if (text === undefined) continue;
        metadata.set(file, {
            path: join(root, file), relativePath: file, extension: extname(file),
            size: Buffer.byteLength(text), lastModified: new Date(0),
        });
        reviewable.push(file);
        if (reviewable.length > offset && reviewable.length - offset <= maxFiles) snapshots.set(file, deleted ? text.replace(/^(.+)$/gm, '[deleted] $1') : text);
    }
    const selected = reviewable.slice(offset, offset + maxFiles);
    for (const earlier of reviewable.slice(0, offset)) metadata.delete(earlier);
    for (const skipped of reviewable.slice(offset + selected.length)) {
        onSkip?.(skipped, 'max-files');
        metadata.delete(skipped);
        snapshots.delete(skipped);
    }
    const deleted = new Set(paths.filter(p => p.deleted).map(p => p.file));
    const changes = collectChanges(root, scope, selected, deleted);
    return { changes, snapshots, deleted, head, changedFileCount: paths.length, reviewable, selected, metadata };
}

export interface ReviewCoverage {
    changed: number;
    selected: number;
    excluded: number;
    overLimit: number;
}

export function reviewCoverage(target: ReviewTarget): ReviewCoverage {
    return {
        changed: target.changedFileCount,
        selected: target.selected.length,
        excluded: target.changedFileCount - target.reviewable.length,
        overLimit: target.reviewable.length - target.selected.length,
    };
}

export interface AnalyzeOptions {
    /** Single request with no tools, as in 1.3 and earlier (default false: agentic review) */
    quick?: boolean;
    /** Tool rounds the agent may use (default 6) */
    maxSteps?: number;
    onStep?: (step: AgentStep) => void;
    /** Settings from .ownkey.yml: profile, instructions and learnings for the model */
    repoConfig?: RepoConfig;
    /** Check each finding against the real code in a second pass and drop the unsupported ones (default: on, except with quick) */
    doubleCheck?: boolean;
    /** Called for each finding the double check dropped */
    onRejected?: (finding: Suggestion, reason: string) => void;
}

/**
 * Send the selected files (in full, for context) and the patch (as focus) to the model. By default the model
 * then investigates the rest of the repository with read-only tools before answering.
 * Returns suggestions on the selected files only, with normalized paths.
 */
export async function analyzeChanges(root: string, scope: ReviewScope, target: ReviewTarget, provider: AIProvider, options: AnalyzeOptions = {}): Promise<ReviewedSuggestion[]> {
    // Freeze the selected files for the first pass, tool reads and verification.
    for (const file of target.selected) {
        if (!target.snapshots.has(file)) target.snapshots.set(file, readForReview(root, scope, file));
    }
    const budget = fitContext(
        target.selected.map((f) => ({ ...target.metadata.get(f)!, content: target.snapshots.get(f)! })),
        target.changes.patch
    );
    const contents: FileContent[] = budget.files;

    const context: CodeContext = {
        files: contents,
        projectInfo: { name: basename(root), rootPath: root, fileCount: contents.length },
        reviewPatch: budget.patch,
        guidance: options.repoConfig ? reviewGuidance(options.repoConfig, target.selected) : undefined,
        newFiles: newFilesIn(budget.patch),
    };

    const raw: Suggestion[] = [];
    if (options.quick) {
        for await (const s of provider.analyze(context)) raw.push(s);
    } else {
        const tools = new RepoTools(root, scope, target.metadata.keys(), new Set(target.changes.files), target.snapshots);
        raw.push(...(await runAgentReview(provider, context, tools, { maxSteps: options.maxSteps, onStep: options.onStep })).suggestions);
    }

    const inScope = new Set(target.selected);
    const found = raw.map((s) => ({ ...s, filePath: s.filePath.replace(/\\/g, '/').replace(/^\.\//, '') })).filter((s) => inScope.has(s.filePath));
    if (!(options.doubleCheck ?? !options.quick)) return found.map((finding) => ({ ...finding, verification: 'unverified' }));
    const origins = new Map<string, ReceiptOrigin>();
    const origin = (file: string): ReceiptOrigin => {
        const cached = origins.get(file);
        if (cached) return cached;
        const deleted = target.deleted.has(file);
        const revision = deleted && scope.kind === 'base' ? scope.mergeBase : target.head;
        const text = target.snapshots.get(file)!;
        const original = deleted ? text.replace(/^\[deleted\] /gm, '') : text;
        const result: ReceiptOrigin = { source: deleted ? 'deleted' : scope.kind === 'staged' ? 'staged' : 'working', revision: null };
        if ((deleted || scope.kind === 'base') && revision && matchesRevision(root, revision, file, original)) {
            result.revision = revision;
            if (!deleted) result.source = 'head';
        }
        origins.set(file, result);
        return result;
    };
    return verifyFindings(provider, found, file => target.snapshots.get(file)?.split('\n'), options.onRejected, undefined, origin);
}

/** Files a unified diff adds. */
export function newFilesIn(patch: string): string[] {
    const out: string[] = [];
    let current: string | undefined;
    for (const line of patch.split('\n')) {
        const m = /^diff --git a\/(\S+) b\/(\S+)/.exec(line);
        if (m) current = m[2];
        else if (current && line.startsWith('new file mode')) out.push(current);
    }
    return out;
}

/** Characters of files and diff the first prompt may hold (about 4 characters per token). */
export const DEFAULT_CONTEXT_CHARS = 200_000;

/**
 * Keep the first prompt within the model's context. The diff is the focus, so it goes in
 * first (whole files cut from its end if it alone is too long). Changed files follow in
 * full while they fit; the rest are listed with a pointer to read_file, which the agent
 * can use to read exactly the parts it needs.
 */
export function fitContext(files: FileContent[], patch: string, max = Number(process.env.OWNKEY_MAX_CONTEXT_CHARS) || DEFAULT_CONTEXT_CHARS): { files: FileContent[]; patch: string; trimmed: string[] } {
    let fittedPatch = patch;
    if (patch.length > max * 0.6) {
        const parts = patch.split(/(?=^diff --git )/m);
        const kept: string[] = [];
        let size = 0;
        for (const part of parts) {
            if (size + part.length > max * 0.6) continue;
            kept.push(part);
            size += part.length;
        }
        fittedPatch = kept.join('') + `\n# (${parts.length - kept.length} more file diff(s) left out to fit the model's context)\n`;
    }
    let room = max - fittedPatch.length;
    const trimmed: string[] = [];
    const out = files.map((f) => {
        if (f.content.length <= room) {
            room -= f.content.length;
            return f;
        }
        trimmed.push(f.relativePath);
        return { ...f, content: `(${f.content.split('\n').length} lines, not shown in full to fit the model's context. Its changes are in the diff; use read_file for the rest.)` };
    });
    return { files: out, patch: fittedPatch, trimmed };
}
