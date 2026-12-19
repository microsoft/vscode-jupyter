// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { strict as assert } from 'assert';
import { nextEditedCell } from './nextEditedCell';

suite('Navigate edited cells', () => {
    test('skips current cell, context and removals', () => {
        const cells = [0, 3, 6].map((line) => ({ range: { start: { line }, end: { line: line + 2 } } }));
        const patch = '@@ -1 +1 @@\n-old\n+new\n@@ -5,2 +5,1 @@\n context\n-removed\n@@ -9 +8 @@\n-old\n+new';
        assert.equal(nextEditedCell(cells, 1, patch), cells[2]);
        assert.equal(nextEditedCell(cells, 6, patch), undefined);
        assert.equal(nextEditedCell(cells, 0, '@@ -4 +3,0 @@\n-old'), undefined);
    });
});
