import { realpathSync, statSync } from 'node:fs';

/**
 * Resolve an existing project path to its physical identity. Git can report the
 * physical root while the CLI receives an alias (including Windows junctions
 * and macOS's /var -> /private/var). Do not lowercase paths: case-sensitive
 * filesystems can have two distinct projects with differently cased names.
 */
export function projectPathKey(projectPath: string): string {
    const windows = process.platform === 'win32';
    const windowsAbsolute = /^[A-Za-z]:[\\/]/.test(projectPath);
    // Legacy Windows records may be inspected on another OS. Keep them opaque
    // there; a literal backslash in an actual POSIX absolute path is not a separator.
    if (!windows && windowsAbsolute) return projectPath.replace(/\\/g, '/');

    try {
        const physical = realpathSync.native(projectPath);
        return windows ? physical.replace(/\\/g, '/') : physical;
    } catch {
        // Keep inaccessible or deleted roots matchable by their exact spelling;
        // never guess that two unresolved paths identify the same directory.
        return windows ? projectPath.replace(/\\/g, '/') : projectPath;
    }
}

/** Compare directory identities when realpath retains different case spellings. */
export function projectIdentity(projectPath: string): string {
    const path = projectPathKey(projectPath);
    if (process.platform !== 'win32' && /^[A-Za-z]:[\\/]/.test(path)) return 'path:' + path;
    try {
        const stat = statSync(path, { bigint: true });
        if (stat.isDirectory() && stat.ino !== 0n && stat.dev !== 0n) {
            return `directory:${stat.dev}:${stat.ino}`;
        }
    } catch {
        // No reliable filesystem identity; fall back to exact canonical spelling.
    }
    return 'path:' + path;
}
