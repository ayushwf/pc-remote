import { beforeEach, describe, expect, it, vi } from 'vitest';

const execFile = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ execFile }));

const { createExec, createProcessRunner, describeInvocation } = await import('../src/core/runner.ts');
const { silentLogger } = await import('../src/core/logger.ts');

type Callback = (error: Error | null, stdout: string, stderr: string) => void;

beforeEach(() => {
  execFile.mockReset();
  execFile.mockImplementation((_file: string, _args: string[], _options: unknown, callback: Callback) => {
    callback(null, 'ok', '');
  });
});

describe('process runner', () => {
  it('uses execFile with an argument array and no shell', async () => {
    const runner = createProcessRunner({ PATH: '/usr/bin' });
    await expect(runner.run('/usr/bin/pmset', ['sleepnow'], { env: { EXTRA: '1' }, timeoutMs: 5000 })).resolves.toEqual({
      stdout: 'ok',
      stderr: '',
    });
    expect(execFile).toHaveBeenCalledTimes(1);
    const [file, args, options] = execFile.mock.calls[0] as [string, string[], Record<string, unknown>];
    expect(file).toBe('/usr/bin/pmset');
    expect(args).toEqual(['sleepnow']);
    expect(options).toMatchObject({
      shell: false,
      windowsHide: true,
      timeout: 5000,
      env: { PATH: '/usr/bin', EXTRA: '1' },
    });
  });

  it('attaches stdout/stderr to failures', async () => {
    execFile.mockImplementation((_f: string, _a: string[], _o: unknown, callback: Callback) => {
      callback(Object.assign(new Error('failed'), { code: 2 }), '', 'boom');
    });
    await expect(createProcessRunner().run('x', [])).rejects.toMatchObject({ code: 2, stderr: 'boom' });
  });
});

describe('dry-run exec layer', () => {
  it('logs side effects instead of running them, but still runs read-only probes', async () => {
    const runner = createProcessRunner();
    const skipped: string[] = [];
    const exec = createExec({ runner, dryRun: true, logger: silentLogger, onDryRun: (d) => skipped.push(d) });

    await exec({ file: 'C:\\Windows\\System32\\shutdown.exe', args: ['/s', '/t', '0'], sideEffect: true });
    expect(execFile).not.toHaveBeenCalled();
    expect(skipped).toEqual(['C:\\Windows\\System32\\shutdown.exe /s /t 0']);

    await exec({ file: '/usr/bin/pmset', args: ['-g', 'batt'], sideEffect: false });
    expect(execFile).toHaveBeenCalledTimes(1);
  });

  it('describes long encoded arguments briefly', () => {
    const text = describeInvocation({ file: 'powershell.exe', args: ['-EncodedCommand', 'A'.repeat(500)], env: { OP: 'up' }, sideEffect: true });
    expect(text).toBe(`powershell.exe -EncodedCommand ${'A'.repeat(24)}…(500 chars) [env: OP=up]`);
  });
});
