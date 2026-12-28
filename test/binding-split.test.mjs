// The gh-issue binding is split by reader: BINDING.md is read by every lane worker, DISPATCHER.md
// only by the dispatcher (and a human, for `vouch`). These tests hold the split together: each
// operation has one home, and whatever worker-facing text tells a worker to run is explained in
// BINDING.md. They read files only.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolveReaders } from '../scripts/report-read-cost.mjs';

const pathOf = (rel) => fileURLToPath(new URL(`../${rel}`, import.meta.url));
const read = (rel) => fs.readFileSync(pathOf(rel), 'utf8').replace(/\r\n/g, '\n');

const BINDING = read('sdlc/bindings/gh-issue/BINDING.md');
const DISPATCHER_PATH = 'sdlc/bindings/gh-issue/DISPATCHER.md';
// A missing file reads as empty, so the cases below fail on their own assertion, not on an import.
const DISPATCHER = fs.existsSync(pathOf(DISPATCHER_PATH)) ? read(DISPATCHER_PATH) : '';
const CONTRACT = read('sdlc/bindings/README.md');

const WORKER_FILES = [
  'sdlc/README.md',
  ...fs.readdirSync(pathOf('sdlc/lanes')).filter((f) => f.endsWith('.md')).sort()
    .map((f) => `sdlc/lanes/${f}`),
  '.github/agents/sdlc-worker.agent.md',
  '.sdlc/PROFILE.md',
];

// Operations the worker text mentions but no lane worker performs. `release` is deliberately not
// here: the README has a worker drop its own lock when `git worktree add` fails.
const NOT_WORKER_OPS = {
  retry: 'README CLAIM only explains a hold the dispatcher set',
  'held-finding': 'README Discoveries says the dispatcher writes the private sink',
  garden: 'README How to run describes the dispatcher\'s Step 0c',
  vouch: 'human only; the profile mentions it',
};

// CLI commands a lane worker runs, or relies on the explanation of.
const WORKER_COMMANDS = {
  context: 'README bounce cap; the `read` and `history` ops',
  thread: 'the trust-filtered issue text every lane reads',
  sweep: 'intake\'s close sweep',
  lanes: 'the `snapshot` op on a manual run',
  'dup-check': 'the `dup-search` op',
  deps: 'intake runs `dep-migrate`',
  claim: 'README CLAIM',
  emit: 'README EMIT',
  discover: 'README Discoveries',
  comment: 'protocol traffic',
  release: 'README worktree isolation: drop your own lock',
  worktree: 'README worktree isolation',
  'node-modules': 'README shared install: a worker may run it with --apply',
  mint: 'a manual run mints its own run-id',
};

/** Text blocks (paragraph, list item, table row, heading) with fenced blocks removed. */
function blocks(text) {
  const out = [];
  let current = [];
  let fence = null;
  const flush = () => {
    if (current.length) out.push(current.join(' '));
    current = [];
  };
  for (const raw of text.split('\n')) {
    const line = raw.replace(/^\s*(?:>\s?)+/, '');
    const mark = line.match(/^\s*(`{3,}|~{3,})/);
    if (fence) {
      if (mark && mark[1][0] === fence[0] && mark[1].length >= fence.length) fence = null;
      continue;
    }
    if (mark) {
      flush();
      fence = mark[1];
      continue;
    }
    if (!line.trim()) {
      flush();
      continue;
    }
    if (/^\s*(?:[-*+]|\d+\.)\s|^\s*\||^#{1,6}\s/.test(line)) flush();
    current.push(line.trim());
  }
  flush();
  return out;
}

/** Inline code spans, paired within one block so a span may wrap over a line break. */
const spans = (text) => blocks(text).flatMap((block) => (
  [...block.matchAll(/(?<!`)(`+)(?!`)(.*?)(?<!`)\1(?!`)/g)].map((m) => m[2].trim())
));

const firstWord = (span) => span.split(/\s+/)[0];

/** The command of a `sdlc <command> …` span, else null. */
const cliCommand = (span) => span.match(/^sdlc\s+([a-z][a-z-]*)\b/)?.[1] ?? null;

function section(text, heading) {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => heading.test(l));
  if (start < 0) return null;
  const end = lines.findIndex((l, i) => i > start && /^## /.test(l));
  return lines.slice(start + 1, end < 0 ? undefined : end).join('\n');
}

const cells = (row) => row.split(/(?<!\\)\|/).slice(1, -1).map((c) => c.trim());

/** Table rows whose first cell opens with a code span: [{ ops, cells }]. */
const opRows = (text) => text.split('\n')
  .filter((l) => /^\| `/.test(l))
  .map((l) => cells(l))
  .map((c) => ({ ops: spans(c[0]).map(firstWord), cells: c }));

const opsOf = (text) => opRows(text).flatMap((r) => r.ops);

const contractOps = opsOf(section(CONTRACT, /^## The operations$/));
const bindingTable = section(BINDING, /^## 9\. /);
const bindingOps = opsOf(bindingTable);
const dispatcherOps = opRows(DISPATCHER).flatMap((r) => r.ops);

const workerSpans = WORKER_FILES.flatMap((file) => spans(read(file)).map((span) => ({ file, span })));

const movedBlocks = blocks(BINDING).filter((b) => b.startsWith('**Moved operations.**'));

describe('gh-issue binding split by reader', () => {
  it('finds the contract operations and the worker text', () => {
    assert.ok(contractOps.length >= 30, `only ${contractOps.length} contract operations parsed`);
    assert.ok(workerSpans.length > 200, `only ${workerSpans.length} code spans parsed`);
  });

  it('gives every contract operation a row in exactly one of the two files', () => {
    const homes = contractOps.map((op) => [
      op,
      bindingOps.filter((o) => o === op).length,
      dispatcherOps.filter((o) => o === op).length,
    ]);
    assert.deepEqual(homes.filter(([, b, d]) => b + d !== 1), []);
    assert.ok(dispatcherOps.length > 0, 'DISPATCHER.md has no operation rows');
  });

  it('keeps every operation the worker text names in BINDING.md, or lists why not', () => {
    const named = new Set(
      workerSpans.map(({ span }) => firstWord(span)).filter((w) => contractOps.includes(w)),
    );
    const missing = [...named].filter((op) => !bindingOps.includes(op) && !(op in NOT_WORKER_OPS));
    assert.deepEqual(missing, []);
    assert.ok(bindingOps.includes('release'), 'release must keep its row in BINDING.md');
    const commands = new Set(workerSpans.map(({ span }) => cliCommand(span)));
    const stale = Object.keys(NOT_WORKER_OPS).filter((op) => !named.has(op) && !commands.has(op));
    assert.deepEqual(stale, []);
  });

  it('places every sdlc command the worker text names', () => {
    const unplaced = workerSpans
      .map(({ file, span }) => ({ file, command: cliCommand(span) }))
      .filter(({ command }) => command
        && !(command in WORKER_COMMANDS) && !(command in NOT_WORKER_OPS));
    assert.deepEqual(unplaced, []);
  });

  it('explains every worker command in BINDING.md', () => {
    const cliCells = opRows(bindingTable).map((r) => r.cells[1]);
    const list = bindingTable.split('**Worker commands**')[1] ?? '';
    const bullets = blocks(list).filter((b) => b.startsWith('- ')).map((b) => b.slice(2));
    const explained = new Set([...cliCells, ...bullets]
      .filter((text) => text.startsWith('`'))
      .map((text) => cliCommand(spans(text)[0])));
    assert.deepEqual(Object.keys(WORKER_COMMANDS).filter((c) => !explained.has(c)), []);
  });

  it('keeps gotchas about worker commands out of DISPATCHER.md', () => {
    const gotchas = section(DISPATCHER, /^## Gotchas$/);
    assert.ok(gotchas, 'DISPATCHER.md has no ## Gotchas section');
    const offending = spans(gotchas)
      .filter((span) => firstWord(span.replace(/^sdlc\s+/, '')) in WORKER_COMMANDS);
    assert.deepEqual(offending, []);
  });

  it('never sends a worker from BINDING.md to DISPATCHER.md', () => {
    const kept = blocks(BINDING).join('\n');
    const pointers = [...kept.matchAll(/\bsee `([a-z-]+)`/g)].map((m) => m[1])
      .filter((op) => contractOps.includes(op) && !bindingOps.includes(op));
    assert.deepEqual(pointers, []);
    assert.ok(!kept.includes('retry hold (§4)'), 'a kept row cites the moved retry-hold text');
    const naming = blocks(BINDING).filter((b) => b.includes('DISPATCHER.md'));
    const opening = blocks(BINDING)[1];
    assert.equal(movedBlocks.length, 1, 'expected one moved-operations line');
    assert.deepEqual(naming, [opening, movedBlocks[0]]);
  });

  it('lists exactly the rows of DISPATCHER.md as moved', () => {
    assert.equal(movedBlocks.length, 1, 'expected one moved-operations line');
    const listed = spans(movedBlocks[0]).filter((s) => contractOps.includes(s));
    assert.deepEqual(listed.toSorted(), dispatcherOps.toSorted());
  });

  it('puts DISPATCHER.md in the dispatcher\'s read order', () => {
    for (const file of ['README.md', 'dispatch.md', 'focus.md', 'attended.md']) {
      assert.ok(
        read(`sdlc/${file}`).includes('bindings/<BINDING>/DISPATCHER.md'),
        `sdlc/${file} does not name DISPATCHER.md`,
      );
    }
  });

  it('keeps DISPATCHER.md out of the worker\'s read order', () => {
    const prompt = read('sdlc/dispatch.md')
      .match(/"You are an autonomous SDLC pipeline worker[\s\S]*?README STOP contract\."/)?.[0];
    assert.ok(prompt, 'worker prompt not found in dispatch.md');
    for (const text of [prompt, read('.github/agents/sdlc-worker.agent.md')]) {
      assert.match(text, /sdlc\/bindings\/<BINDING>\/BINDING\.md/);
      assert.doesNotMatch(text, /DISPATCHER\.md/);
    }
  });

  it('agrees with the read-cost report on the worker\'s files', () => {
    const reported = resolveReaders(pathOf(''))
      .filter(({ reader }) => reader.startsWith('worker:'))
      .flatMap(({ files }) => files)
      .filter((file) => file !== 'sdlc/bindings/gh-issue/BINDING.md');
    assert.deepEqual([...new Set(reported)].toSorted(), WORKER_FILES.toSorted());
  });
});
