import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

import {
  CLARIFICATION_PREFIX,
  MARKER_GATED_SECTIONS,
  stripFencedBlocks,
  stripCodeSpans,
  normaliseHeadingText,
  atxLevel2Text,
  setextUnderline,
  findOpenMarkers,
} from '../sdlc/bindings/gh-issue/sdlc.mjs';

describe('findOpenMarkers / code stripping (#46)', () => {
  const M = `${CLARIFICATION_PREFIX} Which one? Recommended: this one.]`;
  const INTAKE = MARKER_GATED_SECTIONS.intake;
  const DESIGN = MARKER_GATED_SECTIONS.design;
  const body = (reqs, extra = '') =>
    `Author text.\n\n## Requirements\n${reqs}\n\n## Acceptance criteria\n- [ ] ok\n${extra}`;

  it('the gated section lists follow the #29 gate', () => {
    assert.equal(CLARIFICATION_PREFIX, '[NEEDS CLARIFICATION:');
    assert.deepEqual([...INTAKE], ['Requirements', 'Acceptance criteria']);
    assert.deepEqual([...DESIGN], ['Requirements', 'Acceptance criteria', 'Implementation plan']);
    assert.ok(Object.isFrozen(MARKER_GATED_SECTIONS));
  });

  it('a prefix in plain prose in a checked section is one hit', () => {
    assert.deepEqual(findOpenMarkers(body(`Some prose ${M}`), INTAKE), [
      { section: 'Requirements', count: 1 },
    ]);
  });

  it('counts per section and sums a repeated heading', () => {
    const b = `## Requirements\n${M} ${M}\n\n## Acceptance criteria\n${M}\n\n## Requirements\n${M}\n`;
    assert.deepEqual(findOpenMarkers(b, INTAKE), [
      { section: 'Requirements', count: 3 },
      { section: 'Acceptance criteria', count: 1 },
    ]);
  });

  it('a prefix inside a single-backtick span is a mention', () => {
    assert.deepEqual(findOpenMarkers(body(`Quote \`${M}\` here.`), INTAKE), []);
  });

  it('a prefix inside a multi-backtick span (holding a single backtick) is a mention', () => {
    assert.deepEqual(findOpenMarkers(body(`Quote \`\` a \` b ${M} \`\` here.`), INTAKE), []);
  });

  it('a prefix inside a backtick fence or a tilde fence is a mention', () => {
    assert.deepEqual(findOpenMarkers(body(`\`\`\`text\n${M}\n\`\`\``), INTAKE), []);
    assert.deepEqual(findOpenMarkers(body(`~~~\n${M}\n~~~`), INTAKE), []);
  });

  it('an unmatched backtick before a plain-prose prefix hides nothing', () => {
    assert.deepEqual(findOpenMarkers(body(`A stray \` backtick then ${M}`), INTAKE), [
      { section: 'Requirements', count: 1 },
    ]);
    // A run of two with only a run of one later: no closer, still literal.
    assert.deepEqual(findOpenMarkers(body(`x \`\` y ${M} z \``), INTAKE), [
      { section: 'Requirements', count: 1 },
    ]);
  });

  it('a prefix after a closed fence is refused; after an unclosed fence it is not', () => {
    assert.deepEqual(findOpenMarkers(body(`\`\`\`\ncode\n\`\`\`\n${M}`), INTAKE), [
      { section: 'Requirements', count: 1 },
    ]);
    assert.deepEqual(findOpenMarkers(body(`\`\`\`\ncode\n${M}`), INTAKE), []);
  });

  it('a fence closes only on the same character at least as long', () => {
    // Longer closer closes.
    assert.deepEqual(findOpenMarkers(body(`\`\`\`\ncode\n\`\`\`\`\`\n${M}`), INTAKE), [
      { section: 'Requirements', count: 1 },
    ]);
    // Shorter closer does not close: the marker stays inside the open fence.
    assert.deepEqual(findOpenMarkers(body(`\`\`\`\`\ncode\n\`\`\`\n${M}`), INTAKE), []);
    // Other character does not close.
    assert.deepEqual(findOpenMarkers(body(`~~~\ncode\n\`\`\`\n${M}`), INTAKE), []);
    // A closer with trailing text is not a closer.
    assert.deepEqual(findOpenMarkers(body(`\`\`\`\ncode\n\`\`\` x\n${M}`), INTAKE), []);
  });

  it('a backtick fence whose info string holds a backtick is not a fence', () => {
    assert.deepEqual(findOpenMarkers(body(`\`\`\`a\`b\n${M}`), INTAKE), [
      { section: 'Requirements', count: 1 },
    ]);
  });

  it('a fence indented 4 or more spaces is not recognised (errs to refusal)', () => {
    // Blank lines keep the two runs in separate paragraphs, so they cannot pair as a span.
    assert.deepEqual(findOpenMarkers(body(`    \`\`\`\n\n${M}\n\n    \`\`\``), INTAKE), [
      { section: 'Requirements', count: 1 },
    ]);
  });

  it('a fence keeps later headings in place (a heading inside a fence is not a heading)', () => {
    const b = `## Requirements\n\`\`\`\n## Implementation plan\n\`\`\`\n${M}\n`;
    assert.deepEqual(findOpenMarkers(b, INTAKE), [{ section: 'Requirements', count: 1 }]);
    assert.equal(stripFencedBlocks('a\n```\nb\n```\nc').split('\n').length, 5);
  });

  it('a prefix only in author text or an unchecked section is not counted', () => {
    assert.deepEqual(findOpenMarkers(`Author ${M}\n\n## Requirements\nfine\n`, INTAKE), []);
    assert.deepEqual(findOpenMarkers(body('fine', `\n## Notes\n${M}\n`), DESIGN), []);
  });

  it('Implementation plan counts on the design list, not the intake list', () => {
    const b = body('fine', `\n## Implementation plan\nStep ${M}\n`);
    assert.deepEqual(findOpenMarkers(b, INTAKE), []);
    assert.deepEqual(findOpenMarkers(b, DESIGN), [{ section: 'Implementation plan', count: 1 }]);
  });

  it('a ### subheading does not end a section; a # or ## heading does', () => {
    assert.deepEqual(findOpenMarkers(body(`### Sub\n${M}`), INTAKE), [
      { section: 'Requirements', count: 1 },
    ]);
    assert.deepEqual(findOpenMarkers(`## Requirements\nok\n# Top\n${M}\n`, INTAKE), []);
  });

  it('a heading matches after normalisation (trailing whitespace trimmed, up to 3 spaces indent)', () => {
    assert.deepEqual(findOpenMarkers(`   ## Requirements   \n${M}\n`, INTAKE), [
      { section: 'Requirements', count: 1 },
    ]);
    assert.deepEqual(findOpenMarkers(`## Requirements extra\n${M}\n`, INTAKE), []);
    assert.deepEqual(findOpenMarkers(`    ## Requirements\n${M}\n`, INTAKE), []);
  });

  it('a long whitespace run is trimmed in linear time (#78)', () => {
    const run = ' '.repeat(60000);
    const timed = (b) => {
      const t0 = performance.now();
      const out = findOpenMarkers(b, INTAKE);
      return { out, ms: performance.now() - t0 };
    };
    // (a) a 60,000-space line followed by `x` inside a gated section.
    const a = timed(`## Requirements\n${run}x\n${M}\n`);
    assert.deepEqual(a.out, [{ section: 'Requirements', count: 1 }]);
    assert.ok(a.ms < 500, `long whitespace line took ${a.ms.toFixed(0)} ms`);
    // (b) a heading with 60,000 trailing spaces still opens its section.
    const b = timed(`## Requirements${run}\n${M}\n`);
    assert.deepEqual(b.out, [{ section: 'Requirements', count: 1 }]);
    assert.ok(b.ms < 500, `heading with trailing whitespace took ${b.ms.toFixed(0)} ms`);
  });

  it('a stray backtick does not pair across a blank line to hide a prose marker', () => {
    const reqs = `One stray \` here.\n\n${M} and later \`code\`.`;
    assert.deepEqual(findOpenMarkers(body(reqs), INTAKE), [{ section: 'Requirements', count: 1 }]);
    assert.equal(stripCodeSpans('a ` b\n\nc ` d'), 'a ` b\n\nc ` d');
    assert.equal(stripCodeSpans('a `x` b ``y`z`` c'), 'a  b  c');
  });

  it('an indented 4-space line is prose, not code (owner-specified)', () => {
    assert.deepEqual(findOpenMarkers(body(`    ${M}`), INTAKE), [
      { section: 'Requirements', count: 1 },
    ]);
  });

  it('handles CRLF bodies', () => {
    const b = body(`\`\`\`\n${M}\n\`\`\`\n${M}`).replace(/\n/g, '\r\n');
    assert.deepEqual(findOpenMarkers(b, INTAKE), [{ section: 'Requirements', count: 1 }]);
  });

  it('an empty or null body returns []', () => {
    assert.deepEqual(findOpenMarkers('', INTAKE), []);
    assert.deepEqual(findOpenMarkers(null, INTAKE), []);
    assert.deepEqual(findOpenMarkers(undefined, DESIGN), []);
  });

  it("this issue's own body passes the guard for intake and design", () => {
    const fixture = fs.readFileSync(
      path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'issue-46-body.md'),
      'utf8',
    );
    assert.ok(fixture.includes(CLARIFICATION_PREFIX), 'fixture must quote the prefix');
    assert.deepEqual(findOpenMarkers(fixture, INTAKE), []);
    assert.deepEqual(findOpenMarkers(fixture, DESIGN), []);
  });

  describe('non-canonical heading spellings (#77)', () => {
    const REQ = [{ section: 'Requirements', count: 1 }];
    const AC = [{ section: 'Acceptance criteria', count: 1 }];

    it('ATX variants open the canonical section', () => {
      assert.deepEqual(findOpenMarkers(`## Requirements ##\n${M}\n`, INTAKE), REQ);
      assert.deepEqual(findOpenMarkers(`## Requirements ###\n${M}\n`, INTAKE), REQ);
      assert.deepEqual(findOpenMarkers(`##  Requirements\n${M}\n`, INTAKE), REQ);
      assert.deepEqual(findOpenMarkers(`##\tRequirements\n${M}\n`, INTAKE), REQ);
      assert.deepEqual(findOpenMarkers(`## requirements\n${M}\n`, INTAKE), REQ);
      assert.deepEqual(findOpenMarkers(`## Acceptance Criteria\n${M}\n`, INTAKE), AC);
      assert.deepEqual(findOpenMarkers(`## Acceptance   criteria\n${M}\n`, INTAKE), AC);
      assert.deepEqual(findOpenMarkers(`## IMPLEMENTATION PLAN\n${M}\n`, DESIGN), [
        { section: 'Implementation plan', count: 1 },
      ]);
    });

    it('setext --- headings open the canonical section', () => {
      assert.deepEqual(findOpenMarkers(`Author.\n\nRequirements\n---\n${M}\n`, INTAKE), REQ);
      assert.deepEqual(findOpenMarkers(`Author.\n\n   Requirements\n   ---\n${M}\n`, INTAKE), REQ);
      assert.deepEqual(findOpenMarkers(`Author.\n\nRequirements\n-\n${M}\n`, INTAKE), REQ);
      assert.deepEqual(
        findOpenMarkers(`Author.\n\nRequirements\n${'-'.repeat(20)}\n${M}\n`, INTAKE),
        REQ,
      );
      assert.deepEqual(findOpenMarkers(`Author.\n\nacceptance criteria\n---\n${M}\n`, INTAKE), AC);
    });

    it('similarly named but different headings are not counted', () => {
      assert.deepEqual(findOpenMarkers(`## Requirements notes\n${M}\n`, INTAKE), []);
      assert.deepEqual(findOpenMarkers(`## Requirements and more\n${M}\n`, INTAKE), []);
      assert.deepEqual(findOpenMarkers(`### Requirements\n${M}\n`, INTAKE), []);
      assert.deepEqual(findOpenMarkers(`## Requirements#\n${M}\n`, INTAKE), []);
      assert.deepEqual(findOpenMarkers(`    ## Requirements\n${M}\n`, INTAKE), []);
      // A level-1 setext heading opens nothing.
      assert.deepEqual(findOpenMarkers(`Author.\n\nRequirements\n===\n${M}\n`, INTAKE), []);
    });

    it('other setext headings, === underlines and thematic breaks do not end a section', () => {
      assert.deepEqual(findOpenMarkers(`## Requirements\nOther\n---\n${M}\n`, INTAKE), REQ);
      assert.deepEqual(findOpenMarkers(`## Requirements\nOther\n===\n${M}\n`, INTAKE), REQ);
      assert.deepEqual(findOpenMarkers(`## Requirements\n\n---\n${M}\n`, INTAKE), REQ);
      const wrapped = '- [ ] first criterion that wraps\nonto a second line\n---\n';
      assert.deepEqual(findOpenMarkers(`## Requirements\n${wrapped}${M}\n`, INTAKE), REQ);
    });

    it('an ATX # or ## heading still ends a section', () => {
      assert.deepEqual(findOpenMarkers(`## Requirements\nok\n## Other\n${M}\n`, INTAKE), []);
      assert.deepEqual(findOpenMarkers(`Requirements\n---\nok\n## Other\n${M}\n`, INTAKE), []);
    });

    it('a heading in a fence or a code span is not a heading', () => {
      assert.deepEqual(findOpenMarkers(`Author.\n\`\`\`\nRequirements\n---\n\`\`\`\n${M}\n`, INTAKE), []);
      assert.deepEqual(findOpenMarkers(`Author.\n\`\`\`\n## requirements ##\n\`\`\`\n${M}\n`, INTAKE), []);
      assert.deepEqual(findOpenMarkers(`## requirements\nQuote \`${M}\` here.\n`, INTAKE), []);
      // `---` right after a fence closer has a blank line above it and opens nothing.
      assert.deepEqual(findOpenMarkers(`Author.\n\`\`\`\nRequirements\n\`\`\`\n---\n${M}\n`, INTAKE), []);
    });

    it('atxLevel2Text, setextUnderline and normaliseHeadingText', () => {
      for (const line of ['#', '###', '##', '##x', '### Requirements', '    ## x', '# x']) {
        assert.equal(atxLevel2Text(line), null, line);
      }
      assert.equal(atxLevel2Text('## ##'), '');
      assert.equal(atxLevel2Text('## Requirements ##'), 'Requirements');
      assert.equal(atxLevel2Text('## Requirements\t###'), 'Requirements');
      assert.equal(atxLevel2Text('##\tRequirements'), 'Requirements');
      assert.equal(atxLevel2Text('   ## Requirements'), 'Requirements');
      assert.equal(atxLevel2Text('## Requirements#'), 'Requirements#');
      assert.equal(atxLevel2Text('## C# notes'), 'C# notes');
      assert.equal(setextUnderline('---'), '-');
      assert.equal(setextUnderline('   ==='), '=');
      assert.equal(setextUnderline('-'), '-');
      assert.equal(setextUnderline('- - -'), null);
      assert.equal(setextUnderline('    ---'), null);
      assert.equal(setextUnderline('-=-'), null);
      assert.equal(setextUnderline(''), null);
      assert.equal(normaliseHeadingText(' Acceptance\t Criteria '), 'acceptance criteria');
    });

    it('heading normalisation is linear time (#78)', () => {
      const run = ' '.repeat(60000);
      const timed = (b) => {
        const t0 = performance.now();
        const out = findOpenMarkers(b, INTAKE);
        return { out, ms: performance.now() - t0 };
      };
      const a = timed(`## Requirements${run}x\n${M}\n`);
      assert.deepEqual(a.out, []);
      assert.ok(a.ms < 500, `long heading took ${a.ms.toFixed(0)} ms`);
      const b = timed(`## ${run}#x\n${M}\n`);
      assert.deepEqual(b.out, []);
      assert.ok(b.ms < 500, `long closing-run heading took ${b.ms.toFixed(0)} ms`);
      const c = timed(`## Requirements${run}##\n${M}\n`);
      assert.deepEqual(c.out, REQ);
      assert.ok(c.ms < 500, `long heading before a closer took ${c.ms.toFixed(0)} ms`);
    });
  });
});
