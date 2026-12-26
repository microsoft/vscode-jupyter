// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { assert } from 'chai';
import { instance, mock, when } from 'ts-mockito';
import { env, NotebookCell, NotebookDocument, TextDocument, Uri } from 'vscode';
import { mockedVSCodeNamespaces } from '../../test/vscode-mock';
import { CommandRegistry } from './commandRegistry';

suite('Interactive Window Copy Cell', () => {
    const notebook = { uri: Uri.file('test.ipynb') } as NotebookDocument;
    let registry: CommandRegistry;

    setup(() => {
        when(mockedVSCodeNamespaces.workspace.isTrusted).thenReturn(true);
        registry = new CommandRegistry(
            [],
            undefined,
            instance(mock()),
            instance(mock()),
            undefined,
            undefined,
            instance(mock()),
            instance(mock()),
            instance(mock()),
            instance(mock()),
            instance(mock()),
            instance(mock())
        );
    });

    test('ignores incomplete cell arguments without changing the clipboard', async () => {
        await env.clipboard.writeText('unchanged');
        for (const context of [{}, { notebook, metadata: {} }, { notebook, metadata: {}, document: {} }]) {
            await registry['copyCellInInteractiveWindow'](context as NotebookCell);
        }
        assert.strictEqual(await env.clipboard.readText(), 'unchanged');
    });

    test('copies the cell marker and text', async () => {
        const cell = mock<NotebookCell>();
        const document = mock<TextDocument>();
        when(document.getText()).thenReturn('print(42)');
        when(cell.document).thenReturn(instance(document));
        when(cell.notebook).thenReturn(notebook);
        when(cell.metadata).thenReturn({ interactiveWindowCellMarker: '# %%' });
        await registry['copyCellInInteractiveWindow'](instance(cell));
        assert.strictEqual(await env.clipboard.readText(), '# %%\nprint(42)');
    });
});
