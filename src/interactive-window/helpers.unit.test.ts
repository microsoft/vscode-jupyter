// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { assert } from 'chai';
import { generateInteractiveMarkdown } from './helpers';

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
});
