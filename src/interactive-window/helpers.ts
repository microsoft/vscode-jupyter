// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { NotebookCell } from 'vscode';
import { dedentCode, splitLines } from '../platform/common/helpers';
import { IJupyterSettings } from '../platform/common/types';
import {
    appendLineFeed,
    generateMarkdownFromCodeLines,
    parseForComments,
    removeLinesFromFrontAndBackNoConcat
} from '../platform/common/utils';
import { noop } from '../platform/common/utils/misc';
import { uncommentMagicCommands } from './editor-integration/cellFactory';
import { CellMatcher } from './editor-integration/cellMatcher';
import { InteractiveCellMetadata } from './editor-integration/types';

export function getInteractiveCellMetadata(cell: NotebookCell): InteractiveCellMetadata | undefined {
    if (cell.metadata.interactive !== undefined) {
        return cell.metadata as InteractiveCellMetadata;
    }
}

/**
 * Given a string representing Python code, return a processed
 * code string suitable for adding to a NotebookCell and executing.
 * @param code The code string text from a #%% code cell to be executed.
 */
export function generateInteractiveCode(code: string, settings: IJupyterSettings, cellMatcher: CellMatcher): string {
    const lines = splitLines(code, { trim: false, removeEmptyEntries: false });

    // Remove the first marker
    const withoutFirstMarker = cellMatcher.stripFirstMarkerNoConcat(lines);
    // Skip leading and trailing lines
    const noLeadingOrTrailing = removeLinesFromFrontAndBackNoConcat(withoutFirstMarker);
    // Uncomment magics while adding linefeeds
    const withMagicsAndLinefeeds = appendLineFeed(
        noLeadingOrTrailing,
        '\n',
        settings.magicCommandsAsComments ? uncommentMagicCommands : undefined
    );

    return dedentCode(withMagicsAndLinefeeds.join(''));
}

/**
 * Given a string representing a Python markdown cell (with a #%% [markdown] marker),
 * return the markdown content suitable for adding to an Interactive Window NotebookCell.
 */
export function generateInteractiveMarkdown(code: string): string {
    const lines = removeLinesFromFrontAndBackNoConcat(splitLines(code, { trim: false, removeEmptyEntries: false }));
    return generateMarkdownFromCodeLines(lines).join('\n');
}

/**
 * If a submitted markdown cell also contains trailing non-comment Python code,
 * split it into separate markdown and code submissions.
 */
export function splitInteractiveMarkdownAndCode(code: string, cellMatcher: CellMatcher): string[] {
    const split = splitLines(code, { trim: false });
    let firstNonMarkdown = -1;
    if (cellMatcher.isMarkdown(split[0])) {
        parseForComments(
            split,
            (_s, _i) => noop(),
            (s, i) => {
                // Make sure there's actually some code.
                if (s && s.trim().length > 0 && firstNonMarkdown === -1) {
                    firstNonMarkdown = i;
                }
            }
        );
    }

    return firstNonMarkdown > 0
        ? [split.slice(0, firstNonMarkdown).join('\n'), split.slice(firstNonMarkdown).join('\n')]
        : [code];
}
