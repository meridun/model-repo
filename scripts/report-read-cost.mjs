#!/usr/bin/env node
/**
 * Read cost per pipeline reader: which files the dispatcher, a focused run, an attended session
 * and each lane worker load, with their size in lines and characters.
 *
 * `readerFiles` is the one declaration of the file sets; it follows the read order in
 * `sdlc/README.md`. The binding and the worker agent come from the resolved profile
 * (`.sdlc/PROFILE.md`, else `sdlc/PROFILE.md`). Project instructions the harness injects by
 * itself (`CLAUDE.md`, L1) are not counted.
 *
 * CRLF counts as LF, and a character is a Unicode code point, not a byte.
 *
 * Read-only: files only, no tracker, git or model call. A report, not a gate: size never affects
 * the exit code.
 *
 * Usage:
 *   node scripts/report-read-cost.mjs [--json]
 *     exit 1 if a declared file cannot be read or the profile does not name a usable binding
 *     and worker agent; the message names the file.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { extractProfileKeyRows, fileLineCount } from './check-meta-drift.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const LANES = ['intake', 'design', 'build', 'verify', 'audit', 'ship'];

/** Bindings that inherit what they do not restate, so their readers load the parent's file too. */
export const INHERITED_BINDINGS = { 'ado-pbi': ['ado-feature'] };

/** Profile values become path segments, so nothing that could leave the directory is accepted. */
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

/** @returns {{lines: number, chars: number}} */
export function countText(text) {
  const normalised = text.replace(/\r\n/g, '\n');
  return { lines: fileLineCount(normalised), chars: [...normalised].length };
}

/** @returns {{path: string, binding: string, workerAgent: string}} */
export function resolveProfile(root) {
  const instance = '.sdlc/PROFILE.md';
  const profilePath = fs.existsSync(path.join(root, instance)) ? instance : 'sdlc/PROFILE.md';
  let text;
  try {
    text = fs.readFileSync(path.join(root, profilePath), 'utf8');
  } catch (err) {
    throw new Error(`cannot read ${profilePath} (${err.code ?? err.message})`);
  }
  const rows = extractProfileKeyRows(text, 'Required');
  const valueOf = (key) => {
    const raw = rows.find((row) => row.keys.includes(key))?.value ?? '';
    const value = raw.replace(/^`(.*)`$/, '$1');
    if (!NAME_RE.test(value)) {
      throw new Error(`${profilePath}: ${key} is missing or not a plain name (${JSON.stringify(raw)})`);
    }
    return value;
  };
  return { path: profilePath, binding: valueOf('BINDING'), workerAgent: valueOf('WORKER_AGENT') };
}

/**
 * The files each reader loads, in read order, as repo-relative POSIX paths.
 * @returns {Array<{reader: string, files: string[]}>}
 */
export function readerFiles({ profilePath, binding, workerAgent, hasDispatcher }) {
  const bindings = [binding, ...(INHERITED_BINDINGS[binding] ?? [])];
  const common = [
    'sdlc/README.md',
    profilePath,
    ...bindings.map((name) => `sdlc/bindings/${name}/BINDING.md`),
  ];
  const dispatcher = [
    ...common,
    ...(hasDispatcher ? [`sdlc/bindings/${binding}/DISPATCHER.md`] : []),
    'sdlc/dispatch.md',
  ];
  return [
    { reader: 'dispatcher', files: dispatcher },
    { reader: 'focused', files: [...dispatcher, 'sdlc/focus.md'] },
    { reader: 'attended', files: [...dispatcher, 'sdlc/focus.md', 'sdlc/attended.md'] },
    ...LANES.map((lane) => ({
      reader: `worker:${lane}`,
      files: [`.github/agents/${workerAgent}.agent.md`, ...common, `sdlc/lanes/${lane}.md`],
    })),
  ];
}

/**
 * `DISPATCHER.md` is optional per binding: declared when the bound `BINDING.md` links to it (so a
 * deleted one is reported as missing), otherwise only when it is there.
 */
function declaresDispatcher(root, binding) {
  const dir = path.join(root, 'sdlc', 'bindings', binding);
  if (fs.existsSync(path.join(dir, 'DISPATCHER.md'))) return true;
  try {
    return fs.readFileSync(path.join(dir, 'BINDING.md'), 'utf8').includes('](DISPATCHER.md)');
  } catch {
    return false; // buildReport names the unreadable BINDING.md
  }
}

/** `readerFiles` for the tree at `root`. */
export function resolveReaders(root, profile = resolveProfile(root)) {
  return readerFiles({
    profilePath: profile.path,
    binding: profile.binding,
    workerAgent: profile.workerAgent,
    hasDispatcher: declaresDispatcher(root, profile.binding),
  });
}

/** Sizes per file and per reader. Throws one error naming every file it cannot read. */
export function buildReport(root) {
  const profile = resolveProfile(root);
  const readers = resolveReaders(root, profile);
  const counts = new Map();
  const unreadable = [];
  for (const file of new Set(readers.flatMap(({ files }) => files))) {
    try {
      counts.set(file, countText(fs.readFileSync(path.join(root, file), 'utf8')));
    } catch (err) {
      unreadable.push(`${file} (${err.code ?? err.message})`);
    }
  }
  if (unreadable.length > 0) {
    throw new Error(`cannot read ${unreadable.join(', ')}`);
  }
  const sum = (files, unit) => files.reduce((total, file) => total + file[unit], 0);
  return {
    profile: profile.path,
    binding: profile.binding,
    readers: readers.map(({ reader, files: paths }) => {
      const files = paths.map((file) => ({ path: file, ...counts.get(file) }));
      return { reader, files, lines: sum(files, 'lines'), chars: sum(files, 'chars') };
    }),
  };
}

/** One Markdown table: a row per file, then a total row per reader. */
export function formatTable(report) {
  const rows = report.readers.flatMap(({ reader, files, lines, chars }) => [
    ...files.map((file) => `| ${reader} | \`${file.path}\` | ${file.lines} | ${file.chars} |`),
    `| ${reader} | **total** | **${lines}** | **${chars}** |`,
  ]);
  return ['| Reader | File | Lines | Characters |', '|---|---|---|---|', ...rows].join('\n');
}

/** @returns {number} exit code */
export function main(argv, root = ROOT) {
  try {
    const report = buildReport(root);
    console.log(argv.includes('--json') ? JSON.stringify(report, null, 2) : formatTable(report));
    return 0;
  } catch (err) {
    console.error(`report-read-cost: ${err.message}`);
    return 1;
  }
}

// Only run when invoked directly, so tests can import the pure helpers.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
