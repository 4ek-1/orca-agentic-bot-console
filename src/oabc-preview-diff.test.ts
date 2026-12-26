import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OABC_PREVIEW_DIFF_LIMITS, buildOabcPreviewFileDiff, createOabcPreviewDiffBudget,
  oabcPreviewDiffBudgetExhausted, oabcPreviewTextSide, type OabcPreviewDiffSide,
} from './oabc-write-routes';

const text = (value: string): OabcPreviewDiffSide => ({ kind: 'text', text: value });
const absent: OabcPreviewDiffSide = { kind: 'absent' };

test('normal text diff emits accurate context, remove and add lines with line numbers', () => {
  const diff = buildOabcPreviewFileDiff(
    text('alpha\nbeta\ngamma\ndelta\n'),
    text('alpha\nbeta changed\ngamma\ndelta\nepsilon\n'),
  );
  assert.equal(diff.available, true);
  assert.equal(diff.truncated, false);
  assert.equal(diff.redactedLines, 0);
  assert.equal(diff.reason, undefined);
  assert.equal(diff.hunks.length, 1);
  const hunk = diff.hunks[0];
  assert.equal(hunk.oldStart, 1);
  assert.equal(hunk.oldLines, 4);
  assert.equal(hunk.newStart, 1);
  assert.equal(hunk.newLines, 5);
  assert.deepEqual(
    hunk.lines.map((line) => [line.type, line.oldLine, line.newLine, line.text]),
    [
      ['context', 1, 1, 'alpha'],
      ['remove', 2, null, 'beta'],
      ['add', null, 2, 'beta changed'],
      ['context', 3, 3, 'gamma'],
      ['context', 4, 4, 'delta'],
      ['add', null, 5, 'epsilon'],
    ],
  );
});

test('crlf text diffs like lf and unchanged text has no hunks', () => {
  const changed = buildOabcPreviewFileDiff(text('a\r\nb\r\n'), text('a\r\nc\r\n'));
  assert.equal(changed.hunks.length, 1);
  assert.deepEqual(
    changed.hunks[0].lines.map((line) => [line.type, line.oldLine, line.newLine, line.text]),
    [
      ['context', 1, 1, 'a'],
      ['remove', 2, null, 'b'],
      ['add', null, 2, 'c'],
    ],
  );
  const same = buildOabcPreviewFileDiff(text('a\nb\n'), text('a\nb\n'));
  assert.equal(same.available, true);
  assert.equal(same.truncated, false);
  assert.deepEqual(same.hunks, []);
});

test('absence is represented cleanly as all added or all removed lines', () => {
  const added = buildOabcPreviewFileDiff(absent, text('one\ntwo\n'));
  assert.equal(added.available, true);
  assert.equal(added.hunks.length, 1);
  assert.equal(added.hunks[0].oldStart, 0);
  assert.equal(added.hunks[0].oldLines, 0);
  assert.equal(added.hunks[0].newStart, 1);
  assert.equal(added.hunks[0].newLines, 2);
  assert.deepEqual(
    added.hunks[0].lines.map((line) => [line.type, line.oldLine, line.newLine, line.text]),
    [['add', null, 1, 'one'], ['add', null, 2, 'two']],
  );

  const removed = buildOabcPreviewFileDiff(text('one\ntwo\n'), absent);
  assert.equal(removed.available, true);
  assert.equal(removed.hunks.length, 1);
  assert.equal(removed.hunks[0].oldStart, 1);
  assert.equal(removed.hunks[0].oldLines, 2);
  assert.equal(removed.hunks[0].newStart, 0);
  assert.equal(removed.hunks[0].newLines, 0);
  assert.deepEqual(
    removed.hunks[0].lines.map((line) => [line.type, line.oldLine, line.newLine, line.text]),
    [['remove', 1, null, 'one'], ['remove', 2, null, 'two']],
  );

  const bothAbsent = buildOabcPreviewFileDiff(absent, absent);
  assert.equal(bothAbsent.available, true);
  assert.equal(bothAbsent.truncated, false);
  assert.deepEqual(bothAbsent.hunks, []);
});

test('single-line and multiline secret matches are completely hidden in before and after text', () => {
  const before = [
    'safe before line',
    'token:',
    '  beforeSecretValue12345',
    'api_key: singleBeforeSecret67890',
    'password: approvedBeforeSecret11223',
    'tail before',
  ].join('\n') + '\n';
  const after = [
    'safe after line',
    'token:',
    '  afterSecretValue98765',
    'api_key: singleAfterSecret67890',
    'password: approvedAfterSecret11223',
    'tail after',
  ].join('\n') + '\n';
  const diff = buildOabcPreviewFileDiff(text(before), text(after));
  const serialized = JSON.stringify(diff);
  for (const secret of [
    'beforeSecretValue12345', 'afterSecretValue98765',
    'singleBeforeSecret67890', 'singleAfterSecret67890',
    'approvedBeforeSecret11223', 'approvedAfterSecret11223',
    'token:', 'api_key:', 'password:',
  ]) {
    assert.equal(serialized.includes(secret), false, `leaked ${secret}`);
  }
  const emitted = diff.hunks.flatMap((hunk) => hunk.lines);
  assert.ok(emitted.length > 0);
  assert.ok(diff.redactedLines >= 4);
  for (const line of emitted) {
    const touchesHidden = (line.oldLine !== null && [2, 3, 4, 5].includes(line.oldLine))
      || (line.newLine !== null && [2, 3, 4, 5].includes(line.newLine));
    if (!touchesHidden) continue;
    assert.equal(line.redacted, true);
    assert.equal(Object.prototype.hasOwnProperty.call(line, 'text'), false);
  }
  assert.ok(emitted.some((line) => line.text === 'safe before line'));
  assert.ok(emitted.some((line) => line.text === 'safe after line'));
});

test('binary and unreadable sides never crash and are reported without line text', () => {
  assert.deepEqual(oabcPreviewTextSide(Buffer.from('safe\n', 'utf8')), { kind: 'text', text: 'safe\n' });
  assert.deepEqual(oabcPreviewTextSide(Buffer.from([0xff, 0xfe])), { kind: 'binary' });
  assert.deepEqual(oabcPreviewTextSide(Buffer.from([0x00, 0x41])), { kind: 'binary' });

  const binary = buildOabcPreviewFileDiff(oabcPreviewTextSide(Buffer.from([0xff, 0xfe])), text('after\n'));
  assert.equal(binary.available, false);
  assert.equal(binary.reason, 'binary');
  assert.equal(binary.truncated, false);
  assert.deepEqual(binary.hunks, []);
  assert.equal(binary.redactedLines, 0);

  const unreadable = buildOabcPreviewFileDiff({ kind: 'unreadable' }, text('after\n'));
  assert.equal(unreadable.available, false);
  assert.equal(unreadable.reason, 'unreadable');
  assert.equal(unreadable.truncated, false);
  assert.deepEqual(unreadable.hunks, []);

  const afterBinary = buildOabcPreviewFileDiff(text('before\n'), oabcPreviewTextSide(Buffer.from([0x01])));
  assert.equal(afterBinary.available, false);
  assert.equal(afterBinary.reason, 'binary');

  const changed = buildOabcPreviewFileDiff({ kind: 'changed' }, text('after\n'));
  assert.equal(changed.available, false);
  assert.equal(changed.reason, 'changed');
  assert.equal(changed.truncated, false);
  assert.deepEqual(changed.hunks, []);
});

test('large diffs are bounded per file with truncated flag and long lines capped', () => {
  const before = 'before\n'.repeat(50);
  const after = 'after\n'.repeat(50);
  const budget = createOabcPreviewDiffBudget({ maxLinesPerFile: 12, maxHunksPerFile: 2 });
  const diff = buildOabcPreviewFileDiff(text(before), text(after), budget);
  assert.equal(diff.available, true);
  assert.equal(diff.truncated, true);
  assert.equal(diff.reason, 'limit');
  assert.equal(budget.truncated, true);
  const emitted = diff.hunks.flatMap((hunk) => hunk.lines);
  assert.ok(emitted.length > 0);
  assert.ok(emitted.length <= 12);
  assert.ok(diff.hunks.length <= 2);

  const long = buildOabcPreviewFileDiff(
    text(''), text('x'.repeat(80) + '\n'), createOabcPreviewDiffBudget({ maxLineChars: 7 }),
  );
  assert.equal(long.truncated, true);
  assert.equal(long.reason, 'limit');
  const line = long.hunks[0].lines[0];
  assert.equal(line.text, 'xxxxxxx');
  assert.equal(line.textTruncated, true);
});

test('total diff budget bounds multiple files and oversized inputs fail closed with truncated flag', () => {
  const budget = createOabcPreviewDiffBudget({ maxLinesPerFile: 10, maxTotalLines: 6 });
  const first = buildOabcPreviewFileDiff(text('a1\na2\n'), text('b1\nb2\n'), budget);
  assert.equal(first.truncated, false);
  assert.equal(first.hunks.flatMap((hunk) => hunk.lines).length, 4);
  assert.equal(budget.lines, 4);
  const second = buildOabcPreviewFileDiff(text('c1\nc2\n'), text('d1\nd2\n'), budget);
  assert.equal(second.truncated, true);
  assert.equal(second.reason, 'limit');
  assert.equal(budget.truncated, true);
  assert.equal(budget.lines, 6);
  const third = buildOabcPreviewFileDiff(text('e1\n'), text('f1\n'), budget);
  assert.equal(third.truncated, true);
  assert.equal(third.hunks.length, 0);

  const oversizedBudget = createOabcPreviewDiffBudget({ maxInputLinesPerSide: 2 });
  const oversized = buildOabcPreviewFileDiff(text('a\nb\nc\n'), text('d\n'), oversizedBudget);
  assert.equal(oversized.available, false);
  assert.equal(oversized.reason, 'too-large');
  assert.equal(oversized.truncated, true);
  assert.equal(oversizedBudget.truncated, true);

  const charBudget = createOabcPreviewDiffBudget({ maxInputCharsPerSide: 4 });
  const tooManyChars = buildOabcPreviewFileDiff(text('12345'), text('abcde'), charBudget);
  assert.equal(tooManyChars.available, false);
  assert.equal(tooManyChars.reason, 'too-large');
  assert.equal(tooManyChars.truncated, true);
});

test('coarse fallback over the edit distance bound stays deterministic and bounded', () => {
  const before = Array.from({ length: 40 }, (_, index) => `old line ${index}`).join('\n') + '\n';
  const after = Array.from({ length: 40 }, (_, index) => `new line ${index}`).join('\n') + '\n';
  const options = { maxEditDistance: 5, maxLinesPerFile: 10 };
  const first = buildOabcPreviewFileDiff(text(before), text(after), createOabcPreviewDiffBudget(options));
  const second = buildOabcPreviewFileDiff(text(before), text(after), createOabcPreviewDiffBudget(options));
  assert.deepEqual(first, second);
  assert.equal(first.truncated, true);
  assert.equal(first.reason, 'limit');
  const emitted = first.hunks.flatMap((hunk) => hunk.lines);
  assert.ok(emitted.length > 0);
  assert.ok(emitted.length <= 10);
  assert.ok(OABC_PREVIEW_DIFF_LIMITS.maxLinesPerFile >= 10);
});

test('cross-side protected values hide unmatched add and remove lines on both sides', () => {
  const secret = 'OppositeSideSecretValue98765';
  const before = `header\ntoken:\n  ${secret}\nfooter\n`;
  const after = `header\ntoken: xx\n  ${secret} appended\nfooter\n`;
  assert.equal(scanSecretMatched(after), false);
  const diff = buildOabcPreviewFileDiff(text(before), text(after));
  const serialized = JSON.stringify(diff);
  assert.equal(serialized.includes(secret), false);
  const emitted = diff.hunks.flatMap((hunk) => hunk.lines);
  assert.ok(emitted.some((line) => line.type === 'add' && line.redacted === true));
  assert.equal(emitted.some((line) => typeof line.text === 'string' && line.text.includes(secret)), false);

  const reverseAfter = `header\ntoken: xx\n  ${secret}\nfooter\n`;
  const removedDiff = buildOabcPreviewFileDiff(text(`header\ntoken:\n  ${secret}\nfooter\n`), text(reverseAfter));
  assert.equal(JSON.stringify(removedDiff).includes(secret), false);

  const punctuatedSecret = 'PunctUnitSecretValue12345';
  const punctuatedBefore = `header\npassword:\n  ${punctuatedSecret}.\nfooter\n`;
  const punctuatedAfter = `header\npassword: xx\n  ${punctuatedSecret}\nfooter\n`;
  assert.equal(scanSecretMatched(punctuatedBefore), true);
  assert.equal(scanSecretMatched(punctuatedAfter), false);
  const punctuatedDiff = buildOabcPreviewFileDiff(text(punctuatedBefore), text(punctuatedAfter));
  assert.equal(JSON.stringify(punctuatedDiff).includes(punctuatedSecret), false);
  const punctuatedLines = punctuatedDiff.hunks.flatMap((hunk) => hunk.lines);
  assert.ok(punctuatedLines.some((line) => line.type === 'add' && line.redacted === true));
  assert.equal(punctuatedLines.some((line) => typeof line.text === 'string' && line.text.includes(punctuatedSecret)), false);
});

function scanSecretMatched(value: string): boolean {
  const backupModule = require('./oabc-backup') as { scanSecretText: (input: string) => { matched: boolean } };
  return backupModule.scanSecretText(value).matched;
}

test('input limits and exhausted budgets are enforced before the secret scanner runs', () => {
  const backupModule = require('./oabc-backup') as { scanSecretText: typeof import('./oabc-backup').scanSecretText };
  const original = backupModule.scanSecretText;
  let calls = 0;
  backupModule.scanSecretText = ((input: string) => {
    calls += 1;
    return original(input);
  }) as typeof original;
  try {
    const charBudget = createOabcPreviewDiffBudget({ maxInputCharsPerSide: 4 });
    const tooManyChars = buildOabcPreviewFileDiff(text('12345'), text('abcde'), charBudget);
    assert.equal(tooManyChars.available, false);
    assert.equal(tooManyChars.reason, 'too-large');
    assert.equal(calls, 0);

    const lineBudget = createOabcPreviewDiffBudget({ maxInputLinesPerSide: 2 });
    const tooManyLines = buildOabcPreviewFileDiff(text('a\nb\nc\n'), text('d\n'), lineBudget);
    assert.equal(tooManyLines.reason, 'too-large');
    assert.equal(calls, 0);

    const byteBudget = createOabcPreviewDiffBudget({ maxInputBytesPerSide: 3, maxInputCharsPerSide: 100 });
    const tooManyBytes = buildOabcPreviewFileDiff(text('\u00e9\u00e9'), text('aa'), byteBudget);
    assert.equal(tooManyBytes.reason, 'too-large');
    assert.equal(calls, 0);

    const budget = createOabcPreviewDiffBudget({ maxTotalLines: 2 });
    const filled = buildOabcPreviewFileDiff(text('a\n'), text('b\n'), budget);
    assert.equal(filled.truncated, false);
    assert.equal(budget.lines, 2);
    assert.equal(oabcPreviewDiffBudgetExhausted(budget), true);
    assert.equal(calls, 2);
    calls = 0;
    const changed = buildOabcPreviewFileDiff(text('c\n'), text('d\n'), budget);
    assert.equal(changed.available, false);
    assert.equal(changed.reason, 'limit');
    assert.equal(changed.truncated, true);
    assert.deepEqual(changed.hunks, []);
    assert.equal(calls, 0);
    assert.equal(budget.truncated, true);
  } finally {
    backupModule.scanSecretText = original;
  }
});

test('unchanged files under an exhausted budget stay untruncated and terminal newline changes are visible', () => {
  const budget = createOabcPreviewDiffBudget({ maxTotalLines: 2 });
  const filled = buildOabcPreviewFileDiff(text('a\n'), text('b\n'), budget);
  assert.equal(filled.truncated, false);
  assert.equal(oabcPreviewDiffBudgetExhausted(budget), true);
  const unchanged = buildOabcPreviewFileDiff(text('same\n'), text('same\n'), budget);
  assert.equal(unchanged.available, true);
  assert.equal(unchanged.truncated, false);
  assert.deepEqual(unchanged.hunks, []);
  assert.equal(budget.truncated, false);
  const changed = buildOabcPreviewFileDiff(text('c\n'), text('d\n'), budget);
  assert.equal(changed.available, false);
  assert.equal(changed.reason, 'limit');
  assert.equal(changed.truncated, true);
  assert.equal(budget.truncated, true);

  const addedNewline = buildOabcPreviewFileDiff(text('a'), text('a\n'));
  assert.equal(addedNewline.truncated, false);
  assert.equal(addedNewline.hunks.length, 1);
  assert.deepEqual(
    addedNewline.hunks[0].lines.map((line) => [line.type, line.oldLine, line.newLine, line.text]),
    [['remove', 1, null, 'a'], ['add', null, 1, 'a']],
  );
  const removedNewline = buildOabcPreviewFileDiff(text('a\n'), text('a'));
  assert.equal(removedNewline.hunks.length, 1);
  const normalized = buildOabcPreviewFileDiff(text('a\r\n'), text('a\n'));
  assert.equal(normalized.hunks.length, 0);
});
