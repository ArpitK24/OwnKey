import { Command } from 'commander';
import { resolve } from 'path';
import { diagnoseProvider, type Check } from '../ai/diagnostics.js';
import { loadRepoConfig } from '../config/repo-config.js';
import { gitRoot, describeScope, resolveScope } from '../core/review/git.js';
import { prepareReview, reviewCoverage, type ReviewCoverage } from '../core/review/run.js';

interface Preview {
    scope: string;
    counts: ReviewCoverage;
    selected: string[];
    skipped: { file: string; reason: string }[];
}

interface Options {
    staged?: boolean;
    base?: string;
    maxFiles?: string;
    offline?: boolean;
    format: string;
}

function mapping(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

// Match the snake_case and camelCase settings accepted by the review loader.
// Never echo unrecognized YAML keys or values, which can contain credentials.
type Rule = (value: unknown) => boolean;
const bool: Rule = v => typeof v === 'boolean';
const text: Rule = v => typeof v === 'string';
const list: Rule = v => (Array.isArray(v) ? v : [v]).every(item => typeof item === 'string' && !!item.trim());
const reviewRules: Record<string, Rule> = {
    profile: v => v === 'chill' || v === 'assertive',
    severity: v => typeof v === 'string' && ['critical', 'high', 'medium', 'low', 'info'].includes(v.toLowerCase()),
    max_files: v => (typeof v === 'string' || typeof v === 'number') && Number.isSafeInteger(Number(v)) && Number(v) > 0,
    instructions: text,
    path_filters: list,
    path_instructions: v => Array.isArray(v) && v.every(row => mapping(row) && text(row.path) && text(row.instructions)),
    summary: bool, walkthrough: bool, inline_comments: bool, incremental: bool,
    auto_review: mapping,
};

function configIssues(raw: unknown): string[] {
    const issues = new Set<string>();
    function check(value: unknown, rules: Record<string, Rule>, path: string) {
        if (!mapping(value)) {
            issues.add(path || 'root mapping');
            return;
        }
        const known = new Set<string>();
        for (const [field, rule] of Object.entries(rules)) {
            const camel = field.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
            known.add(field);
            known.add(camel);
            if ((field in value && !rule(value[field])) || (camel in value && !rule(value[camel]))) issues.add(path + field);
        }
        if (Object.keys(value).some(key => !known.has(key))) issues.add(path + 'unknown setting');
    }
    check(raw, { reviews: mapping, learnings: list }, '');
    if (mapping(raw) && mapping(raw.reviews)) {
        check(raw.reviews, reviewRules, 'reviews.');
        const auto = raw.reviews.auto_review ?? raw.reviews.autoReview;
        if (mapping(auto)) check(auto, { enabled: bool, drafts: bool, base_branches: list, ignore_title_keywords: list }, 'reviews.auto_review.');
    }
    return [...issues];
}

async function repository(path: string, options: Options, checks: Record<string, Check>): Promise<Preview | undefined> {
    let root: string;
    try {
        root = gitRoot(resolve(path));
        checks.git = { status: 'pass', message: 'Git repository found.' };
    } catch {
        checks.git = { status: 'fail', message: 'Run inside a Git repository and check that Git is installed.' };
        return;
    }
    let config;
    try {
        let issues: string[] = [];
        config = loadRepoConfig(root, raw => { issues = configIssues(raw); });
        checks.config = issues.length
            ? { status: 'fail', message: 'Fix invalid settings in ' + config.source + ' — ' + issues.join(', ') }
            : { status: 'pass', message: config.source ?? 'Using repository defaults.' };
    } catch {
        checks.config = { status: 'fail', message: 'Check .ownkey.yml or .ownkey.yaml for invalid YAML or unreadable content.' };
        return;
    }
    const max = options.maxFiles === undefined ? config.reviews.maxFiles ?? 25 : Number(options.maxFiles);
    if (!Number.isSafeInteger(max) || max < 1 || (options.base && options.staged)) {
        checks.coverage = { status: 'fail', message: 'Use a positive integer for --max-files and choose only one of --base or --staged.' };
        return;
    }
    let scope;
    try {
        scope = resolveScope(root, options);
    } catch {
        checks.coverage = { status: 'fail', message: 'Check the base ref and fetch the branch history before retrying.' };
        return;
    }
    try {
        const skipped: Preview['skipped'] = [];
        const target = await prepareReview(root, scope, max, config.reviews.pathFilters, (file, reason) => skipped.push({ file, reason }));
        const counts = reviewCoverage(target);
        const message = counts.overLimit ? 'For full coverage use --max-files ' + target.reviewable.length + '.'
            : !counts.changed ? 'No changes in this scope. Stage files or use --base <ref>.'
            : !counts.selected ? 'All changes excluded. Check ignore rules and path filters.'
            : 'File selection complete.';
        checks.coverage = { status: counts.overLimit || !counts.selected ? 'warn' : 'pass', message };
        return { scope: describeScope(scope), counts, selected: target.selected, skipped };
    } catch {
        checks.coverage = { status: 'fail', message: 'Cannot inspect changes. Check Git history, file access and ignore rules.' };
        return;
    }
}

export const doctorCommand = new Command('doctor')
    .description('Check provider, repository settings and review coverage without running a review')
    .argument('[path]', 'Path inside the repository', '.')
    .option('--base <ref>', 'Preview changes since the merge base')
    .option('--staged', 'Preview staged changes only')
    .option('--max-files <number>', 'Override the configured review limit')
    .option('--offline', 'Skip provider network requests')
    .option('--format <format>', 'text or json', 'text')
    .action(async (path: string, options: Options) => {
        if (!['text', 'json'].includes(options.format)) {
            doctorCommand.error('Use --format text or --format json.');
        }
        const checks: Record<string, Check> = {};
        const coverage = await repository(path, options, checks);
        checks.provider = await diagnoseProvider(!!options.offline);
        const ok = !Object.values(checks).some(c => c.status === 'fail');
        if (options.format === 'json') {
            console.log(JSON.stringify({ ok, checks, coverage: coverage ?? null }, null, 2));
        } else {
            const safe = (s: string) => s.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '?');
            for (const [name, check] of Object.entries(checks)) console.log('[' + check.status + '] ' + name + '  ' + check.message);
            if (coverage) {
                console.log(safe(coverage.scope) + ' · ' + coverage.counts.selected + '/' + coverage.counts.changed + ' selected');
                for (const file of coverage.selected) console.log('  include  ' + safe(file));
                for (const { file, reason } of coverage.skipped) console.log('  skip     ' + safe(file) + ' (' + reason + ')');
            }
        }
        if (!ok) process.exitCode = 1;
    });
