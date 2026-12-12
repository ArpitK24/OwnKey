import { open, rename, unlink } from 'fs/promises';
import { randomBytes } from 'crypto';

// Install only complete, flushed files. A failed write leaves the previous file intact.
export async function replaceFile(path: string, data: string): Promise<void> {
    const temp = path + '.' + randomBytes(12).toString('hex') + '.tmp';
    const file = await open(temp, 'wx', 0o600);
    try {
        try {
            await file.writeFile(data, 'utf8');
            await file.sync();
        } finally {
            await file.close();
        }
        await rename(temp, path);
    } catch (error) {
        await unlink(temp).catch(() => undefined);
        throw error;
    }
}
