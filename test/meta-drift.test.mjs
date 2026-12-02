import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  cavemanHookMatchesL1,
  CLARIFICATION_MARKER,
  CLARIFICATION_MARKER_FILES,
  CLARIFICATION_MENTION_ANCHOR,
  exceedsLineCap,
  extractCavemanHookRule,
  extractCavemanSection,
  fileLineCount,
  filesMissingMarker,
  findIndexEolViolations,
  L1_LINE_CAP,
  SKILL_LINE_CAP,
} from '../scripts/check-meta-drift.mjs';

const RULE = 'Terse by default. No recap unless asked.';
const l1 = `# L1\n\n## Tone\n\nx\n\n## Caveman mode\n\nTerse by default. No recap\nunless asked.\nWired as a hook.\n\n## graphify\n\ny\n`;
const settings = (rule) => ({
  hooks: {
    UserPromptSubmit: [
      {
        hooks: [
          {
            type: 'command',
            command: `echo '{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"Caveman mode: ${rule}"}}'`,
          },
        ],
      },
    ],
  },
});

test('extractCavemanSection returns only the caveman section', () => {
  const section = extractCavemanSection(l1);
  assert.match(section, /Terse by default/);
  assert.doesNotMatch(section, /graphify/);
  assert.equal(extractCavemanSection('# nothing here'), null);
});

test('extractCavemanHookRule pulls the rule text after the prefix', () => {
  assert.equal(extractCavemanHookRule(settings(RULE)), RULE);
  assert.equal(extractCavemanHookRule({ hooks: {} }), null);
});

test('cavemanHookMatchesL1 is whitespace-insensitive and detects drift', () => {
  assert.equal(cavemanHookMatchesL1(l1, settings(RULE)), true);
  assert.equal(cavemanHookMatchesL1(l1, settings('Terse by default. No recap ever.')), false);
});

test('findIndexEolViolations reports i/crlf and i/mixed paths only', () => {
  const records = [
    'i/lf    w/crlf  attr/text=auto eol=lf\tREADME.md',
    'i/crlf  w/crlf  attr/                \tdocs/win file.md',
    'i/mixed w/mixed attr/                \tscripts/mixed.mjs',
    'i/none  w/none  attr/                \tempty.txt',
    'i/-text w/-text attr/                \timage.png',
    '',
  ];
  assert.deepEqual(findIndexEolViolations(records.join('\0')), [
    'docs/win file.md',
    'scripts/mixed.mjs',
  ]);
  assert.deepEqual(findIndexEolViolations(''), []);
});

const lines = (n) => `${Array.from({ length: n }, (_, i) => `line ${i + 1}`).join('\n')}\n`;

test('fileLineCount ignores one trailing newline and treats CRLF like LF', () => {
  assert.equal(fileLineCount('a\nb\nc\n'), 3);
  assert.equal(fileLineCount('a\nb\nc'), 3);
  assert.equal(fileLineCount('a\r\nb\r\nc\r\n'), 3);
  assert.equal(fileLineCount(''), 1);
});

test('exceedsLineCap passes at the limit and fails one line over', () => {
  assert.equal(exceedsLineCap(lines(L1_LINE_CAP), L1_LINE_CAP), false);
  assert.equal(exceedsLineCap(lines(L1_LINE_CAP + 1), L1_LINE_CAP), true);
});

test('line caps match the limits the doc tiers state', () => {
  assert.equal(L1_LINE_CAP, 100);
  assert.equal(SKILL_LINE_CAP, 400);
});

test('the live L1 file is within the L1 cap', () => {
  const raw = readFileSync(new URL('../.github/copilot-instructions.md', import.meta.url), 'utf8');
  assert.equal(exceedsLineCap(raw, L1_LINE_CAP), false, `L1 is ${fileLineCount(raw)} lines`);
});

test('filesMissingMarker returns only entries lacking the marker', () => {
  const entries = [
    { path: 'a.md', text: 'x [NEEDS CLARIFICATION: q? Recommended: r] y' },
    { path: 'b.md', text: 'no marker here' },
    { path: 'c.md', text: 'see [NEEDS CLARIFICATION:' },
  ];
  assert.deepEqual(filesMissingMarker(entries, CLARIFICATION_MARKER), ['b.md']);
  assert.deepEqual(filesMissingMarker([], CLARIFICATION_MARKER), []);
});

test('filesMissingMarker matches the literal prefix, not a near miss', () => {
  const entries = [
    { path: 'no-colon.md', text: 'a [NEEDS CLARIFICATION] b' },
    { path: 'lower.md', text: 'a [needs clarification: q] b' },
  ];
  assert.deepEqual(filesMissingMarker(entries, CLARIFICATION_MARKER), ['no-colon.md', 'lower.md']);
});

test('CLARIFICATION_MARKER_FILES lists the README and the intake and design lanes', () => {
  assert.equal(CLARIFICATION_MARKER, '[NEEDS CLARIFICATION:');
  assert.deepEqual(CLARIFICATION_MARKER_FILES, [
    'sdlc/README.md',
    'sdlc/lanes/intake.md',
    'sdlc/lanes/design.md',
  ]);
});

test('the live core files carry the clarification marker', () => {
  const entries = CLARIFICATION_MARKER_FILES.map((p) => ({
    path: p,
    text: readFileSync(new URL(`../${p}`, import.meta.url), 'utf8'),
  }));
  assert.equal(entries.length, 3);
  assert.deepEqual(filesMissingMarker(entries, CLARIFICATION_MARKER), []);
});

test('CLARIFICATION_MENTION_ANCHOR is the mention-rule phrase', () => {
  assert.equal(CLARIFICATION_MENTION_ANCHOR, 'mention, not a marker');
});

test('the live core files state the mention rule', () => {
  const entries = CLARIFICATION_MARKER_FILES.map((p) => ({
    path: p,
    text: readFileSync(new URL(`../${p}`, import.meta.url), 'utf8'),
  }));
  assert.equal(entries.length, 3);
  assert.deepEqual(filesMissingMarker(entries, CLARIFICATION_MENTION_ANCHOR), []);
});
