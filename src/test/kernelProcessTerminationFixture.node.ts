// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import * as assert from 'assert';
import { ChildProcess, spawn } from 'child_process';
import { createConnection } from 'net';
import { createInterface } from 'readline';

async function registry() {
    await import('./unittests');
    const baseline = process.listenerCount('exit');
    const { trackKernelProcessForHostExit: track, escalateKernelTermination: escalate } = await import(
        '../kernels/raw/launcher/posixKernelProcessTermination.node'
    );
    const { logger } = await import('../platform/logging');
    assert.strictEqual(process.listenerCount('exit'), baseline);

    const attempts = new Map<string, NodeJS.Signals | number | undefined>();
    const child = (name: string, pid?: number) =>
        Object.assign(new ChildProcess(), {
            pid,
            kill: (signal?: NodeJS.Signals | number) => {
                attempts.set(name, signal);
                if (name === 'throwing') {
                    throw new Error('inert child kill failed');
                }
                return true;
            }
        });
    const failedSpawn = child('failedSpawn');
    const dead = child('dead', 101);
    Object.assign(dead, { exitCode: 0 });
    track(failedSpawn);
    track(dead);
    assert.strictEqual(process.listenerCount('exit'), baseline);
    assert.strictEqual(failedSpawn.listenerCount('exit'), 0);
    assert.strictEqual(dead.listenerCount('exit'), 0);

    const exited = child('exited', 102);
    const stale = child('stale', 103);
    const throwing = child('throwing', 104);
    const survivor = child('survivor', 105);
    Object.assign(survivor, { killed: true });
    [exited, stale, throwing, survivor, survivor].forEach(track);
    assert.strictEqual(process.listenerCount('exit') - baseline, 1);
    assert.strictEqual(survivor.listenerCount('exit'), 1);
    Object.assign(exited, { exitCode: 0 });
    exited.emit('exit', 0, null);
    Object.assign(stale, { signalCode: 'SIGTERM' });
    escalate(survivor);
    assert.strictEqual(survivor.listenerCount('exit'), 2);

    let warningCount = 0;
    logger.warn = () => {
        warningCount += 1;
        throw new Error('output channel disposed');
    };
    process.once('exit', () => {
        ['failedSpawn', 'dead', 'exited', 'stale'].forEach((name) => assert.strictEqual(attempts.has(name), false));
        assert.strictEqual(attempts.get('throwing'), 'SIGKILL');
        assert.strictEqual(attempts.get('survivor'), 'SIGKILL');
        assert.strictEqual(warningCount, 1);
    });
    process.exit(0);
}

async function host(register: boolean, port: string, token: string) {
    await import('./unittests');
    const { trackKernelProcessForHostExit } = await import(
        '../kernels/raw/launcher/posixKernelProcessTermination.node'
    );
    const child = spawn(process.execPath, [__filename, 'worker', port, token], { stdio: 'ignore' });
    child.once('error', (error) => {
        process.stderr.write(`${error.stack || error.message}\n`);
        process.exit(1);
    });
    if (!child.pid) {
        throw new Error('worker did not spawn');
    }
    if (register) {
        trackKernelProcessForHostExit(child);
    }
    const input = createInterface({ input: process.stdin });
    input.once('line', () => process.exit(0));
    input.once('close', () => process.exit(0));
    setTimeout(() => process.exit(1), 30_000).unref();
}

function worker(port: string, token: string) {
    const socket = createConnection({ port: Number(port), host: '127.0.0.1' });
    process.on('SIGTERM', () => undefined);
    socket.once('connect', () => socket.write(`READY ${token} ${process.pid}\n`));
    const input = createInterface({ input: socket });
    input.on('line', (line) => {
        if (line === `PING ${token}`) {
            socket.write(`PONG ${token}\n`);
        }
    });
    input.once('close', () => socket.destroy());
    socket.once('close', () => process.exit(0));
    socket.once('error', () => process.exit(1));
    setTimeout(() => socket.destroy(), 30_000).unref();
}

async function main() {
    const [mode, first, second, third] = process.argv.slice(2);
    if (mode === 'registry') {
        await registry();
    } else if (mode === 'host') {
        await host(first === 'registered', second, third);
    } else if (mode === 'worker') {
        worker(first, second);
    } else {
        throw new Error(`Unknown fixture mode: ${mode}`);
    }
}

void main().catch((error) => {
    process.stderr.write(`${error.stack || error.message}\n`);
    process.exitCode = 1;
});
