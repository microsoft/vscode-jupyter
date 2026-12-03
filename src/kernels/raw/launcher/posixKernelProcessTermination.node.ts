// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { ChildProcess } from 'child_process';
import { swallowExceptions } from '../../../platform/common/utils/misc';
import { logger } from '../../../platform/logging';

const sigtermGracePeriodMs = 2_000;
const runningKernelProcesses = new Set<ChildProcess>();
let hostExitListenerRegistered = false;

function isRunning(proc: ChildProcess): boolean {
    // `killed` only indicates that a signal was sent, not that the child exited.
    const pid = proc.pid;
    return pid !== undefined && pid > 0 && Number.isInteger(pid) && proc.exitCode === null && proc.signalCode === null;
}

function forceKill(proc: ChildProcess): boolean {
    try {
        return isRunning(proc) && proc.kill('SIGKILL');
    } catch (error) {
        // The output channel may already be disposed during shutdown.
        swallowExceptions(() => logger.warn(`Failed to kill kernel process ${proc.pid}`, error));
        return false;
    }
}

function terminateRunningKernels() {
    // The host can exit before disposal begins or its grace timer fires.
    for (const proc of runningKernelProcesses) {
        forceKill(proc);
    }
    runningKernelProcesses.clear();
}

export function trackKernelProcessForHostExit(proc: ChildProcess): void {
    if (!isRunning(proc) || runningKernelProcesses.has(proc)) {
        return;
    }
    runningKernelProcesses.add(proc);
    proc.once('exit', () => runningKernelProcesses.delete(proc));
    if (!hostExitListenerRegistered) {
        hostExitListenerRegistered = true;
        process.once('exit', terminateRunningKernels);
    }
}

export function escalateKernelTermination(proc: ChildProcess): void {
    if (!isRunning(proc)) {
        return;
    }
    // SDL can consume SIGTERM without exiting, so give the kernel time before force-killing it.
    const timer = setTimeout(() => {
        if (forceKill(proc)) {
            swallowExceptions(() =>
                logger.warn(
                    `Kernel process ${proc.pid} did not exit ${sigtermGracePeriodMs}ms after SIGTERM, sent SIGKILL`
                )
            );
        }
    }, sigtermGracePeriodMs);
    timer.unref();
    proc.once('exit', () => clearTimeout(timer));
}
