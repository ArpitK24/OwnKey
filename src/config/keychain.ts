import { AIProvider, AI_PROVIDERS } from '../types/index.js';
import { readFile, mkdir, unlink, rmdir, readdir } from 'fs/promises';
import { setTimeout as sleep } from 'timers/promises';
import { createHash, randomBytes } from 'crypto';
import { existsSync, readFileSync, readlinkSync, realpathSync } from 'fs';
import { basename, dirname, join } from 'path';
import { homedir, hostname } from 'os';
import { logger } from '../utils/logger.js';
import { replaceFile } from '../utils/replace-file.js';
import { Encryption } from '../utils/encryption.js';
import { KEYS_FILE, CONFIG_DIR } from './defaults.js';

export function validCredentialSlots(values: unknown): values is CredentialSlot[] {
    return Array.isArray(values) && values.every(value => typeof value === 'string' &&
        /^(openai|gemini|anthropic|ollama)(:[a-f0-9]{64})?$/.test(value));
}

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

// First-run and read-only commands may start before the home exists.
function physicalDirectory(path: string): string {
    try {
        return realpathSync(path);
    } catch (error) {
        const parent = dirname(path);
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === path) throw error;
        return join(physicalDirectory(parent), basename(path));
    }
}

// The nonce makes concurrent recovery attempts target only the observed owner.
// Never infer death from elapsed time, a foreign host or an inaccessible PID.
function ownerScope(): string | undefined {
    try {
        const identity = [hostname()];
        if (process.platform === 'linux') {
            const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
            const namespace = readlinkSync('/proc/self/ns/pid');
            if (!boot || !/^pid:\[\d+\]$/.test(namespace)) return;
            identity.push(boot, namespace);
        }
        return createHash('sha256').update(JSON.stringify(identity)).digest('hex').slice(0, 24);
    } catch {
        return undefined;
    }
}

const hostId = ownerScope();

async function recoverDeadOwner(lock: string): Promise<boolean> {
    try {
        const entries = await readdir(lock);
        if (entries.length !== 1) return false;
        const match = /^([a-f0-9]{24})-([1-9][0-9]*)-([a-f0-9]{32})$/.exec(entries[0]);
        if (!hostId || !match || match[1] !== hostId) return false;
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
    readonly settingsDirectory: string;
    private readonly originalDirectory: string;
    private readonly keysFilePath: string;
    private useKeychain: boolean;
    private readonly accountPrefix: string;
    private readonly previousPrefix: string;
    private readonly accountIndex: string;

    constructor() {
        const home = homedir();
        const dir = join(home, CONFIG_DIR);
        const physical = physicalDirectory(dir);
        this.settingsDirectory = physical;
        this.originalDirectory = dir;
        this.keysFilePath = join(physical, KEYS_FILE);
        this.accountIndex = join(physical, 'native-accounts.json');
        this.useKeychain = keytar !== null;
        this.accountPrefix = createHash('sha256').update(this.keysFilePath).digest('hex') + ':';
        this.previousPrefix = createHash('sha256').update(join(dir, KEYS_FILE)).digest('hex') + ':';
    }

    // Only consult a legacy alias while it still identifies this installation.
    private get usePreviousPrefix(): boolean {
        return this.previousPrefix !== this.accountPrefix &&
            physicalDirectory(this.originalDirectory) === this.settingsDirectory;
    }

    private async ensureKeysDir(): Promise<void> {
        const dir = dirname(this.keysFilePath);
        if (!existsSync(dir)) {
            await mkdir(dir, { recursive: true, mode: 0o700 });
        }
    }

    /**
     * Per-install random secret (32 bytes, file mode 0600) used to encrypt keys.enc.
     * Created on first use; never leaves the machine.
     */
    private async getMasterKey(create: boolean): Promise<string | null> {
        const path = join(dirname(this.keysFilePath), MASTER_KEY_FILE);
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
        remember: (slots: CredentialSlot[]) => Promise<void>;
        prepareReset: () => { scope: string; clear: () => Promise<boolean> };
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
                remember: this.remember.bind(this),
                prepareReset: this.prepareReset.bind(this),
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

    // This home records only slot identifiers. Never enumerate passwords from
    // the shared keychain. Record intent before native writes for crash recovery.
    private async slots(): Promise<Set<string>> {
        if (!existsSync(this.accountIndex)) return new Set();
        const values: unknown = JSON.parse(await readFile(this.accountIndex, 'utf8'));
        if (!validCredentialSlots(values)) {
            throw new Error('Invalid native account index.');
        }
        return new Set(values);
    }

    private async remember(slots: CredentialSlot[]): Promise<void> {
        if (!slots.length) return;
        if (!validCredentialSlots(slots)) throw new Error('Invalid native credential identifier.');
        // Persist outstanding identifiers even if this process has no keychain access.
        const known = await this.slots();
        const before = known.size;
        for (const slot of slots) known.add(slot);
        if (known.size !== before) await replaceFile(this.accountIndex, JSON.stringify([...known]));
    }

    private nativePrefixes(): string[] {
        return this.usePreviousPrefix ? [this.accountPrefix, this.previousPrefix] : [this.accountPrefix];
    }

    private async deleteNative(slot: string, prefixes = this.nativePrefixes()): Promise<void> {
        for (const prefix of prefixes) {
            if (prefix !== this.accountPrefix && !this.usePreviousPrefix) {
                throw new Error('Credential alias changed during cleanup.');
            }
            const account = `${prefix}${slot}-api-key`;
            const deleted = await keytar.deletePassword(SERVICE_NAME, account);
            if (!deleted && await keytar.getPassword(SERVICE_NAME, account)) {
                throw new Error('Could not clear the system keychain. Check keychain access.');
            }
        }
    }

    private async put(provider: CredentialSlot, apiKey: string): Promise<void> {
        const accountName = `${this.accountPrefix}${provider}-api-key`;

        if (this.useKeychain) {
            try {
                await this.remember([provider]);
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
                    ?? (this.usePreviousPrefix
                        ? await keytar.getPassword(SERVICE_NAME, `${this.previousPrefix}${provider}-api-key`) : null)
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
        if (keytar) {
            await this.deleteNative(provider);
            const slots = await this.slots();
            if (slots.delete(provider)) await replaceFile(this.accountIndex, JSON.stringify([...slots]));
        }
        const keys = await this.loadKeysFromFile();
        if (Object.hasOwn(keys, provider)) {
            delete keys[provider];
            await this.saveKeysToFile(keys);
        }
    }

    // Bind the comparison and the actual deletion to one snapshot under the writer lock.
    // Never take keychain account names from a settings file.
    private prepareReset() {
        const prefixes = this.nativePrefixes();
        const scope = createHash('sha256').update(JSON.stringify(prefixes)).digest('hex');
        return { scope, clear: () => this.clear(prefixes) };
    }

    /** Returns true only when the native store was available and checked. */
    private async clear(prefixes: string[]): Promise<boolean> {
        if (keytar) {
            const known = await this.slots();
            // Before the index, provider-wide accounts used predictable home-prefixed names.
            for (const provider of AI_PROVIDERS) known.add(provider);
            for (const slot of known) await this.deleteNative(slot, prefixes);
            await unlinkIfPresent(this.accountIndex);
        }

        // Remove the fallback first so it cannot reappear when keys.enc is removed.
        await unlinkIfPresent(this.keysFilePath.replace(/\.enc$/, '.json'));
        await unlinkIfPresent(this.keysFilePath);
        await unlinkIfPresent(join(dirname(this.keysFilePath), MASTER_KEY_FILE));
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
