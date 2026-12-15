// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/* eslint-disable @typescript-eslint/no-explicit-any */

import * as os from 'os';
import { assert } from 'chai';
import * as path from '../../../platform/vscode-path/path';
import * as sinon from 'sinon';
import { anything, instance, mock, when, verify, capture } from 'ts-mockito';
import { KernelProcess, TcpPortUsage } from './kernelProcess.node';
import * as posixTermination from './posixKernelProcessTermination.node';
import {
    IProcessService,
    IProcessServiceFactory,
    ObservableExecutionResult,
    Output
} from '../../../platform/common/process/types.node';
import { IKernelConnection } from '../types';
import { IJupyterKernelSpec, LocalKernelSpecConnectionMetadata, PythonKernelConnectionMetadata } from '../../types';
import { IFileSystemNode } from '../../../platform/common/platform/types.node';
import { IPythonExtensionChecker } from '../../../platform/api/types';
import { KernelEnvironmentVariablesService } from './kernelEnvVarsService.node';
import {
    Experiments,
    IDisposable,
    IExperimentService,
    IJupyterSettings,
    IOutputChannel
} from '../../../platform/common/types';
import { CancellationTokenSource, Uri } from 'vscode';
import { dispose } from '../../../platform/common/utils/lifecycle';
import { noop } from '../../../test/core';
import { ChildProcess, execFile, spawn } from 'child_process';
import { randomBytes } from 'crypto';
import { once } from 'events';
import { createServer, Socket } from 'net';
import { env, execPath } from 'process';
import { createInterface } from 'readline';
import { EventEmitter } from 'stream';
import { promisify } from 'util';
import { PythonKernelInterruptDaemon } from '../finder/pythonKernelInterruptDaemon.node';
import { JupyterPaths } from '../finder/jupyterPaths.node';
import { waitForCondition } from '../../../test/common.node';
import { IS_REMOTE_NATIVE_TEST } from '../../../test/constants';
import { logger } from '../../../platform/logging';
import { IPlatformService } from '../../../platform/common/platform/types';
import { IPythonExecutionFactory, IPythonExecutionService } from '../../../platform/interpreter/types.node';
import { createObservable, ProcessService } from '../../../platform/common/process/proc.node';
import { ServiceContainer } from '../../../platform/ioc/container';
import { IServiceContainer } from '../../../platform/ioc/types';
import { disposeAsync } from '../../../platform/common/utils';
import { raceTimeoutError } from '../../../platform/common/utils/async';

suite('Kernel Process', () => {
    ['watiForPortsToBeUsed experiments disabled', 'watiForPortsToBeUsed experiments enabled'].forEach(
        (experimentMsg) => {
            suite(experimentMsg, () => {
                let kernelProcess: KernelProcess;
                let processServiceFactory: IProcessServiceFactory;
                const connection: IKernelConnection = {
                    control_port: 1,
                    hb_port: 2,
                    iopub_port: 3,
                    ip: '1.2.3',
                    key: 'some key',
                    shell_port: 4,
                    signature_scheme: 'hmac-sha256',
                    stdin_port: 5,
                    transport: 'tcp'
                };
                let experiment: IExperimentService;
                let connectionMetadata: LocalKernelSpecConnectionMetadata | PythonKernelConnectionMetadata;
                let fs: IFileSystemNode;
                let extensionChecker: IPythonExtensionChecker;
                let kernelEnvVarsService: KernelEnvironmentVariablesService;
                let pythonExecFactory: IPythonExecutionFactory;
                let outputChannel: IOutputChannel | undefined;
                let jupyterSettings: IJupyterSettings;
                let token: CancellationTokenSource;
                let processService: IProcessService;
                let pythonProcess: IPythonExecutionService;
                let disposables: IDisposable[] = [];
                let observableOutput: ReturnType<typeof createObservable<Output<string>>>;
                let daemon: PythonKernelInterruptDaemon;
                let proc: ChildProcess;
                let jupyterPaths: JupyterPaths;
                let platform: IPlatformService;
                const jupyterRuntimeDir = Uri.file(path.join('hello', 'jupyter', 'runtime'));
                setup(() => {
                    experiment = mock<IExperimentService>();
                    when(experiment.inExperiment(Experiments.DoNotWaitForZmqPortsToBeUsed)).thenReturn(
                        experimentMsg.includes('enabled')
                    );
                    const serviceContainer = mock<ServiceContainer>();
                    when(serviceContainer.get<IExperimentService>(IExperimentService)).thenReturn(instance(experiment));
                    sinon.stub(ServiceContainer, 'instance').get(() => instance(serviceContainer));

                    token = new CancellationTokenSource();
                    disposables.push(token);
                    processService = mock<IProcessService>();
                    processServiceFactory = mock<IProcessServiceFactory>();
                    connectionMetadata = mock<LocalKernelSpecConnectionMetadata | PythonKernelConnectionMetadata>();
                    fs = mock<IFileSystemNode>();
                    extensionChecker = mock<IPythonExtensionChecker>();
                    kernelEnvVarsService = mock<KernelEnvironmentVariablesService>();
                    pythonExecFactory = mock<IPythonExecutionFactory>();
                    outputChannel = mock<IOutputChannel | undefined>();
                    jupyterSettings = mock<IJupyterSettings>();
                    pythonProcess = mock<IPythonExecutionService>();
                    (instance(processService) as any).then = undefined;
                    observableOutput = createObservable<Output<string>>();
                    disposables.push(observableOutput);
                    proc = mock<ChildProcess>();
                    daemon = mock<PythonKernelInterruptDaemon>();
                    const eventEmitter = new EventEmitter();
                    disposables.push({
                        dispose: () => {
                            eventEmitter.removeAllListeners();
                        }
                    });
                    jupyterPaths = mock<JupyterPaths>();
                    when(proc.on).thenReturn(noop as any);
                    when(proc.stdout).thenReturn(eventEmitter as any);
                    when(proc.stderr).thenReturn(eventEmitter as any);
                    when(processServiceFactory.create(anything())).thenResolve(instance(processService));
                    when(processServiceFactory.create(anything(), anything())).thenResolve(instance(processService));
                    when(
                        kernelEnvVarsService.getEnvironmentVariables(anything(), anything(), anything())
                    ).thenResolve();
                    when(
                        kernelEnvVarsService.getEnvironmentVariables(anything(), anything(), anything(), anything())
                    ).thenResolve();
                    when(processService.execObservable(anything(), anything(), anything())).thenReturn({
                        dispose: noop,
                        out: observableOutput,
                        proc: instance(proc)
                    });
                    when(pythonProcess.execObservable(anything(), anything())).thenReturn({
                        dispose: noop,
                        out: observableOutput,
                        proc: instance(proc)
                    });
                    const interrupter = {
                        handle: 1,
                        dispose: noop,
                        interrupt: () => Promise.resolve()
                    };
                    when(daemon.createInterrupter(anything(), anything())).thenResolve(interrupter);
                    (instance(processService) as any).then = undefined;
                    (instance(pythonProcess) as any).then = undefined;
                    when(pythonExecFactory.createActivatedEnvironment(anything())).thenResolve(instance(pythonProcess));
                    (instance(daemon) as any).then = undefined;
                    sinon.stub(TcpPortUsage, 'waitUntilUsed').callsFake(() => Promise.resolve());
                    when(jupyterPaths.getRuntimeDir()).thenResolve(jupyterRuntimeDir);
                    platform = mock<IPlatformService>();
                    when(platform.isWindows).thenReturn(false);
                    kernelProcess = new KernelProcess(
                        instance(processServiceFactory),
                        connection,
                        instance(connectionMetadata),
                        instance(fs),
                        undefined,
                        instance(extensionChecker),
                        instance(kernelEnvVarsService),
                        instance(pythonExecFactory),
                        instance(outputChannel),
                        instance(jupyterSettings),
                        instance(jupyterPaths),
                        instance(daemon),
                        instance(platform)
                    );
                });
                teardown(() => {
                    sinon.restore();
                    disposables = dispose(disposables);
                });
                suite('termination', () => {
                    let child: ChildProcess;
                    let kill: sinon.SinonStub;
                    let track: sinon.SinonStub;
                    setup(() => {
                        child = Object.assign(new ChildProcess(), { pid: 12345 });
                        kill = sinon.stub(child, 'kill').callsFake(() => {
                            Object.assign(child, { killed: true });
                            return true;
                        });
                        sinon.stub(ProcessService, 'isAlive').returns(false);
                        track = sinon.stub(posixTermination, 'trackKernelProcessForHostExit');
                        when(connectionMetadata.kind).thenReturn('startUsingLocalKernelSpec');
                        when(connectionMetadata.kernelSpec).thenReturn({
                            argv: ['node', '-f', '{connection_file}'],
                            display_name: 'Test',
                            name: 'test',
                            executable: 'node'
                        });
                        when(processService.execObservable(anything(), anything(), anything())).thenReturn({
                            dispose: noop,
                            out: observableOutput,
                            proc: child
                        });
                        when(fs.delete(anything())).thenResolve();
                    });
                    teardown(() => {
                        if (child.exitCode === null && child.signalCode === null) {
                            Object.assign(child, { exitCode: 0 });
                            child.emit('exit', 0, null);
                        }
                        kernelProcess.dispose();
                    });

                    test('escalates once, 2 seconds after root SIGTERM, even when killed is true', async () => {
                        await kernelProcess.launch('', 0, token.token);
                        sinon.assert.calledOnceWithExactly(track, child);
                        const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
                        const disposal = disposeAsync(kernelProcess);
                        kernelProcess.dispose();
                        clock.tick(500);
                        sinon.assert.notCalled(kill);
                        await clock.tickAsync(0);
                        await disposal;

                        assert.deepStrictEqual(kill.args, [[]]);
                        assert.isTrue(child.killed);
                        await clock.tickAsync(1_999);
                        assert.deepStrictEqual(kill.args, [[]]);
                        await clock.tickAsync(1);
                        assert.deepStrictEqual(kill.args, [[], ['SIGKILL']]);
                    });

                    [
                        { description: 'code', code: 0, signal: null },
                        { description: 'signal', code: null, signal: 'SIGTERM' as NodeJS.Signals }
                    ].forEach(({ description, code, signal }) => {
                        test(`a cooperative ${description} exit cancels escalation`, async () => {
                            await kernelProcess.launch('', 0, token.token);
                            const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
                            const timersBefore = clock.countTimers();
                            const exitListenersBefore = child.listenerCount('exit');
                            const disposal = disposeAsync(kernelProcess);
                            await clock.tickAsync(0);
                            await disposal;

                            assert.deepStrictEqual(kill.args, [[]]);
                            assert.strictEqual(clock.countTimers(), timersBefore + 1);
                            assert.strictEqual(child.listenerCount('exit'), exitListenersBefore + 1);
                            Object.assign(child, { exitCode: code, signalCode: signal });
                            child.emit('exit', code, signal);
                            assert.strictEqual(clock.countTimers(), timersBefore);
                            assert.strictEqual(child.listenerCount('exit'), exitListenersBefore);
                            await clock.tickAsync(3_000);
                            assert.deepStrictEqual(kill.args, [[]]);
                        });
                    });

                    test('does not track or escalate a valid child on Windows', async () => {
                        when(platform.isWindows).thenReturn(true);
                        const escalate = sinon.spy(posixTermination, 'escalateKernelTermination');
                        await kernelProcess.launch('', 0, token.token);
                        await disposeAsync(kernelProcess);

                        assert.deepStrictEqual(kill.args, [[]]);
                        sinon.assert.notCalled(track);
                        sinon.assert.notCalled(escalate);
                    });
                });
                test('Ensure kernelspec json file is created & the temp file disposed (to prevent file handle being left open)', async () => {
                    const kernelSpec: IJupyterKernelSpec = {
                        argv: ['dotnet', 'csharp', '{connection_file}'],
                        display_name: 'C# .NET',
                        name: 'csharp',
                        executable: 'dotnet'
                    };
                    when(connectionMetadata.kind).thenReturn('startUsingLocalKernelSpec');
                    when(connectionMetadata.kernelSpec).thenReturn(kernelSpec);

                    await kernelProcess.launch('', 0, token.token);

                    verify(fs.writeFile(anything(), anything())).atLeast(1);
                    const kernelJson = capture(fs.writeFile).first()[0];
                    assert.ok(kernelJson.fsPath.startsWith(jupyterRuntimeDir.fsPath));
                });
                test('Ensure kernelspec json file is created with the connection info in it', async () => {
                    const kernelSpec: IJupyterKernelSpec = {
                        argv: ['dotnet', 'csharp', '{connection_file}'],
                        display_name: 'C# .NET',
                        name: 'csharp',
                        executable: 'dotnet'
                    };
                    when(connectionMetadata.kind).thenReturn('startUsingLocalKernelSpec');
                    when(connectionMetadata.kernelSpec).thenReturn(kernelSpec);

                    await kernelProcess.launch('', 0, token.token);

                    verify(fs.writeFile(anything(), anything())).atLeast(1);
                    const kernelJson = capture(fs.writeFile).first()[0];
                    assert.ok(kernelJson.fsPath.startsWith(jupyterRuntimeDir.fsPath));
                });
                test('Ensure we start the .NET process instead of a Python process (& daemon is not started either)', async () => {
                    const kernelSpec: IJupyterKernelSpec = {
                        argv: ['dotnet', 'csharp', '{connection_file}'],
                        display_name: 'C# .NET',
                        name: 'csharp',
                        executable: 'dotnet'
                    };
                    when(connectionMetadata.kind).thenReturn('startUsingLocalKernelSpec');
                    when(connectionMetadata.kernelSpec).thenReturn(kernelSpec);

                    await kernelProcess.launch('', 0, token.token);

                    verify(pythonExecFactory.createActivatedEnvironment(anything())).never();
                    verify(pythonProcess.execObservable(anything(), anything())).never();
                    assert.strictEqual(capture(processService.execObservable).first()[0], 'dotnet');
                    assert.deepStrictEqual(capture(processService.execObservable).first()[1][0], 'csharp');
                    assert.ok(
                        capture(processService.execObservable).first()[1][1].startsWith(jupyterRuntimeDir.fsPath)
                    );
                });
                test('Ensure connection file is created in jupyter runtime directory (.net kernel)', async () => {
                    const kernelSpec: IJupyterKernelSpec = {
                        argv: ['dotnet', 'csharp', '{connection_file}'],
                        display_name: 'C# .NET',
                        name: 'csharp',
                        executable: 'dotnet'
                    };
                    when(connectionMetadata.kind).thenReturn('startUsingLocalKernelSpec');
                    when(connectionMetadata.kernelSpec).thenReturn(kernelSpec);

                    await kernelProcess.launch('', 0, token.token);

                    assert.strictEqual(capture(processService.execObservable).first()[0], 'dotnet');
                    assert.deepStrictEqual(capture(processService.execObservable).first()[1][0], 'csharp');
                    assert.ok(
                        capture(processService.execObservable).first()[1][1].startsWith(jupyterRuntimeDir.fsPath)
                    );

                    // Verify it gets deleted.
                    await kernelProcess.dispose();
                    await waitForCondition(
                        () => {
                            verify(fs.delete(anything())).once();
                            assert.ok(capture(fs.delete).first()[0].fsPath.startsWith(jupyterRuntimeDir.fsPath));
                            return true;
                        },
                        5_000,
                        'Connection file not deleted'
                    );
                });
                test('Ensure connection file is created in temp directory (.net kernel)', async () => {
                    const kernelSpec: IJupyterKernelSpec = {
                        argv: ['dotnet', 'csharp', '{connection_file}'],
                        display_name: 'C# .NET',
                        name: 'csharp',
                        executable: 'dotnet'
                    };
                    when(connectionMetadata.kind).thenReturn('startUsingLocalKernelSpec');
                    when(connectionMetadata.kernelSpec).thenReturn(kernelSpec);

                    await kernelProcess.launch('', 0, token.token);

                    assert.strictEqual(capture(processService.execObservable).first()[0], 'dotnet');
                    assert.deepStrictEqual(capture(processService.execObservable).first()[1][0], 'csharp');
                    assert.ok(
                        capture(processService.execObservable).first()[1][1].startsWith(jupyterRuntimeDir.fsPath)
                    );

                    // Verify it gets deleted.
                    await kernelProcess.dispose();
                    await waitForCondition(
                        () => {
                            verify(fs.delete(anything())).once();
                            assert.ok(capture(fs.delete).first()[0].fsPath.startsWith(jupyterRuntimeDir.fsPath));
                            return true;
                        },
                        5_000,
                        'Connection file not deleted'
                    );
                });
                test('Ensure connection file is created in jupyter runtime directory (python daemon kernel)', async () => {
                    const kernelSpec: IJupyterKernelSpec = {
                        argv: [
                            os.platform() === 'win32' ? 'python.exe' : 'python',
                            '-m',
                            'ipykernel',
                            '-f',
                            '{connection_file}'
                        ],
                        display_name: 'Python',
                        name: 'Python3',
                        executable: 'python'
                    };
                    when(pythonExecFactory.createActivatedEnvironment(anything())).thenResolve(instance(pythonProcess));
                    when(connectionMetadata.kind).thenReturn('startUsingPythonInterpreter');
                    when(connectionMetadata.kernelSpec).thenReturn(kernelSpec);
                    await kernelProcess.launch(__dirname, 0, token.token);

                    verify(processService.execObservable(anything(), anything())).never();
                    verify(pythonProcess.execObservable(anything(), anything())).once();
                    const execArgs = capture(pythonProcess.execObservable).first()[0];
                    assert.strictEqual(execArgs[0], '-m');
                    assert.strictEqual(execArgs[1], 'ipykernel');
                    const fileArg = execArgs[2];
                    assert.ok(
                        fileArg.startsWith(`--f=${jupyterRuntimeDir.fsPath}`),
                        `Expected '${fileArg}' to start with '${`--f=${jupyterRuntimeDir.fsPath}`}'`
                    );
                    assert.strictEqual(execArgs[3], '--debug');

                    // Verify it gets deleted.
                    await kernelProcess.dispose();
                    await waitForCondition(
                        () => {
                            verify(fs.delete(anything())).once();
                            assert.ok(capture(fs.delete).first()[0].fsPath.startsWith(jupyterRuntimeDir.fsPath));
                            return true;
                        },
                        5_000,
                        'Connection file not deleted'
                    );
                });
                test('Start Python process along with the daemon', async () => {
                    const kernelSpec: IJupyterKernelSpec = {
                        argv: [
                            os.platform() === 'win32' ? 'python.exe' : 'python',
                            '-m',
                            'ipykernel',
                            '-f',
                            '{connection_file}'
                        ],
                        display_name: 'Python',
                        name: 'Python3',
                        executable: 'python'
                    };
                    when(pythonExecFactory.createActivatedEnvironment(anything())).thenResolve(instance(pythonProcess));
                    when(connectionMetadata.kind).thenReturn('startUsingPythonInterpreter');
                    when(connectionMetadata.kernelSpec).thenReturn(kernelSpec);
                    await kernelProcess.launch(__dirname, 0, token.token);

                    verify(processService.execObservable(anything(), anything())).never();
                    verify(pythonProcess.execObservable(anything(), anything())).once();
                    const execArgs = capture(pythonProcess.execObservable).first()[0];
                    assert.strictEqual(execArgs[0], '-m');
                    assert.strictEqual(execArgs[1], 'ipykernel');
                    const fileArg = execArgs[2];
                    assert.ok(
                        fileArg.startsWith(`--f=${jupyterRuntimeDir.fsPath}`),
                        `Expected '${fileArg}' to start with '${`--f=${jupyterRuntimeDir.fsPath}`}'`
                    );
                    assert.strictEqual(execArgs[3], '--debug');
                });
            });
        }
    );
});

const terminationFixture = path.join(__dirname, '..', '..', '..', 'test', 'kernelProcessTerminationFixture.node.js');
const execFileAsync = promisify(execFile);
const fixtureEnv = { ...env, NODE_OPTIONS: '', VSC_JUPYTER_INSTRUMENT_CODE_FOR_COVERAGE: '' };

async function workerHasStopped(pid: number): Promise<boolean> {
    try {
        const { stdout, stderr } = await execFileAsync('ps', ['-p', `${pid}`, '-o', 'stat='], { timeout: 5_000 });
        if (stderr.trim() || !stdout.trim()) {
            throw new Error(`Unexpected ps output: ${stdout} ${stderr}`);
        }
        return stdout.trim().startsWith('Z');
    } catch (error) {
        const result = error as { code?: string | number; stdout?: string; stderr?: string; killed?: boolean };
        if (result.code === 1 && !result.stdout?.trim() && !result.stderr?.trim() && !result.killed) {
            return true;
        }
        throw error;
    }
}

async function observeNormalHostExit(register: boolean) {
    const server = createServer({ allowHalfOpen: true });
    const resources: {
        host?: ChildProcess;
        done?: Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: Error }>;
        socket?: Socket;
    } = {};
    let cleaningUp = false;
    let socketError: Error | undefined;
    server.maxConnections = 1;
    server.on('connection', (socket) => {
        socket.on('error', (error) => (socketError = error));
        if (cleaningUp) {
            socket.destroy();
        } else {
            resources.socket = socket;
        }
    });
    let stderr = '';
    try {
        await raceTimeoutError(
            15_000,
            new Error('Timed out observing normal host exit'),
            (async () => {
                const listening = once(server, 'listening');
                server.listen(0, '127.0.0.1');
                await listening;
                if (cleaningUp) {
                    server.close();
                    return;
                }
                const address = server.address();
                if (!address || typeof address === 'string') {
                    throw new Error('Observer has no TCP address');
                }
                const connected = once(server, 'connection');
                const token = randomBytes(24).toString('hex');
                const runningHost = spawn(
                    execPath,
                    [terminationFixture, 'host', register ? 'registered' : 'control', `${address.port}`, token],
                    { env: fixtureEnv, stdio: ['pipe', 'ignore', 'pipe'] }
                );
                resources.host = runningHost;
                let spawnError: Error | undefined;
                runningHost.on('error', (error) => (spawnError = error));
                runningHost.stderr!.on('data', (data: Buffer) => (stderr += data.toString()));
                runningHost.stdin!.on('error', (error) => (stderr += `stdin: ${error.message}\n`));
                const hostDone = new Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: Error }>(
                    (resolve) => {
                        runningHost.once('close', (code, signal) => resolve({ code, signal, error: spawnError }));
                    }
                );
                resources.done = hostDone;
                const [socket] = (await Promise.race([
                    connected,
                    hostDone.then((result): never => {
                        throw new Error(`Host exited before worker connected: ${JSON.stringify(result)}`);
                    })
                ])) as [Socket];
                if (cleaningUp) {
                    return;
                }
                const ended = new Promise<boolean>((resolve) => {
                    socket.once('end', () => resolve(true));
                    socket.once('close', () => resolve(false));
                });
                const reader = createInterface({ input: socket })[Symbol.asyncIterator]();
                const ready = (await reader.next()).value || '';
                const prefix = `READY ${token} `;
                assert.isTrue(ready.startsWith(prefix), `Unexpected worker readiness: ${ready}`);
                const pid = Number(ready.slice(prefix.length));
                assert.isTrue(Number.isSafeInteger(pid) && pid > 0, `Invalid worker PID: ${ready}`);

                runningHost.stdin!.end('exit\n');
                const result = await hostDone;
                assert.isUndefined(result.error, `Host spawn failed: ${result.error}`);
                assert.strictEqual(result.code, 0, `Host failed: ${stderr}`);
                assert.isNull(result.signal, `Host did not exit normally: ${result.signal}`);
                if (register) {
                    assert.isTrue(await ended, 'Worker connection closed without EOF');
                    while (!cleaningUp && !(await workerHasStopped(pid))) {
                        await new Promise((resolve) => setTimeout(resolve, 100));
                    }
                } else {
                    socket.write(`PING ${token}\n`);
                    assert.strictEqual((await reader.next()).value, `PONG ${token}`);
                }
            })()
        );
    } catch (error) {
        const failure = error instanceof Error ? error.stack || error.message : String(error);
        throw new Error(`${failure}\nHost stderr: ${stderr}\nSocket error: ${socketError}`);
    } finally {
        cleaningUp = true;
        resources.socket?.destroy();
        try {
            const { host, done } = resources;
            if (host && done) {
                if (host.stdin && !host.stdin.destroyed && !host.stdin.writableEnded) {
                    host.stdin.end();
                }
                if (host.pid && host.exitCode === null && host.signalCode === null) {
                    host.kill('SIGKILL');
                }
                await raceTimeoutError(5_000, new Error('Timed out cleaning up fixture host'), done);
            }
        } finally {
            if (server.listening) {
                await new Promise<void>((resolve, reject) =>
                    server.close((error) => (error ? reject(error) : resolve()))
                );
            }
        }
    }
}

suite('Kernel Process (host exit)', () => {
    test('tracks live roots with one exit listener and continues past failed kills', async function () {
        this.timeout(20_000);
        await execFileAsync(execPath, [terminationFixture, 'registry'], {
            env: fixtureEnv,
            timeout: 15_000
        });
    });

    [
        { register: true, title: 'kills a SIGTERM-resistant worker on normal host exit' },
        { register: false, title: 'leaves an unregistered worker responding after normal host exit' }
    ].forEach(({ register, title }) => {
        test(title, async function () {
            if (os.platform() === 'win32') {
                return this.skip();
            }
            this.timeout(30_000);
            await observeNormalHostExit(register);
        });
    });
});

suite('Kernel Process', () => {
    ['watiForPortsToBeUsed experiments disabled', 'watiForPortsToBeUsed experiments enabled'].forEach(
        (experimentMsg) => {
            suite(experimentMsg, () => {
                let processService: IProcessService;
                let pythonExecFactory: IPythonExecutionFactory;
                let disposables: IDisposable[] = [];
                let token: CancellationTokenSource;
                let experiment: IExperimentService;
                const jupyterRuntimeDir = Uri.file(path.join('hello', 'jupyter', 'runtime'));
                suiteSetup(async function () {
                    // These are slow tests, hence lets run only on linux on CI.
                    if (IS_REMOTE_NATIVE_TEST()) {
                        return this.skip();
                    }
                    sinon.restore();
                });
                suiteTeardown(async function () {
                    sinon.restore();
                });
                setup(() => {
                    token = new CancellationTokenSource();
                    disposables.push(token);
                });

                // setup(async function () {
                //     logger.info(`Start Test ${this.currentTest?.title}`);
                // });
                teardown(function () {
                    sinon.restore();
                    logger.info(`End Test Complete ${this.currentTest?.title}`);
                    disposables = dispose(disposables);
                });

                function launchKernel(metadata: LocalKernelSpecConnectionMetadata) {
                    experiment = mock<IExperimentService>();
                    when(experiment.inExperiment(Experiments.DoNotWaitForZmqPortsToBeUsed)).thenReturn(
                        experimentMsg.includes('enabled')
                    );
                    const serviceContainer = mock<IServiceContainer>();
                    when(serviceContainer.get<IExperimentService>(IExperimentService)).thenReturn(instance(experiment));
                    sinon.stub(ServiceContainer, 'instance').get(() => instance(serviceContainer));

                    const processExecutionFactory = mock<IProcessServiceFactory>();
                    const connection = mock<IKernelConnection>();
                    const fs = mock<IFileSystemNode>();
                    const extensionChecker = mock<IPythonExtensionChecker>();
                    const kernelEnvVarsService = mock<KernelEnvironmentVariablesService>();
                    processService = mock<IProcessService>();
                    const instanceOfExecutionService = instance(processService);
                    (instanceOfExecutionService as any).then = undefined;
                    const out = createObservable<Output<string>>();
                    disposables.push(out);
                    const observableProc: ObservableExecutionResult<string> = {
                        dispose: noop,
                        out,
                        proc: {
                            stdout: new EventEmitter(),
                            stderr: new EventEmitter(),
                            subscribe: noop,
                            on: noop
                        } as any
                    };
                    const jupyterPaths = mock<JupyterPaths>();
                    pythonExecFactory = mock<IPythonExecutionFactory>();
                    when(jupyterPaths.getRuntimeDir()).thenResolve(jupyterRuntimeDir);
                    when(processExecutionFactory.create(anything())).thenResolve(instanceOfExecutionService);
                    when(processExecutionFactory.create(anything(), anything())).thenResolve(
                        instanceOfExecutionService
                    );
                    when(fs.writeFile(anything(), anything())).thenResolve();
                    when(kernelEnvVarsService.getEnvironmentVariables(anything(), anything(), anything())).thenResolve(
                        {}
                    );
                    when(processService.execObservable(anything(), anything(), anything())).thenReturn(observableProc);
                    sinon.stub(TcpPortUsage, 'waitUntilUsed').resolves();
                    const settings = mock<IJupyterSettings>();
                    when(settings.enablePythonKernelLogging).thenReturn(false);
                    const interruptDaemon = mock<PythonKernelInterruptDaemon>();
                    when(interruptDaemon.createInterrupter(anything(), anything())).thenResolve({
                        dispose: noop,
                        interrupt: () => Promise.resolve(),
                        handle: 1
                    });
                    const platform = mock<IPlatformService>();
                    when(platform.isWindows).thenReturn(false);

                    return new KernelProcess(
                        instance(processExecutionFactory),
                        instance(connection),
                        metadata,
                        instance(fs),
                        undefined,
                        instance(extensionChecker),
                        instance(kernelEnvVarsService),
                        instance(pythonExecFactory),
                        undefined,
                        instance(settings),
                        instance(jupyterPaths),
                        instance(interruptDaemon),
                        instance(platform)
                    );
                }
                test('Launch from kernelspec (linux)', async function () {
                    const metadata = LocalKernelSpecConnectionMetadata.create({
                        id: '1',
                        kernelSpec: {
                            argv: [
                                '/Library/Java/JavaVirtualMachines/adoptopenjdk-11.jdk/Contents/Home/bin/java',
                                '--add-opens',
                                'java.base/jdk.internal.misc=ALL-UNNAMED',
                                '--illegal-access=permit',
                                '-Djava.awt.headless=true',
                                '-Djdk.disableLastUsageTracking=true',
                                '-Dmaven.repo.local=/Users/jdoe/Notebooks/.venv/share/jupyter/repository',
                                '-jar',
                                '/Users/jdoe/.m2/repository/ganymede/ganymede/2.0.0-SNAPSHOT/ganymede-2.0.0-SNAPSHOT.jar',
                                '--connection-file={connection_file}'
                            ],
                            language: 'java',
                            interrupt_mode: 'message',
                            display_name: '',
                            name: '',
                            executable: ''
                        }
                    });
                    const kernelProcess = launchKernel(metadata);
                    await kernelProcess.launch('', 10_000, token.token);
                    const args = capture(processService.execObservable).first();

                    assert.strictEqual(args[0], metadata.kernelSpec.argv[0]);
                    assert.deepStrictEqual(
                        args[1].slice(0, args[1].length - 1),
                        metadata.kernelSpec.argv.slice(1, metadata.kernelSpec.argv.length - 1)
                    );
                    await kernelProcess.dispose();
                });
                test('Launch from kernelspec (linux with space in file name)', async function () {
                    const metadata = LocalKernelSpecConnectionMetadata.create({
                        id: '1',
                        kernelSpec: {
                            argv: [
                                '/Library/Java/JavaVirtualMachines/adoptopenjdk-11.jdk/Contents/Home/bin/java',
                                '--add-opens',
                                'java.base/jdk.internal.misc=ALL-UNNAMED',
                                '--illegal-access=permit',
                                '-Djava.awt.headless=true',
                                '-Djdk.disableLastUsageTracking=true',
                                '-Dmaven.repo.local=/Users/jdoe/Notebooks/.venv/share/jupyter/repository',
                                '-jar',
                                '/Users/jdoe/.m2/repository/ganymede/ganymede/2.0.0-SNAPSHOT/ganymede-2.0.0-SNAPSHOT.jar',
                                '--connection-file={connection_file}'
                            ],
                            language: 'java',
                            interrupt_mode: 'message',
                            display_name: '',
                            name: '',
                            executable: ''
                        }
                    });
                    const kernelProcess = launchKernel(metadata);
                    await kernelProcess.launch('', 10_000, token.token);
                    const args = capture(processService.execObservable).first();

                    assert.strictEqual(args[0], metadata.kernelSpec.argv[0]);
                    assert.deepStrictEqual(
                        args[1].slice(0, args[1].length - 1),
                        metadata.kernelSpec.argv.slice(1, metadata.kernelSpec.argv.length - 1)
                    );
                    await kernelProcess.dispose();
                });
                test('Launch from kernelspec (linux with space in file name and file name is a separate arg)', async function () {
                    const metadata = LocalKernelSpecConnectionMetadata.create({
                        id: '1',
                        kernelSpec: {
                            argv: [
                                '/Library/Java/JavaVirtualMachines/adoptopenjdk-11.jdk/Contents/Home/bin/java',
                                '--add-opens',
                                'java.base/jdk.internal.misc=ALL-UNNAMED',
                                '--illegal-access=permit',
                                '-Djava.awt.headless=true',
                                '-Djdk.disableLastUsageTracking=true',
                                '-Dmaven.repo.local=/Users/jdoe/Notebooks/.venv/share/jupyter/repository',
                                '-jar',
                                '/Users/jdoe/.m2/repository/ganymede/ganymede/2.0.0-SNAPSHOT/ganymede-2.0.0-SNAPSHOT.jar',
                                '--connection-file',
                                '{connection_file}'
                            ],
                            language: 'java',
                            interrupt_mode: 'message',
                            display_name: '',
                            name: '',
                            executable: ''
                        }
                    });
                    const kernelProcess = launchKernel(metadata);
                    await kernelProcess.launch('', 10_000, token.token);
                    const args = capture(processService.execObservable).first();

                    assert.strictEqual(args[0], metadata.kernelSpec.argv[0]);
                    assert.deepStrictEqual(
                        args[1].slice(0, args[1].length - 1),
                        metadata.kernelSpec.argv.slice(1, metadata.kernelSpec.argv.length - 1)
                    );
                    await kernelProcess.dispose();
                });
                test('Launch from kernelspec (windows)', async function () {
                    const metadata = LocalKernelSpecConnectionMetadata.create({
                        id: '1',
                        kernelSpec: {
                            argv: [
                                'C:\\Program Files\\AdoptOpenJDK\\jdk-16.0.1.9-hotspot\\bin\\java.exe',
                                '--illegal-access=permit',
                                '--add-opens',
                                'java.base/jdk.internal.misc=ALL-UNNAMED',
                                '-jar',
                                'C:\\Users\\abc\\AppData\\Roaming\\jupyter\\kernels\\ganymede-1.1.0.20210614-java-16kernel.jar',
                                '--runtime-dir=C:\\Users\\abc\\AppData\\Roaming\\jupyter\\runtime',
                                '--connection-file={connection_file}'
                            ],
                            language: 'java',
                            interrupt_mode: 'message',
                            display_name: '',
                            name: '',
                            executable: ''
                        }
                    });
                    const kernelProcess = launchKernel(metadata);
                    await kernelProcess.launch('', 10_000, token.token);
                    const args = capture(processService.execObservable).first();

                    assert.strictEqual(args[0], metadata.kernelSpec.argv[0]);
                    assert.deepStrictEqual(
                        args[1].slice(0, args[1].length - 1),
                        metadata.kernelSpec.argv.slice(1, metadata.kernelSpec.argv.length - 1)
                    );
                    await kernelProcess.dispose();
                });
                test('Launch from kernelspec (windows with space in file name)', async function () {
                    const metadata = LocalKernelSpecConnectionMetadata.create({
                        id: '1',
                        kernelSpec: {
                            argv: [
                                'C:\\Program Files\\AdoptOpenJDK\\jdk-16.0.1.9-hotspot\\bin\\java.exe',
                                '--illegal-access=permit',
                                '--add-opens',
                                'java.base/jdk.internal.misc=ALL-UNNAMED',
                                '-jar',
                                'C:\\Users\\abc\\AppData\\Roaming\\jupyter\\kernels\\ganymede-1.1.0.20210614-java-16kernel.jar',
                                '--runtime-dir=C:\\Users\\abc\\AppData\\Roaming\\jupyter\\runtime',
                                '--connection-file={connection_file}'
                            ],
                            language: 'java',
                            interrupt_mode: 'message',
                            display_name: '',
                            name: '',
                            executable: ''
                        }
                    });
                    const kernelProcess = launchKernel(metadata);
                    await kernelProcess.launch('', 10_000, token.token);
                    const args = capture(processService.execObservable).first();

                    assert.strictEqual(args[0], metadata.kernelSpec.argv[0]);
                    assert.deepStrictEqual(
                        args[1].slice(0, args[1].length - 1),
                        metadata.kernelSpec.argv.slice(1, metadata.kernelSpec.argv.length - 1)
                    );
                    await kernelProcess.dispose();
                });
                test('Launch from kernelspec (windows with space in file name when file name is a separate arg)', async function () {
                    const metadata = LocalKernelSpecConnectionMetadata.create({
                        id: '1',
                        kernelSpec: {
                            argv: [
                                'C:\\Program Files\\AdoptOpenJDK\\jdk-16.0.1.9-hotspot\\bin\\java.exe',
                                '--illegal-access=permit',
                                '--add-opens',
                                'java.base/jdk.internal.misc=ALL-UNNAMED',
                                '-jar',
                                'C:\\Users\\abc\\AppData\\Roaming\\jupyter\\kernels\\ganymede-1.1.0.20210614-java-16kernel.jar',
                                '--runtime-dir=C:\\Users\\abc\\AppData\\Roaming\\jupyter\\runtime',
                                '--connection-file',
                                '{connection_file}'
                            ],
                            language: 'java',
                            interrupt_mode: 'message',
                            display_name: '',
                            name: '',
                            executable: ''
                        }
                    });
                    const kernelProcess = launchKernel(metadata);
                    await kernelProcess.launch('', 10_000, token.token);
                    const args = capture(processService.execObservable).first();

                    assert.strictEqual(args[0], metadata.kernelSpec.argv[0]);
                    assert.deepStrictEqual(
                        args[1].slice(0, args[1].length - 1),
                        metadata.kernelSpec.argv.slice(1, metadata.kernelSpec.argv.length - 1)
                    );
                    await kernelProcess.dispose();
                });
            });
        }
    );
});
