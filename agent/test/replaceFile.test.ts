/** Saving files on Windows: a rename that antivirus briefly blocks is retried, other errors are not. */
import type * as fsPromises from 'node:fs/promises';
import { rename } from 'node:fs/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { replaceFile } from '../src/main/replaceFile.ts';

vi.mock('node:fs/promises', async (importOriginal) => ({ ...(await importOriginal<typeof fsPromises>()), rename: vi.fn() }));

const renameMock = vi.mocked(rename);
const failure = (code: string) => Object.assign(new Error(`${code}: rename failed`), { code });

afterEach(() => {
  renameMock.mockReset();
});

describe('replaceFile', () => {
  it('retries while the new file is briefly locked (EPERM, EBUSY, EACCES), then succeeds', async () => {
    renameMock.mockRejectedValueOnce(failure('EPERM')).mockRejectedValueOnce(failure('EBUSY')).mockRejectedValueOnce(failure('EACCES')).mockResolvedValueOnce();
    await replaceFile('a.tmp', 'a');
    expect(renameMock).toHaveBeenCalledTimes(4);
    expect(renameMock).toHaveBeenLastCalledWith('a.tmp', 'a');
  });

  it('gives up after its retries, and at once on other errors', async () => {
    renameMock.mockRejectedValue(failure('EPERM'));
    await expect(replaceFile('a.tmp', 'a', 2)).rejects.toMatchObject({ code: 'EPERM' });
    expect(renameMock).toHaveBeenCalledTimes(3);

    renameMock.mockReset();
    renameMock.mockRejectedValue(failure('ENOSPC'));
    await expect(replaceFile('a.tmp', 'a')).rejects.toMatchObject({ code: 'ENOSPC' });
    expect(renameMock).toHaveBeenCalledTimes(1);
  });
});
