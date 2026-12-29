// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/* eslint-disable @typescript-eslint/no-explicit-any */

import { assert } from 'chai';
import * as sinon from 'sinon';
import { IJupyterVariable, IJupyterVariablesRequest } from '../../../kernels/variables/types';
import { DebuggerVariables } from '../../../notebooks/debugger/debuggerVariables';

function variable(name: string, truncated = true): IJupyterVariable {
    return {
        name,
        value: undefined,
        supportsDataExplorer: false,
        type: 'int',
        size: 0,
        shape: '',
        count: 0,
        truncated
    };
}

function request(startIndex = 0, pageSize = 100): IJupyterVariablesRequest {
    return {
        executionCount: 1,
        refreshCount: 1,
        sortColumn: 'name',
        sortAscending: true,
        startIndex,
        pageSize
    };
}

function tick() {
    return new Promise<void>((resolve) => setTimeout(resolve, 10));
}

suite('Debugger Variables', () => {
    let variables: DebuggerVariables;

    setup(() => {
        const debugService = { activeDebugSession: { id: 'debug-session' } };
        const debuggingManager = {
            onDoneDebugging: () => {
                // Nothing to do in the test.
            },
            isDebugging: () => true,
            getDebugSession: () => undefined,
            getDebugMode: () => undefined,
            getDebugCell: () => undefined
        };
        const configService = { getSettings: () => ({ variableExplorerExclude: undefined }) };
        const varScriptGenerator = {
            generateCodeToGetVariableInfo: async () => ({ code: '', initializeCode: '', cleanupCode: '' })
        };
        const dfScriptGenerator = {
            generateCodeToGetDataFrameInfo: async () => ({ code: '', initializeCode: '', cleanupCode: '' }),
            generateCodeToGetDataFrameRows: async () => ({ code: '', initializeCode: '', cleanupCode: '' })
        };
        const kernelProvider = { getKernelExecution: () => undefined };
        variables = new DebuggerVariables(
            debugService as any,
            debuggingManager as any,
            configService as any,
            varScriptGenerator as any,
            dfScriptGenerator as any,
            kernelProvider as any
        );
        // The variables are only served once the debug adapter has answered initialize.
        variables.onDidSendMessage({ type: 'response', command: 'initialize' } as any);
    });

    teardown(() => {
        sinon.restore();
    });

    test('reads one variable at a time, so the helper of one call is not deleted under the other', async () => {
        let release = () => {
            // Replaced below.
        };
        const firstCall = new Promise<void>((resolve) => (release = resolve));
        const read: string[] = [];
        let reading = 0;
        let mostReading = 0;
        sinon.stub(variables, 'getFullVariable').callsFake(async (target: IJupyterVariable) => {
            reading += 1;
            mostReading = Math.max(mostReading, reading);
            read.push(target.name);
            if (target.name === 'first') {
                await firstCall;
            }
            reading -= 1;
            return { ...target, truncated: false };
        });
        (variables as any).lastKnownVariables = [variable('first'), variable('second')];

        const first = variables.getVariables(request(0, 1));
        const second = variables.getVariables(request(1, 1));
        await tick();
        assert.deepEqual(read, ['first'], 'the second call has to wait for the first one');

        release();
        const [firstResult, secondResult] = await Promise.all([first, second]);
        assert.deepEqual(
            firstResult.pageResponse.map((v) => v.name),
            ['first']
        );
        assert.deepEqual(
            secondResult.pageResponse.map((v) => v.name),
            ['second']
        );
        assert.equal(mostReading, 1);
    });

    test('keeps the rows of a replaced list out of the new one', async () => {
        let release = () => {
            // Replaced below.
        };
        const blocked = new Promise<void>((resolve) => (release = resolve));
        sinon.stub(variables, 'getFullVariable').callsFake(async (target: IJupyterVariable) => {
            if (target.name === 'a') {
                await blocked;
            }
            return { ...target, truncated: false, value: `${target.name} value` };
        });
        (variables as any).lastKnownVariables = [variable('a'), variable('b')];

        const pending = variables.getVariables(request());
        await tick();
        // A new stop replaces the list while the first row is still being read.
        (variables as any).lastKnownVariables = [variable('x', false), variable('y', false), variable('z', false)];
        release();

        const result = await pending;
        assert.deepEqual(
            result.pageResponse.map((v) => v.name),
            ['a', 'b'],
            'the page holds the rows of the list the request started with'
        );
        assert.deepEqual(
            (variables as any).lastKnownVariables.map((v: IJupyterVariable) => v.name),
            ['x', 'y', 'z'],
            'the newer list is left alone'
        );
    });

    test('runs the next call after one that failed', async () => {
        const read = sinon.stub(variables, 'getFullVariable');
        read.onFirstCall().rejects(new Error('evaluate failed'));
        read.callsFake(async (target: IJupyterVariable) => ({ ...target, truncated: false }));
        (variables as any).lastKnownVariables = [variable('a')];

        let failure: Error | undefined;
        await variables.getVariables(request()).catch((error: Error) => (failure = error));
        assert.isDefined(failure);

        const result = await variables.getVariables(request());
        assert.deepEqual(
            result.pageResponse.map((v) => v.name),
            ['a']
        );
    });
});
