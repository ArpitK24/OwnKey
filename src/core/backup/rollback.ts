import { BackupManager } from './manager.js';
import { localStorage } from '../../storage/local.js';
import { dbClient } from '../../db/client.js';

/**
 * Restore a backup and mark its suggestions as not applied (locally and in the optional database).
 */
export async function rollbackBackup(backupId: string, backupManager: BackupManager = new BackupManager(), mode: boolean | 'verification' = false): Promise<void> {
    if (backupManager.rollbackComplete(backupId)) return;
    await backupManager.restore(backupId, undefined, mode);
    try {
        const sql = dbClient.isConnected() ? dbClient.getClient() : null;
        // A retry without a connection must not silently discard a failed SQL update.
        if (sql) await backupManager.requireDatabaseCleanup(backupId);
        await localStorage.clearApplied(backupId);
        if (sql) {
            await sql`UPDATE applies SET status = 'rolled_back' WHERE backup_id = ${backupId}`;
        } else if (backupManager.needsDatabaseCleanup(backupId)) {
            throw new Error('Reconnect the database to finish rollback.');
        }
        await backupManager.completeRollback(backupId);
    } catch (error) {
        throw new Error(`Files restored but cleanup pending. Retry with ownkey undo ${backupId}. ${(error as Error).message}`);
    }
}
