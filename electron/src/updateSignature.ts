import { createHash, createPublicKey, verify } from 'crypto';
import { readFileSync } from 'fs';

/**
 * Sylloo: our own check of every update (audit SEC-3). The installers are signed with a self-signed certificate that
 * Windows does not trust, so electron-updater's signature check was turned off and anyone controlling the releases
 * repo could ship an update. Now each release's latest.yml carries `syllooSignature`, an Ed25519 signature (made by
 * `php artisan release:sign-update` with a key that never leaves the release PC) over the version and the installer's
 * SHA-512, and the downloaded installer must match it before it can be installed.
 *
 * The public key is the app's own (each app keeps it in its own source, written by `php artisan release:update-key`);
 * while it is empty updates are not checked, unless the app requires a key (UpdateCheckOptions.requireKey).
 *
 * A key only for updates: the same key also signs the remote config (`pos-config.json`), a file made far more often. An
 * app that has a second public key (`updateOnlyKey`) accepts only releases whose latest.yml also carries
 * `syllooUpdateSignature`, made with that second key. A release keeps `syllooSignature` for the installed apps that know
 * only the first key.
 */

// DER header of an Ed25519 public key (SubjectPublicKeyInfo) in front of its 32 raw bytes.
const ed25519SpkiPrefix = Buffer.from('302a300506032b6570032100', 'hex');

export interface SignedUpdateInfo {
    version?: string;
    syllooSignature?: string;
    /** The same message signed with the key that only signs updates. */
    syllooUpdateSignature?: string;
}

export interface UpdateCheckOptions {
    /** Refuse every update while no public key is built in (an installed app), instead of not checking. */
    requireKey?: boolean;
    /** The public key that only signs updates; once set, `syllooSignature` alone is no longer enough. */
    updateOnlyKey?: string;
}

/**
 * What the signature covers: the version and the installer's SHA-512 (base64, as in latest.yml).
 */
export function signedMessage(version: string, sha512: string): string {
    return `${version}|${sha512}`;
}

export function fileSha512(file: string): string {
    return createHash('sha512').update(readFileSync(file)).digest('base64');
}

/**
 * Null when the installer may be installed, otherwise why not (electron-updater then discards the download).
 */
export function verifyInstaller(file: string, info: SignedUpdateInfo | null, publicKey: string, options: UpdateCheckOptions = {}): string | null {
    const key = options.updateOnlyKey || publicKey;

    if (!key) {
        return options.requireKey ? 'No update key is built into this app.' : null;
    }

    const signature = options.updateOnlyKey ? info?.syllooUpdateSignature : info?.syllooSignature;

    if (!info?.version || !signature) {
        return 'The update is not signed by Sylloo.';
    }

    try {
        const verifyKey = createPublicKey({
            key: Buffer.concat([ed25519SpkiPrefix, Buffer.from(key, 'base64')]),
            format: 'der',
            type: 'spki',
        });
        const message = Buffer.from(signedMessage(info.version, fileSha512(file)));

        return verify(null, message, verifyKey, Buffer.from(signature, 'base64')) ? null : 'The update signature does not match the downloaded file.';
    } catch (error) {
        return `The update signature could not be checked: ${error}`;
    }
}

/** The part of electron-updater's autoUpdater used here. */
export interface CheckedUpdater {
    addListener(event: 'update-available', listener: (info: never) => void): unknown;
}

/** electron-updater's Windows updater as it is, beyond its public types. */
interface WindowsUpdater {
    verifySignature: (file: string) => Promise<string | null>;
    install?: (isSilent?: boolean, isForceRunAfter?: boolean) => boolean;
    installerPath?: string | null;
    emit?: (event: 'error', error: Error, message: string) => unknown;
}

/**
 * Makes electron-updater check our signature on every downloaded Windows installer (after its SHA-512) and discard it
 * when the check fails. Its own check needs a certificate Windows trusts; ours needs the Sylloo signature instead.
 * Checked again right before the installer runs (now, or when the app quits): an installer downloaded by an earlier
 * launch is taken from the cache folder without the first check, and any program of this Windows user can change a file
 * that waits there.
 * Call once, where the app sets up its autoUpdater, with the app's own public key.
 */
export function checkUpdateSignatures(updater: CheckedUpdater, publicKey: string, platform: string = process.platform, options: UpdateCheckOptions = {}): void {
    // The latest.yml of the update being downloaded, with our signature.
    let pendingUpdateInfo: SignedUpdateInfo | null = null;

    updater.addListener('update-available', (info: SignedUpdateInfo) => {
        pendingUpdateInfo = info;
    });

    if (platform !== 'win32' || !('verifySignature' in updater)) {
        return;
    }

    const windows = updater as unknown as WindowsUpdater;

    const check = (file: string): string | null => {
        const problem = verifyInstaller(file, pendingUpdateInfo, publicKey, options);

        if (problem) {
            console.error('Update refused:', problem);
        }

        return problem;
    };

    windows.verifySignature = async (file: string) => check(file);

    if (typeof windows.install !== 'function') {
        return;
    }

    const install = windows.install.bind(updater);

    windows.install = (isSilent?: boolean, isForceRunAfter?: boolean) => {
        const file = windows.installerPath;
        const problem = file ? check(file) : null;

        if (problem) {
            windows.emit?.('error', new Error(problem), problem);

            return false;
        }

        // Without a downloaded file electron-updater itself says so.
        return install(isSilent, isForceRunAfter);
    };
}
