import { AIProvider } from '../types/index.js';
import { readFile, mkdir, unlink, rmdir, readdir } from 'fs/promises';
import { setTimeout as sleep } from 'timers/promises';
import { createHash, randomBytes } from 'crypto';
import { existsSync } from 'fs';
import { join } from 'path';
import { homedir, hostname } from 'os';
import { logger } from '../utils/logger.js';
import { replaceFile } from '../utils/replace-file.js';
import { Encryption } from '../utils/encryption.js';
import { KEYS_FILE, CONFIG_DIR } from './defaults.js';

// Try to use keytar, but fallback gracefully if not available
// Set OWNKEY_NO_KEYCHAIN=1 to force file storage (CI, containers, tests).
let keytar: any = null;
try {
    if (!process.env.OWNKEY_NO_KEYCHAIN) {
        const mod: any = await import('keytar');
        keytar = mod.default ?? mod;
    }
} catch (error) {
    logger.verbose('Keytar not available, using encrypted file storage for API keys');
}

const SERVICE_NAME = 'ownkey-cli';
// Keys written by OwnKey <= 1.0.2 used this fixed password. Read-only now, for one-time migration.
const LEGACY_PASSWORD = 'ownkey-local-encryption-key';
const MASTER_KEY_FILE = 'master.key';

export type CredentialSlot = AIProvider | `${AIProvider}:${string}`;

async function unlinkIfPresent(path: string): Promise<void> {
    try {
        await unlink(path);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
}

// The nonce makes concurrent recovery attempts target only the observed owner.
// Never infer death from elapsed time, a foreign host or an inaccessible PID.
const hostId = createHash('sha256').update(hostname()).digest('hex').slice(0, 24);

async function recoverDeadOwner(lock: string): Promise<boolean> {
    try {
        const entries = await readdir(lock);
        if (entries.length !== 1) return false;
        const match = /^([a-f0-9]{24})-([1-9][0-9]*)-([a-f0-9]{32})$/.exec(entries[0]);
        if (!match || match[1] !== hostId) return false;
        const pid = Number(match[2]);
        if (!Number.isSafeInteger(pid) || pid > 0x7fffffff) return false;
        try {
            process.kill(pid, 0);
            return false;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return false;
        }
        await rmdir(join(lock, entries[0]));
        await rmdir(lock);
        return true;
    } catch (error) {
        // Another contender released or reclaimed the lock first.
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
        throw error;
    }
}

export class KeychainManager {
    private keysFilePath: string;
    private useKeychain: boolean;
    private readonly accountPrefix: string;

    constructor() {
        this.keysFilePath = join(homedir(), CONFIG_DIR, KEYS_FILE);
        this.useKeychain = keytar !== null;
        this.accountPrefix = createHash('sha256').update(this.keysFilePath).digest('hex') + ':';
    }

    private async ensureKeysDir(): Promise<void> {
        const dir = join(homedir(), CONFIG_DIR);
        if (!existsSync(dir)) {
            await mkdir(dir, { recursive: true, mode: 0o700 });
        }
    }

    /**
     * Per-install random secret (32 bytes, file mode 0600) used to encrypt keys.enc.
     * Created on first use; never leaves the machine.
     */
    private async getMasterKey(create: boolean): Promise<string | null> {
        const path = join(homedir(), CONFIG_DIR, MASTER_KEY_FILE);
        if (existsSync(path)) {
            return (await readFile(path, 'utf-8')).trim();
        }
        if (!create) return null;
        await this.ensureKeysDir();
        const secret = randomBytes(32).toString('base64');
        await replaceFile(path, secret);
        return secret;
    }

    // Serialize read-modify-write across CLI processes, including first master key creation.
    // Never steal a slow writer's lock or overwrite an undecryptable store.
    async withStoreLock<T>(operation: (store: {
        put: (slot: CredentialSlot, key: string) => Promise<void>;
        remove: (slot: CredentialSlot) => Promise<void>;
        clear: () => Promise<boolean>;
    }) => Promise<T>): Promise<T> {
        await this.ensureKeysDir();
        const lock = this.keysFilePath + '.lock';
        const marker = join(lock, `${hostId}-${process.pid}-${randomBytes(16).toString('hex')}`);
        const deadline = Date.now() + 5000;
        for (;;) {
            try {
                await mkdir(lock, { mode: 0o700 });
                break;
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
                if (await recoverDeadOwner(lock)) continue;
                if (Date.now() >= deadline) throw new Error('Credential store busy. Check ~/.ownkey/keys.enc.lock before retrying.');
                await sleep(50);
            }
        }
        try {
            await mkdir(marker, { mode: 0o700 });
            return await operation({
                put: this.put.bind(this),
                remove: this.remove.bind(this),
                clear: this.clear.bind(this),
            });
        } finally {
            await rmdir(marker).catch(error => {
                if (error.code !== 'ENOENT') throw error;
            });
            await rmdir(lock);
        }
    }

    async setApiKey(provider: CredentialSlot, apiKey: string): Promise<void> {
        await this.withStoreLock(store => store.put(provider, apiKey));
    }

    private async put(provider: CredentialSlot, apiKey: string): Promise<void> {
        const accountName = `${this.accountPrefix}${provider}-api-key`;

        if (this.useKeychain) {
            try {
                await keytar.setPassword(SERVICE_NAME, accountName, apiKey);
                logger.verbose(`Stored ${provider} API key in system keychain`);
                return;
            } catch (error) {
                logger.warn(`Failed to store in keychain, falling back to encrypted file`);
                this.useKeychain = false;
            }
        }

        // Fallback to encrypted file
        const keys = await this.loadKeysFromFile();
        keys[provider] = apiKey;
        await this.saveKeysToFile(keys);
        logger.verbose(`Stored ${provider} API key in encrypted file`);
    }

    async getApiKey(provider: CredentialSlot, options: { readOnly?: boolean } = {}): Promise<string | null> {
        const accountName = `${this.accountPrefix}${provider}-api-key`;

        if (this.useKeychain) {
            try {
                // Unprefixed accounts from earlier releases may be shared across homes.
                const key = await keytar.getPassword(SERVICE_NAME, accountName)
                    ?? await keytar.getPassword(SERVICE_NAME, `${provider}-api-key`);
                if (key) {
                    logger.verbose(`Retrieved ${provider} API key from system keychain`);
                    return key;
                }
            } catch (error) {
                logger.warn(`Failed to retrieve from keychain, trying encrypted file`);
                this.useKeychain = false;
            }
        }

        // Fallback to encrypted file
        const keys = await this.loadKeysFromFile(!options.readOnly);
        const key = keys[provider] || null;
        if (key) {
            logger.verbose(`Retrieved ${provider} API key from encrypted file`);
        }
        return key;
    }

    async deleteApiKey(provider: AIProvider): Promise<void> {
        await this.withStoreLock(store => store.remove(provider));
    }

    private async remove(provider: CredentialSlot): Promise<void> {
        if (keytar) await keytar.deletePassword(SERVICE_NAME, `${this.accountPrefix}${provider}-api-key`);
        const keys = await this.loadKeysFromFile();
        if (Object.hasOwn(keys, provider)) {
            delete keys[provider];
            await this.saveKeysToFile(keys);
        }
    }

    /** Returns true only when the native store was available and checked. */
    private async clear(): Promise<boolean> {
        if (keytar) {
            const credentials: { account: string }[] = await keytar.findCredentials(SERVICE_NAME);
            for (const { account } of credentials) {
                if (!account.startsWith(this.accountPrefix)) continue;
                const deleted = await keytar.deletePassword(SERVICE_NAME, account);
                if (!deleted && await keytar.getPassword(SERVICE_NAME, account)) {
                    throw new Error('Could not clear the system keychain. Unlock it and retry the reset.');
                }
            }
        }

        // Remove the fallback first so it cannot reappear when keys.enc is removed.
        await unlinkIfPresent(this.keysFilePath.replace(/\.enc$/, '.json'));
        await unlinkIfPresent(this.keysFilePath);
        await unlinkIfPresent(join(homedir(), CONFIG_DIR, MASTER_KEY_FILE));
        return keytar !== null;
    }

    private async loadKeysFromFile(migrate = false): Promise<Record<string, string>> {
        if (!existsSync(this.keysFilePath)) {
            // Try plain JSON file for testing
            const plainPath = this.keysFilePath.replace('.enc', '.json');
            if (existsSync(plainPath)) {
                try {
                    const content = await readFile(plainPath, 'utf-8');
                    return JSON.parse(content);
                } catch (error) {
                    logger.warn('Failed to read plain keys file');
                    return {};
                }
            }
            return {};
        }

        let encryptedData: string;
        try {
            encryptedData = await readFile(this.keysFilePath, 'utf-8');
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
            throw error;
        }
        const master = await this.getMasterKey(false);
        if (master) {
            try {
                return JSON.parse(await Encryption.decrypt(encryptedData, master));
            } catch {
                // fall through to legacy format
            }
        }
        let keys: Record<string, string>;
        try {
            keys = JSON.parse(await Encryption.decrypt(encryptedData, LEGACY_PASSWORD));
        } catch {
            throw new Error('Cannot decrypt ~/.ownkey/keys.enc. Restore the matching master.key before updating credentials.');
        }
        if (migrate) {
            try {
                return await this.withStoreLock(async () => {
                    // A set/delete may have completed while the legacy contents were decrypting.
                    if (await readFile(this.keysFilePath, 'utf8') !== encryptedData) return this.loadKeysFromFile();
                    await this.saveKeysToFile(keys);
                    return keys;
                });
            } catch {
                logger.warn('Credential upgrade deferred. Rechecking the current store.');
                return this.loadKeysFromFile();
            }
        }
        return keys;
    }

    private async saveKeysToFile(keys: Record<string, string>): Promise<void> {
        await this.ensureKeysDir();
        const master = (await this.getMasterKey(true)) as string;
        const encrypted = await Encryption.encrypt(JSON.stringify(keys), master);
        await replaceFile(this.keysFilePath, encrypted);
    }
}

export const keychainManager = new KeychainManager();
