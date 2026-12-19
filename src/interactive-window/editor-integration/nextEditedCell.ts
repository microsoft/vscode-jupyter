// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

// The import resolver predates subpath exports. Both extension bundles resolve this ESM entry.
// eslint-disable-next-line import/no-unresolved
import { patchCoordinates } from '@mattbusel/throng-review/coordinates';

export function nextEditedCell<T extends { range: { start: { line: number }; end: { line: number } } }>(
    cells: readonly T[],
    cursor: number,
    patch: string
): T | undefined {
    let index = cells.findIndex((cell) => cell.range.start.line > cursor);
    if (index < 0) {
        return;
    }
    for (const row of patchCoordinates(patch)) {
        if (row.type !== 'added') {
            continue;
        }
        const line = row.newLine - 1;
        while (index < cells.length && cells[index].range.end.line < line) {
            index++;
        }
        if (index === cells.length) {
            return;
        }
        if (cells[index].range.start.line <= line) {
            return cells[index];
        }
    }
}
