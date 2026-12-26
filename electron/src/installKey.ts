import { randomBytes } from 'crypto';
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs';

/**
 * The part of Electron's safeStorage used here (Windows DPAPI, macOS Keychain, the Linux secret store). Only the
 * asynchronous calls: Electron 46 removes the others. They also read what the others wrote.
 */
export interface AsyncSecretStore {
    isAsyncEncryptionAvailable(): Promise<boolean>;
    encryptStringAsync(plainText: string): Promise<Buffer>;
    decryptStringAsync(encrypted: Buffer): Promise<{ result: string; shouldReEncrypt: boolean }>;
}

/**
 * Sylloo: this install's own Laravel app key (audit SEC-1). Every install shipped with the same APP_KEY, so anyone
 * with the installer could read or forge what the app encrypts locally (sign-in tokens, the device key). The key is
 * made at random and kept in a file only safeStorage can open (for this Windows user on this PC).
 */
export interface InstallKey {
    /** The key PHP encrypts with; undefined: safeStorage can not be used, PHP has only the shipped key. */
    readonly key: string | undefined;

    /** Keys of this install from before, still needed to read older data until {@link finish}. */
    readonly olderKeys: string[];

    /** Everything kept is encrypted with `key`: no older key, nor the shipped one, is accepted any more. */
    readonly finished: boolean;

    /** Call once everything kept is encrypted with `key`: drops the older keys. False when it has to be done again. */
    finish(): Promise<boolean>;
}

interface KeyRecord {
    key: string;
    finished: boolean;
}

/** An app key as Laravel writes it (AES-256). */
const APP_KEY = /^base64:[A-Za-z0-9+/]{43}=$/;

/**
 * Opens this install's key, and makes one on the first launch.
 *
 * `file` keeps the key and whether the change to it is finished. `oldFile` is the key file of earlier versions, whose
 * key was also written to the disk in clear text and so counts as known to others: a new key is made next to it, both
 * are given out until finish(), and only then the old file goes. Every step leaves a state the next launch goes on
 * from:
 *
 * - no `file`: a new key is made and saved; not finished
 * - `file`, not finished: the same new key again, with the older one
 * - `file`, finished: only the new key
 * - `file`, finished, but an older key was used since (`oldFile` is there and opens: an older version ran; or the
 *   `<file>.unused` mark: a launch had to use the shipped key): not finished, so what was written then is taken over
 *
 * An `oldFile` that does not open holds nothing back and is kept: should it open later, its data is taken over then.
 */
export async function openInstallKey(file: string, oldFile: string, store: AsyncSecretStore): Promise<InstallKey> {
    const unusedMark = `${file}.unused`;

    try {
        if (!(await store.isAsyncEncryptionAvailable())) {
            throw new Error('safeStorage is not available');
        }

        const older = await readOldKey(oldFile, store);
        let record: KeyRecord;

        try {
            record = existsSync(file) ? await readRecord(file, store) : await newRecord(file, store);
        } catch (error) {
            // A new key could not be saved: go on with the older one, as before
            if (older !== undefined && !existsSync(file)) {
                report('could not make a new key, the older one is used', error);

                return withoutChange(older);
            }

            throw error;
        }

        return {
            key: record.key,
            olderKeys: older !== undefined && older !== record.key ? [older] : [],
            finished: record.finished && older === undefined && !existsSync(unusedMark),
            finish: async () => {
                try {
                    await save(file, { key: record.key, finished: true }, store);

                    if (older !== undefined) {
                        rmSync(oldFile, { force: true });
                    }

                    rmSync(unusedMark, { force: true });

                    return true;
                } catch (error) {
                    report('the older key could not be dropped, tried again at the next start', error);

                    return false;
                }
            },
        };
    } catch (error) {
        report('could not read or create it, the shipped app key is used', error);

        // What is written now is encrypted with the shipped key: the next launch with a key must still accept that
        try {
            writeFileSync(unusedMark, '');
        } catch (markError) {
            report('could not note that the shipped key was used', markError);
        }

        return withoutChange(undefined);
    }
}

function withoutChange(key: string | undefined): InstallKey {
    return { key, olderKeys: [], finished: false, finish: async () => false };
}

async function newRecord(file: string, store: AsyncSecretStore): Promise<KeyRecord> {
    const record = { key: 'base64:' + randomBytes(32).toString('base64'), finished: false };

    await save(file, record, store);

    return record;
}

async function readRecord(file: string, store: AsyncSecretStore): Promise<KeyRecord> {
    const { result, shouldReEncrypt } = await store.decryptStringAsync(readFileSync(file));
    const record = parse(result);

    if (shouldReEncrypt) {
        await save(file, record, store).catch((error) => report('could not renew its protection', error));
    }

    return record;
}

async function readOldKey(oldFile: string, store: AsyncSecretStore): Promise<string | undefined> {
    if (!existsSync(oldFile)) {
        return undefined;
    }

    try {
        const { result } = await store.decryptStringAsync(readFileSync(oldFile));

        if (!APP_KEY.test(result)) {
            throw new Error('not an app key');
        }

        return result;
    } catch (error) {
        report('the older key does not open', error);

        return undefined;
    }
}

/** Never lets JSON's own error out: it quotes the text, which holds the key. */
function parse(text: string): KeyRecord {
    let record: Partial<KeyRecord> | null = null;

    try {
        record = JSON.parse(text);
    } catch {
        // Refused below
    }

    if (typeof record?.key !== 'string' || !APP_KEY.test(record.key)) {
        throw new Error('the key file is damaged');
    }

    return { key: record.key, finished: record.finished === true };
}

/** Written beside the file, on the disk and read back before it takes the file's place: never a half written key. */
async function save(file: string, record: KeyRecord, store: AsyncSecretStore): Promise<void> {
    const encrypted = await store.encryptStringAsync(JSON.stringify(record));
    const written = `${file}.new`;
    const handle = openSync(written, 'w', 0o600);

    try {
        writeFileSync(handle, encrypted);
        fsyncSync(handle);
    } finally {
        closeSync(handle);
    }

    if (parse((await store.decryptStringAsync(readFileSync(written))).result).key !== record.key) {
        throw new Error('the saved key does not read back');
    }

    renameSync(written, file);
}

function report(what: string, error: unknown): void {
    console.error(`Install key: ${what}:`, error instanceof Error ? error.message : 'unknown error');
}

/**
 * The part of Electron's safeStorage used here (Windows DPAPI, macOS Keychain, the Linux secret store).
 * Electron 46 removes these calls: {@link AsyncSecretStore}.
 */
export interface SecretStore {
    isEncryptionAvailable(): boolean;
    encryptString(plainText: string): Buffer;
    decryptString(encrypted: Buffer): string;
}

/**
 * The key as it was kept before {@link openInstallKey}: one file, no change of the key. For an app that has not moved to
 * openInstallKey yet; undefined means the shipped key is used.
 *
 * @deprecated uses the synchronous safeStorage calls, which Electron 46 removes
 */
export function installKey(file: string, store: SecretStore): string | undefined {
    try {
        if (!store.isEncryptionAvailable()) {
            return undefined;
        }

        if (existsSync(file)) {
            return store.decryptString(readFileSync(file));
        }

        const key = 'base64:' + randomBytes(32).toString('base64');
        writeFileSync(file, store.encryptString(key));

        return key;
    } catch (error) {
        console.error('Install key: could not read or create it; the shipped app key is used', error);

        return undefined;
    }
}
