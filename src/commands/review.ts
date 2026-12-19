import { Command } from 'commander';
import { basename, resolve } from 'path';
import { writeFile } from 'fs/promises';
import { createRequire } from 'module';
import chalk from 'chalk';
import { KeeperStatus, keeperPose, paintKeeper } from '../ui/keeper-term.js';
import { renderFindings, severityCounts } from '../core/review/text.js';
import { readForReview } from '../core/review/git.js';
import { keeperShown, reportKeeperMood } from '../ui/keeper.js';
import { logger } from '../utils/logger.js';
import { AIProviderFactory } from '../ai/factory.js';
import { configManager } from '../config/manager.js';
import { meetsSeverity, parseSeverity } from '../utils/severity.js';
import { persistSuggestions } from '../core/persist.js';
import { basePolicy, describeScope, gitRoot, resolveScope } from '../core/review/git.js';
import { analyzeChanges, prepareReview, reviewCoverage, type ReviewCoverage } from '../core/review/run.js';
import { loadRepoConfig } from '../config/repo-config.js';
import { Finding, anchorLine, sortFindings, toMarkdown, toSarif, reviewGateFailure, coverageMessage } from '../core/review/report.js';

const FORMATS = ['text', 'markdown', 'json', 'sarif'] as const;
type Format = (typeof FORMATS)[number];

export const reviewCommand = new Command('review')
    .description('Review your git changes: staged, uncommitted, or a branch against its base')
    .argument('[path]', 'Path inside the git repository', '.')
    .option('--staged', 'Review only staged changes')
    .option('--base <ref>', 'Review everything since the merge base with this ref (e.g. origin/main)')
    .option('--severity <level>', 'Minimum severity to report (critical, high, medium, low, info)')
    .option('--type <type>', 'Only report this type (bug, security, performance, ...)')
    .option('--format <format>', 'Output format: text, markdown, json, sarif', 'text')
    .option('--output <file>', 'Write the report to a file instead of stdout')
    .option('--sarif-output <file>', 'Also write a SARIF report to this file (GitHub code scanning)')
    .option('--markdown-output <file>', 'Also write a Markdown report to this file (PR comment, job summary)')
    .option('--fail-on <level>', 'Exit with code 1 if a confirmed finding is at or above this severity (for CI)')
    .option('--max-files <number>', 'Maximum changed files to review (default 25, or reviews.max_files in .ownkey.yml)')
    .option('--quick', 'Single-pass review without repository tools (faster, cheaper, less context)')
    .option('--no-double-check', 'Skip the second pass that checks each finding against the code')
    .option('--max-steps <number>', 'Tool rounds the reviewer may use to investigate the repository', '6')
    .action(async (path: string, options) => {
        try {
            const format = String(options.format).toLowerCase() as Format;
            if (!FORMATS.includes(format)) {
                throw new Error(`Unknown format "${options.format}". Use one of: ${FORMATS.join(', ')}`);
            }
            const failOn = parseSeverity(options.failOn);
            const typeFilter: string | undefined = options.type?.toLowerCase();
            const machine = format !== 'text' && !options.output;
            if (machine) logger.useStderr();
            const say = (msg: string) => {
                if (machine) process.stderr.write(msg + '\n');
                else console.log(msg);
            };

            const config = await configManager.load();
            if (!(await configManager.exists()) || !config.activeProvider) {
                throw new Error('No AI provider configured. Run: ownkey config --provider <name> (see ownkey config --help)');
            }

            const root = gitRoot(resolve(path));
            const policy = failOn && options.base ? basePolicy(root, options.base) : undefined;
            const repoConfig = policy?.config ?? loadRepoConfig(root);
            const minSeverity = parseSeverity(options.severity) ?? repoConfig.reviews.severity;
            const scope = resolveScope(root, { staged: options.staged, base: options.base });
            const scopeLabel = describeScope(scope);
            const maxFiles = options.maxFiles === undefined ? repoConfig.reviews.maxFiles ?? 25 : Number(options.maxFiles);
            const target = await prepareReview(root, scope, maxFiles, repoConfig.reviews.pathFilters, undefined, 0, policy?.ignoreRules);
            const { changes, selected } = target;
            const coverage = reviewCoverage(target);

            if (selected.length === 0) {
                say(coverage.changed ? chalk.yellow(coverageMessage(coverage)) : chalk.green(`\n  Nothing to review in ${scopeLabel}.\n`));
                await emit([], format, options.output, scopeLabel, config.activeProvider, coverage);
                await writeExtras([], options, scopeLabel, config.activeProvider, coverage);
                return;
            }

            const provider = await AIProviderFactory.createProvider();
            const model = provider.getModel();
            const mark = !machine && process.stdout.isTTY && keeperShown() ? `${paintKeeper('idle')}  ` : '';
            say('');
            say(`${mark}${chalk.bold('Reviewing')} ${selected.length} file${selected.length === 1 ? '' : 's'} ${chalk.gray('in')} ${scopeLabel} ${chalk.gray('with')} ${chalk.cyan(`${config.activeProvider}/${model}`)}`);
            if (coverage.selected < coverage.changed) say(chalk.yellow(`  ${coverageMessage(coverage)}`));
            const shown = selected.slice(0, 8);
            say(chalk.gray(`  ${shown.join('  ')}${selected.length > shown.length ? `  +${selected.length - shown.length} more` : ''}`));
            say('');

            const status = new KeeperStatus(machine ? process.stderr : process.stdout);
            status.start(options.quick ? 'Reviewing the changes' : 'Investigating the repository before reporting');
            const onStep = (step: { label: string }) => status.step(step.label);
            const maxSteps = Math.max(0, parseInt(options.maxSteps, 10) || 0);
            let analyzed: Awaited<ReturnType<typeof analyzeChanges>>;
            try {
                analyzed = await analyzeChanges(root, scope, target, provider, { quick: options.quick, maxSteps, onStep, repoConfig, doubleCheck: options.quick ? false : options.doubleCheck, onRejected: (f, why) => status.step(`dropped after a second look: ${f.content.slice(0, 70)}${why ? ` (${why})` : ''}`) });
            } finally {
                status.stop();
            }
            const kept = analyzed.filter((s) =>
                s.verification !== 'rejected' && (!typeFilter || s.type === typeFilter) && meetsSeverity(s.severity, minSeverity)
            );

            // Receipts are specific to this run. Pending suggestions can span several commits.
            const pending = kept.map(({ receipt: _receipt, ...suggestion }) => suggestion);
            const stored = await persistSuggestions(root, basename(root), pending, `review ${scopeLabel}`);
            const findings = sortFindings(
                kept.map((s, i) => ({
                    ...s,
                    id: stored[i]?.id,
                    line: anchorLine(s, changes.changedLines.get(s.filePath)),
                }))
            );

            const readLines = (file: string) => {
                try {
                    return (target.snapshots.get(file) ?? readForReview(root, scope, file)).split('\n');
                } catch {
                    return undefined;
                }
            };
            if (format === 'text' && !options.output) {
                process.stdout.write(renderFindings(findings, { readLines, columns: process.stdout.columns }));
                const secs = (status.elapsedMs / 1000).toFixed(1);
                const meta = chalk.gray(`${secs}s${options.quick ? '' : ` · ${status.lookups} lookup${status.lookups === 1 ? '' : 's'}`} · ${config.activeProvider}/${model}`);
                const pose = findings.length
                    ? keeperPose('found', `${chalk.bold(`${findings.length} finding${findings.length === 1 ? '' : 's'}`)}  ${severityCounts(findings)}`, [meta, ...(findings.some((f) => f.diff?.trim()) ? [chalk.gray('Apply a fix with ownkey apply <id>, or all of them with ownkey apply --all')] : [])])
                    : coverage.selected < coverage.changed
                      ? keeperPose('clean', chalk.bold('No findings in selected files'), [meta])
                      : keeperPose('clean', `${chalk.bold.green('All clear')}  ${chalk.gray(`no issues in ${scopeLabel}`)}`, [meta]);
                console.log('\n' + pose.join('\n') + '\n');
            }

            const unverifiedCount = findings.filter((f) => f.verification === 'unverified').length;
            if (unverifiedCount) say(chalk.yellow(`  Unverified findings: ${unverifiedCount}. Only confirmed findings can trigger the severity gate.`));
            reportKeeperMood(findings.length ? 'found' : 'clean');
            const modelLabel = `${config.activeProvider}/${model}`;
            await emit(findings, format, options.output, scopeLabel, modelLabel, coverage);
            await writeExtras(findings, options, scopeLabel, modelLabel, coverage);

            const failure = reviewGateFailure(analyzed, failOn, coverage);
            if (failure) {
                say(chalk.red(failure.message));
                process.exitCode = failure.code;
            }
        } catch (error) {
            logger.error(`Review failed: ${(error as Error).message}`);
            reportKeeperMood('error');
            process.exitCode = 2;
        }
    });

async function writeExtras(findings: Finding[], options: { sarifOutput?: string; markdownOutput?: string }, scopeLabel: string, model: string, coverage: ReviewCoverage): Promise<void> {
    if (options.sarifOutput) {
        await writeFile(options.sarifOutput, JSON.stringify(toSarif(findings, packageVersion(), coverage), null, 2) + '\n', 'utf-8');
    }
    if (options.markdownOutput) {
        await writeFile(options.markdownOutput, toMarkdown(findings, scopeLabel, model, coverage), 'utf-8');
    }
}

function packageVersion(): string {
    return createRequire(import.meta.url)('../../package.json').version;
}

async function emit(findings: Finding[], format: Format, output: string | undefined, scopeLabel: string, model: string, coverage: ReviewCoverage): Promise<void> {
    let body: string;
    switch (format) {
        case 'sarif': {
            body = JSON.stringify(toSarif(findings, packageVersion(), coverage), null, 2) + '\n';
            break;
        }
        case 'json':
            body = JSON.stringify({ scope: scopeLabel, model, coverage, findings }, null, 2) + '\n';
            break;
        case 'markdown':
            body = toMarkdown(findings, scopeLabel, model, coverage);
            break;
        default:
            body = coverageMessage(coverage) + '\n' + renderText(findings, coverage);
    }
    if (format === 'text' && !output) return;
    if (output) {
        await writeFile(output, body, 'utf-8');
        console.log(chalk.green(`  Wrote ${format} report to ${output}`));
        if (format !== 'text') console.log(renderText(findings, coverage));
    } else {
        process.stdout.write(body);
    }
}

function renderText(findings: Finding[], coverage: ReviewCoverage): string {
    if (findings.length === 0) {
        if (coverage.selected < coverage.changed) {
            return coverage.selected ? '  No findings in selected files.\n' : '  No changed files were selected for review.\n';
        }
        return chalk.green('  No issues found.\n');
    }
    const color = (sev: string) => (sev === 'critical' || sev === 'high' ? chalk.red : sev === 'medium' ? chalk.yellow : chalk.blue);
    const out: string[] = [''];
    for (const f of findings) {
        out.push(`${color(f.severity)(f.severity.toUpperCase().padEnd(8))} ${chalk.bold(f.type.padEnd(13))} ${chalk.cyan(`${f.filePath}:${f.line}`)}${f.verification === 'unverified' ? chalk.yellow(' · unverified') : ''}`);
        out.push(`         ${f.content}`);
        if (f.id && f.diff?.trim()) out.push(chalk.gray(`         ownkey apply ${f.id}`));
        out.push('');
    }
    out.push(chalk.bold(`  ${findings.length} finding(s).`) + (findings.some((f) => f.diff?.trim()) ? chalk.gray('  Preview with ownkey apply <id> --dry-run') : ''));
    return out.join('\n') + '\n';
}
