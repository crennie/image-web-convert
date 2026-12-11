import { lstat, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** Hold the local volume's writer lock for this API process, including drain.
 * SQLite is built into Node. Its transaction only takes a filesystem lock;
 * session data stays in the existing files and the kernel releases ownership
 * on process death. Keep the lock file in place so all owners use one inode. */
export async function ownStorageForProcess(root: string): Promise<void> {
    await mkdir(root, { recursive: true, mode: 0o700 });
    if (!(await lstat(root)).isDirectory())
        throw new Error('Upload root must be a directory');
    const file = path.join(root, '.api-owner.sqlite');
    try {
        await writeFile(file, '', { flag: 'wx', mode: 0o600 });
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const stat = await lstat(file);
    if (!stat.isFile() || stat.nlink !== 1)
        throw new Error('Invalid storage ownership file');

    const db = new DatabaseSync(file, { timeout: 0 });
    try {
        // No application data needs a rollback journal, even after abrupt exit.
        // The exclusive transaction still uses an OS lock on the database file.
        db.exec('PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE');
    } catch (error) {
        db.close();
        if ((error as { errcode?: number }).errcode === 5) {
            // SQLITE_BUSY. Expose only a stable error classification to logs.
            throw Object.assign(
                new Error('Upload storage already has an owner'),
                {
                    code: 'EBUSY',
                },
            );
        }
        throw error;
    }
    process.once('exit', () => db.close());
}
