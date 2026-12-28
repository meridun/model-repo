// Tests for scripts/report-read-cost.mjs: what each pipeline reader loads, and how big it is.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildReport, countText, formatTable, readerFiles, resolveProfile,
} from '../scripts/report-read-cost.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SCRIPT = 'scripts/report-read-cost.mjs';
const LANES = ['intake', 'design', 'build', 'verify', 'audit', 'ship'];
const READERS = ['dispatcher', 'focused', 'attended', ...LANES.map((lane) => `worker:${lane}`)];

const profileText = (binding, agent = '`acme-worker`') => [
  '## Keys', '', 'Required:', '',
  '| Key | Value | Meaning |', '|---|---|---|',
  `| \`BINDING\` | ${binding} | which binding |`,
  `| \`WORKER_AGENT\` | ${agent} | the worker agent |`, '',
].join('\n');

const write = (root, rel, text) => {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

/** Runs `fn` on an empty temporary directory, removed afterwards. */
function withTemp(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'read-cost-'));
  try {
    return fn(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/** Runs `fn` on a temporary tree: the script, its helper module and one-line prompt files. */
function withTree({ linksDispatcher = true, hasDispatcher = true } = {}, fn) {
  return withTemp((root) => {
    for (const rel of [SCRIPT, 'scripts/check-meta-drift.mjs']) {
      write(root, rel, fs.readFileSync(path.join(ROOT, rel)));
    }
    write(root, 'package.json', '{"type":"module"}\n');
    write(root, '.sdlc/PROFILE.md', profileText('`gh-issue`'));
    write(root, '.github/agents/acme-worker.agent.md', 'agent\n');
    const link = linksDispatcher ? 'See [`DISPATCHER.md`](DISPATCHER.md).\n' : 'No link.\n';
    write(root, 'sdlc/bindings/gh-issue/BINDING.md', link);
    if (hasDispatcher) write(root, 'sdlc/bindings/gh-issue/DISPATCHER.md', 'ops\n');
    for (const name of ['README', 'dispatch', 'focus', 'attended', ...LANES.map((l) => `lanes/${l}`)]) {
      write(root, `sdlc/${name}.md`, `${name}\n`);
    }
    return fn(root);
  });
}

const run = (root, ...args) => spawnSync(process.execPath, [path.join(root, SCRIPT), ...args], {
  cwd: root, encoding: 'utf8',
});

describe('countText', () => {
  it('counts CRLF and LF forms of one text the same', () => {
    assert.deepEqual(countText('one\ntwo\n'), { lines: 2, chars: 8 });
    assert.deepEqual(countText('one\r\ntwo\r\n'), { lines: 2, chars: 8 });
  });

  it('counts a code point as one character', () => {
    assert.deepEqual(countText('\u00e9\u{1F600}\n'), { lines: 1, chars: 3 });
  });

  it('adds no line for a final newline', () => {
    assert.equal(countText('one\ntwo').lines, 2);
    assert.equal(countText('one\ntwo\n').lines, 2);
  });
});

describe('readerFiles', () => {
  const given = { profilePath: '.sdlc/PROFILE.md', binding: 'gh-issue', workerAgent: 'acme-worker' };

  it('lists the files of each reader in read order', () => {
    const common = ['sdlc/README.md', '.sdlc/PROFILE.md', 'sdlc/bindings/gh-issue/BINDING.md'];
    const dispatcher = [...common, 'sdlc/bindings/gh-issue/DISPATCHER.md', 'sdlc/dispatch.md'];
    assert.deepEqual(readerFiles({ ...given, hasDispatcher: true }), [
      { reader: 'dispatcher', files: dispatcher },
      { reader: 'focused', files: [...dispatcher, 'sdlc/focus.md'] },
      { reader: 'attended', files: [...dispatcher, 'sdlc/focus.md', 'sdlc/attended.md'] },
      ...LANES.map((lane) => ({
        reader: `worker:${lane}`,
        files: ['.github/agents/acme-worker.agent.md', ...common, `sdlc/lanes/${lane}.md`],
      })),
    ]);
  });

  it('leaves DISPATCHER.md out when the binding has none', () => {
    const readers = readerFiles({ ...given, hasDispatcher: false });
    assert.equal(readers.length, READERS.length);
    assert.deepEqual(readers.flatMap((r) => r.files).filter((f) => f.endsWith('DISPATCHER.md')), []);
  });

  it('adds the binding that ado-pbi inherits from', () => {
    const readers = readerFiles({ ...given, binding: 'ado-pbi', hasDispatcher: false });
    assert.equal(readers.length, READERS.length);
    for (const { reader, files } of readers) {
      const at = files.indexOf('sdlc/bindings/ado-pbi/BINDING.md');
      assert.ok(at >= 0, `${reader} does not load the bound binding`);
      assert.equal(files[at + 1], 'sdlc/bindings/ado-feature/BINDING.md', reader);
    }
  });
});

describe('resolveProfile', () => {
  it('prefers the instance profile over the template', () => withTemp((root) => {
    write(root, 'sdlc/PROFILE.md', profileText('`ado-feature`', '`other-worker`'));
    assert.deepEqual(resolveProfile(root), {
      path: 'sdlc/PROFILE.md', binding: 'ado-feature', workerAgent: 'other-worker',
    });
    write(root, '.sdlc/PROFILE.md', profileText('`gh-issue`'));
    assert.deepEqual(resolveProfile(root), {
      path: '.sdlc/PROFILE.md', binding: 'gh-issue', workerAgent: 'acme-worker',
    });
  }));

  it('refuses a blank or path-shaped value, naming the file and the key', () => withTemp((root) => {
    for (const value of ['', '``', '`../../etc`', '`a/b`', '`a\\b`', '`..`']) {
      write(root, '.sdlc/PROFILE.md', profileText(value));
      assert.throws(() => resolveProfile(root), /\.sdlc\/PROFILE\.md.*BINDING/, `accepted ${value}`);
    }
    write(root, '.sdlc/PROFILE.md', profileText('`gh-issue`', '`../agent`'));
    assert.throws(() => resolveProfile(root), /\.sdlc\/PROFILE\.md.*WORKER_AGENT/);
  }));

  it('names the profile when there is none', () => withTemp((root) => {
    assert.throws(() => resolveProfile(root), /sdlc\/PROFILE\.md/);
  }));
});

describe('report', () => {
  it('carries the same figures in the table and the report object', () => withTree({}, (root) => {
    const report = buildReport(root);
    assert.deepEqual(report.readers.map((r) => r.reader), READERS);
    const expected = [];
    for (const { reader, files, lines, chars } of report.readers) {
      assert.equal(lines, files.reduce((sum, f) => sum + f.lines, 0), reader);
      assert.equal(chars, files.reduce((sum, f) => sum + f.chars, 0), reader);
      for (const f of files) expected.push([reader, f.path, String(f.lines), String(f.chars)]);
      expected.push([reader, 'total', String(lines), String(chars)]);
    }
    const rows = formatTable(report).trim().split('\n')
      .map((line) => line.split('|').slice(1, -1).map((cell) => cell.replace(/[*`]/g, '').trim()));
    assert.deepEqual(rows[0], ['Reader', 'File', 'Lines', 'Characters']);
    assert.deepEqual(rows.slice(2), expected);
  }));
});

describe('command', () => {
  it('reports this tree with figures equal to an independent count', () => {
    const res = run(ROOT, '--json');
    assert.equal(res.status, 0, res.stderr);
    const { readers } = JSON.parse(res.stdout || '{"readers":[]}');
    assert.deepEqual(readers.map((r) => r.reader), READERS);
    for (const { files } of readers) {
      for (const { path: rel, lines, chars } of files) {
        const bytes = fs.readFileSync(path.join(ROOT, rel));
        const newlines = bytes.filter((b) => b === 0x0a).length;
        const unterminated = bytes.at(-1) === 0x0a ? 0 : 1;
        const text = new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes).replaceAll('\r\n', '\n');
        assert.equal(lines, newlines + unterminated, `${rel} lines`);
        assert.equal(chars, [...text].length, `${rel} characters`);
      }
    }
  });

  it('prints the table by default', () => withTree({}, (root) => {
    const res = run(root);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /^\| Reader \| File \| Lines \| Characters \|\n/);
  }));

  for (const missing of ['sdlc/lanes/build.md', 'sdlc/bindings/gh-issue/DISPATCHER.md']) {
    it(`fails and names a missing ${path.posix.basename(missing)}`, () => withTree({}, (root) => {
      fs.rmSync(path.join(root, missing));
      for (const args of [[], ['--json']]) {
        const res = run(root, ...args);
        assert.equal(res.status, 1);
        assert.match(res.stderr, /^report-read-cost: /);
        assert.ok(res.stderr.includes(missing), res.stderr);
        assert.equal(res.stdout, '');
      }
    }));
  }

  it('names every missing file at once', () => withTree({}, (root) => {
    const missing = ['sdlc/focus.md', 'sdlc/lanes/ship.md'];
    for (const rel of missing) fs.rmSync(path.join(root, rel));
    const res = run(root);
    assert.equal(res.status, 1);
    for (const rel of missing) assert.ok(res.stderr.includes(rel), res.stderr);
  }));

  it('accepts a binding that ships no DISPATCHER.md', () => {
    withTree({ linksDispatcher: false, hasDispatcher: false }, (root) => {
      const res = run(root, '--json');
      assert.equal(res.status, 0, res.stderr);
      assert.ok(res.stdout.includes('sdlc/bindings/gh-issue/BINDING.md'));
      assert.ok(!res.stdout.includes('DISPATCHER.md'));
    });
  });

  it('never fails on size', () => withTree({}, (root) => {
    write(root, 'sdlc/README.md', 'line\n'.repeat(100_000));
    const res = run(root, '--json');
    assert.equal(res.status, 0, res.stderr);
    const { readers } = JSON.parse(res.stdout || '{"readers":[]}');
    assert.ok(readers[0]?.lines > 100_000, 'the large file is not counted');
  }));
});
