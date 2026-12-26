import { mkdtempSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AsyncSecretStore, installKey, openInstallKey, SecretStore } from '@desktop-base/installKey';

const OLD_KEY = 'base64:' + Buffer.alloc(32, 7).toString('base64');
const APP_KEY = /^base64:[A-Za-z0-9+/]{43}=$/;

const encrypt = (text: string) => Buffer.from('enc:' + [...text].reverse().join(''));

/** A stand-in for safeStorage that "encrypts" by reversing the text; it opens nothing else. */
function secretStore(overrides: Partial<AsyncSecretStore> = {}): AsyncSecretStore {
    return {
        isAsyncEncryptionAvailable: async () => true,
        encryptStringAsync: async (text) => encrypt(text),
        decryptStringAsync: async (encrypted) => {
            const text = encrypted.toString();

            if (!text.startsWith('enc:')) {
                throw new Error('Error while decrypting the ciphertext provided');
            }

            return { result: [...text.slice(4)].reverse().join(''), shouldReEncrypt: false };
        },
        ...overrides,
    };
}

describe('openInstallKey', () => {
    let folder: string;
    let file: string;
    let oldFile: string;
    let errors: ReturnType<typeof vi.spyOn>;

    const open = (store = secretStore()) => openInstallKey(file, oldFile, store);
    const logged = () => JSON.stringify(errors.mock.calls);

    beforeEach(() => {
        folder = mkdtempSync(join(tmpdir(), 'install-key-'));
        file = join(folder, 'install-key-2.dat');
        oldFile = join(folder, 'install-key.dat');
        errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    });

    afterEach(() => {
        errors.mockRestore();
        rmSync(folder, { recursive: true, force: true });
    });

    it('makes a random Laravel key on the first launch and keeps it only encrypted', async () => {
        const install = await open();

        expect(install.key).toMatch(APP_KEY);
        expect(install).toMatchObject({ olderKeys: [], finished: false });
        expect(readFileSync(file).toString()).not.toContain(install.key!.slice(7));
    });

    it('gives the same key on every later launch, finished once', async () => {
        const first = await open();
        const second = await open();

        expect(second).toMatchObject({ key: first.key, finished: false });
        expect(await second.finish()).toBe(true);
        expect(await open()).toMatchObject({ key: first.key, olderKeys: [], finished: true });
    });

    it('makes a new key next to the one of an earlier version, and drops that one only when finished', async () => {
        writeFileSync(oldFile, encrypt(OLD_KEY));

        const install = await open();
        expect(install.key).not.toBe(OLD_KEY);
        expect(install).toMatchObject({ olderKeys: [OLD_KEY], finished: false });

        // The power went before it was finished
        expect(await open()).toMatchObject({ key: install.key, olderKeys: [OLD_KEY], finished: false });

        expect(await install.finish()).toBe(true);
        expect(existsSync(oldFile)).toBe(false);
        expect(await open()).toMatchObject({ key: install.key, olderKeys: [], finished: true });
    });

    it('goes on when the power went between the finished key and the removal of the old one', async () => {
        const { key, finish } = await open();
        await finish();
        writeFileSync(oldFile, encrypt(OLD_KEY));

        expect(await open()).toMatchObject({ key, olderKeys: [OLD_KEY], finished: false });
    });

    it('leaves a half written new key aside', async () => {
        writeFileSync(oldFile, encrypt(OLD_KEY));
        writeFileSync(`${file}.new`, 'enc:half');

        expect(await open()).toMatchObject({ olderKeys: [OLD_KEY], finished: false });
    });

    it('uses the older key when the new one can not be saved', async () => {
        writeFileSync(oldFile, encrypt(OLD_KEY));
        const install = await open(secretStore({ encryptStringAsync: () => Promise.reject(new Error('disk full')) }));

        expect(install).toMatchObject({ key: OLD_KEY, finished: false });
        expect(await install.finish()).toBe(false);
        expect(existsSync(oldFile)).toBe(true);
        expect((await open()).olderKeys).toEqual([OLD_KEY]);
    });

    it('keeps both keys when the end can not be saved', async () => {
        writeFileSync(oldFile, encrypt(OLD_KEY));
        const install = await open();
        // A folder of that name: the file can not be written
        mkdirSync(`${file}.new`);

        expect(await install.finish()).toBe(false);
        expect(await open()).toMatchObject({ key: install.key, olderKeys: [OLD_KEY], finished: false });
    });

    it('gives no key without safeStorage, and later still accepts what was written then', async () => {
        const { key, finish } = await open();
        await finish();

        const unprotected = await open(secretStore({ isAsyncEncryptionAvailable: async () => false }));
        expect(unprotected).toMatchObject({ key: undefined, olderKeys: [], finished: false });
        expect(await unprotected.finish()).toBe(false);

        const back = await open();
        expect(back).toMatchObject({ key, finished: false });
        await back.finish();
        expect((await open()).finished).toBe(true);
    });

    it('never replaces a key file it can not open', async () => {
        writeFileSync(file, 'of another Windows user');

        expect((await open()).key).toBeUndefined();
        expect(readFileSync(file).toString()).toBe('of another Windows user');
    });

    it('is not held back by an old key that does not open, and keeps that file', async () => {
        writeFileSync(oldFile, 'of another Windows user');
        const install = await open();

        expect(install).toMatchObject({ olderKeys: [], finished: false });
        expect(await install.finish()).toBe(true);
        expect((await open()).finished).toBe(true);
        expect(existsSync(oldFile)).toBe(true);

        // It opens again: what is still encrypted with it is taken over
        writeFileSync(oldFile, encrypt(OLD_KEY));
        expect(await open()).toMatchObject({ key: install.key, olderKeys: [OLD_KEY], finished: false });
    });

    it('protects the file again when the system asks for it', async () => {
        const { key } = await open();
        const encryptStringAsync = vi.fn(async (text: string) => encrypt(text));
        const base = secretStore();
        const decryptStringAsync = async (buffer: Buffer) => ({ ...(await base.decryptStringAsync(buffer)), shouldReEncrypt: true });

        expect((await open(secretStore({ encryptStringAsync, decryptStringAsync }))).key).toBe(key);
        expect(encryptStringAsync).toHaveBeenCalledOnce();
    });

    it('never logs a key, not even that of a damaged file', async () => {
        writeFileSync(file, encrypt(OLD_KEY));

        expect((await open()).key).toBeUndefined();
        expect(errors).toHaveBeenCalled();
        expect(logged()).not.toContain(OLD_KEY.slice(7, 20));
    });
});

// Still used by an app that has not moved to openInstallKey
describe('installKey', () => {
    const store = (available = true): SecretStore => ({
        isEncryptionAvailable: () => available,
        encryptString: encrypt,
        decryptString: (encrypted) => [...encrypted.toString().slice(4)].reverse().join(''),
    });

    it('keeps one key, and gives none without safeStorage', () => {
        const folder = mkdtempSync(join(tmpdir(), 'install-key-'));
        const file = join(folder, 'install-key.dat');

        expect(installKey(file, store(false))).toBeUndefined();
        expect(existsSync(file)).toBe(false);

        const key = installKey(file, store());
        expect(key).toMatch(APP_KEY);
        expect(readFileSync(file).toString()).not.toContain(key!.slice(7));
        expect(installKey(file, store())).toBe(key);

        rmSync(folder, { recursive: true, force: true });
    });
});
