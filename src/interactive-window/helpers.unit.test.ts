// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { assert } from 'chai';
import { CellMatcher } from './editor-integration/cellMatcher';
import { generateInteractiveMarkdown, splitInteractiveMarkdownAndCode } from './helpers';

suite('Interactive Window Helpers', () => {
    test('generateInteractiveMarkdown preserves blank lines and indentation in triple-quoted comments', () => {
        const input = [
            '#%% [markdown]',
            '',
            '"""',
            '# H1 Title',
            '',
            'description 1',
            '',
            '- item 1',
            '    - item 2',
            '- item 3',
            '',
            'description 2',
            '',
            '- item 4',
            '    - item 5',
            '- item 6',
            '"""'
        ].join('\n');

        const expected = [
            '# H1 Title',
            '',
            'description 1',
            '',
            '- item 1',
            '    - item 2',
            '- item 3',
            '',
            'description 2',
            '',
            '- item 4',
            '    - item 5',
            '- item 6'
        ].join('\n');

        assert.strictEqual(generateInteractiveMarkdown(input), expected);
    });

    test('generateInteractiveMarkdown preserves code blocks and CRLF line breaks in triple-quoted comments', () => {
        const input = [
            '',
            '#%% [markdown]',
            '',
            '"""',
            'Writing code blocks in markdown:',
            '',
            '```shell',
            '# Comment 1',
            '$ ls ',
            '',
            '# Comment 2',
            '$ ls -lh',
            '```',
            '"""',
            ''
        ].join('\r\n');

        const expected = [
            'Writing code blocks in markdown:',
            '',
            '```shell',
            '# Comment 1',
            '$ ls ',
            '',
            '# Comment 2',
            '$ ls -lh',
            '```'
        ].join('\n');

        assert.strictEqual(generateInteractiveMarkdown(input), expected);
    });

    test('generateInteractiveMarkdown preserves single-line # comment and single-line triple-quote behavior', () => {
        const hashInput = ['# %% [markdown]', '#', '# # H1 Title', '#', '# - item 1', '#     - item 2'].join('\n');
        const hashExpected = ['', ' # H1 Title', '', ' - item 1', '     - item 2'].join('\n');

        const singleLineQuote = '#%% [markdown]\n"""Single line markdown"""';

        assert.deepStrictEqual(
            {
                hash: generateInteractiveMarkdown(hashInput),
                singleLineQuote: generateInteractiveMarkdown(singleLineQuote)
            },
            {
                hash: hashExpected,
                singleLineQuote: 'Single line markdown'
            }
        );
    });

    test('splitInteractiveMarkdownAndCode ignores whitespace-only blank lines before triple-quoted markdown and splits at actual code', () => {
        const matcher = new CellMatcher();
        const markdownWithSpacesBeforeQuotes = [
            '#%% [markdown]',
            '    ',
            '"""',
            '# Title',
            '',
            '- item 1',
            '    - item 2',
            '"""'
        ].join('\n');

        const markdownOnlyCells = splitInteractiveMarkdownAndCode(markdownWithSpacesBeforeQuotes, matcher);

        const markdownFollowedByCode = ['#%% [markdown]', '    ', '# Heading', '    ', 'x = 1', 'print(x)'].join('\n');

        const mixedCells = splitInteractiveMarkdownAndCode(markdownFollowedByCode, matcher);

        assert.deepStrictEqual(
            {
                markdownOnlyCount: markdownOnlyCells.length,
                renderedMarkdown: generateInteractiveMarkdown(markdownOnlyCells[0]),
                mixedCells
            },
            {
                markdownOnlyCount: 1,
                renderedMarkdown: ['# Title', '', '- item 1', '    - item 2'].join('\n'),
                mixedCells: ['#%% [markdown]\n    \n# Heading\n    ', 'x = 1\nprint(x)']
            }
        );
    });
});
