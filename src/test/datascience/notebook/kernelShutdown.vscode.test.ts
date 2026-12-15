// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { spawnSync } from 'child_process';
import { assert } from 'chai';
import dedent from 'dedent';
import { IKernel, IKernelProvider } from '../../../kernels/types';
import { getTextOutputValues } from '../../../kernels/execution/helpers';
import { getOSType, OSType } from '../../../platform/common/utils/platform';
import { sleep } from '../../common.node';
import { IS_NON_RAW_NATIVE_TEST, IS_REMOTE_NATIVE_TEST } from '../../constants.node';
import { initialize } from '../../initialize.node';
import { closeNotebooksAndCleanUpAfterTests, getDefaultKernelConnection } from './helper.node';
import { TestNotebookDocument, createKernelController } from './executionHelper';

type KernelProcessIdentity = { pid: number; connectionFile: string };

function isProcessAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (ex) {
        if ((ex as NodeJS.ErrnoException).code === 'ESRCH') {
            return false;
        }
        throw ex;
    }
}

async function waitForProcessExit(pid: number) {
    const deadline = Date.now() + 15_000;
    while (isProcessAlive(pid)) {
        assert.isBelow(Date.now(), deadline, `Kernel process ${pid} still exists after 15s`);
        await sleep(100);
    }
}

function forceKillIfOwned({ pid, connectionFile }: KernelProcessIdentity) {
    if (!isProcessAlive(pid)) {
        return;
    }
    const result = spawnSync('ps', ['-ww', '-p', `${pid}`, '-o', 'stat=', '-o', 'args='], {
        encoding: 'utf8',
        timeout: 5_000
    });
    if (result.error) {
        throw new Error(`Could not inspect kernel process ${pid}: ${result.error.message}`);
    }
    if (result.status !== 0) {
        if (result.status === 1 && !result.stderr.trim() && !isProcessAlive(pid)) {
            return;
        }
        throw new Error(`ps failed for kernel process ${pid} (exit ${result.status}, signal ${result.signal})`);
    }
    if (/^\s*Z/.test(result.stdout)) {
        return;
    }
    const matches = [...result.stdout.matchAll(/(?:^|\/)(kernel-v3[0-9a-f]{40}\.json)(?=$|[\s"'])/g)];
    if (matches.length !== 1 || matches[0][1] !== connectionFile) {
        if (!isProcessAlive(pid)) {
            return;
        }
        throw new Error(`Refusing to signal process ${pid}: kernel identity changed or is unavailable`);
    }
    try {
        process.kill(pid, 'SIGKILL');
    } catch (ex) {
        if ((ex as NodeJS.ErrnoException).code !== 'ESRCH') {
            throw ex;
        }
    }
}

/* eslint-disable no-invalid-this */
suite('Kernel Process Shutdown @kernelCore', function () {
    this.timeout(120_000);
    this.retries(0);
    let kernelProvider: IKernelProvider;
    let kernel: IKernel | undefined;
    const processes: KernelProcessIdentity[] = [];

    suiteSetup(async function () {
        if (IS_REMOTE_NATIVE_TEST() || IS_NON_RAW_NATIVE_TEST() || getOSType() === OSType.Windows) {
            return this.skip();
        }
        const api = await initialize();
        kernelProvider = api.serviceContainer.get<IKernelProvider>(IKernelProvider);
    });

    teardown(async () => {
        try {
            await kernel?.dispose();
        } finally {
            try {
                const results = await Promise.allSettled(
                    processes.splice(0).map(async (identity) => forceKillIfOwned(identity))
                );
                const failure = results.find((result) => result.status === 'rejected');
                if (failure?.status === 'rejected') {
                    throw failure.reason;
                }
            } finally {
                kernel = undefined;
                await closeNotebooksAndCleanUpAfterTests();
            }
        }
    });

    async function runCell(activeKernel: IKernel, notebook: TestNotebookDocument, code: string): Promise<string> {
        const cell = await notebook.appendCodeCell(code);
        await kernelProvider.getKernelExecution(activeKernel).executeCell(cell);
        assert.isTrue(cell.executionSummary?.success, 'Kernel cell did not complete successfully');
        return getTextOutputValues(cell).trim();
    }

    async function recordKernelProcess(activeKernel: IKernel, notebook: TestNotebookDocument) {
        const output = await runCell(
            activeKernel,
            notebook,
            dedent`
                import os, re, sys
                files = re.findall(r"kernel-v3[0-9a-f]{40}[.]json", " ".join(sys.argv))
                if len(files) != 1:
                    raise RuntimeError("Cannot identify the raw kernel process")
                print(f"KERNEL_ID={os.getpid()}:{files[0]}", flush=True)
            `
        );
        const match = /^KERNEL_ID=(\d+):(kernel-v3[0-9a-f]{40}\.json)$/m.exec(output);
        if (!match) {
            throw new Error('Kernel process identity was not returned by the cell');
        }
        const pid = Number(match[1]);
        assert.isTrue(Number.isSafeInteger(pid) && pid > 0, 'Kernel process PID must be positive');
        const identity = { pid, connectionFile: match[2] };
        processes.push(identity);
        assert.isTrue(isProcessAlive(pid), `Kernel process ${pid} was not running`);
        return identity;
    }

    async function startTermResistantKernel() {
        const notebook = new TestNotebookDocument();
        const metadata = await getDefaultKernelConnection();
        const activeKernel = kernelProvider.getOrCreate(notebook, {
            metadata,
            resourceUri: notebook.uri,
            controller: createKernelController()
        });
        kernel = activeKernel;
        await activeKernel.start();
        assert.strictEqual(activeKernel.session?.kind, 'localRaw', 'Expected a local raw kernel session');
        const identity = await recordKernelProcess(activeKernel, notebook);
        const ready = await runCell(
            activeKernel,
            notebook,
            dedent`
                import os, signal, sys
                if os.getpid() != ${identity.pid} or "${identity.connectionFile}" not in " ".join(sys.argv):
                    raise RuntimeError("Kernel process changed before installing the handler")
                signal.signal(signal.SIGTERM, lambda *_: None)
                print(f"TERM_HANDLER_READY={os.getpid()}", flush=True)
            `
        );
        assert.strictEqual(ready, `TERM_HANDLER_READY=${identity.pid}`);
        assert.isTrue(isProcessAlive(identity.pid), `Kernel process ${identity.pid} was not running after readiness`);
        return { kernel: activeKernel, notebook, identity };
    }

    test('Disposing a kernel terminates its SIGTERM-resistant process', async () => {
        const { kernel: activeKernel, identity } = await startTermResistantKernel();
        await activeKernel.dispose();
        await waitForProcessExit(identity.pid);
    });

    test('Restart terminates the old process without affecting the replacement', async () => {
        const { kernel: activeKernel, notebook, identity: oldProcess } = await startTermResistantKernel();
        await activeKernel.restart();
        assert.strictEqual(activeKernel.session?.kind, 'localRaw', 'Expected a local raw replacement session');
        const replacement = await recordKernelProcess(activeKernel, notebook);
        assert.notStrictEqual(replacement.pid, oldProcess.pid, 'Restart should launch a different kernel process');
        await waitForProcessExit(oldProcess.pid);

        const output = await runCell(
            activeKernel,
            notebook,
            dedent`
                import os
                print(f"REPLACEMENT={os.getpid()}:{6 * 7}", flush=True)
            `
        );
        assert.strictEqual(output, `REPLACEMENT=${replacement.pid}:42`);
    });
});
