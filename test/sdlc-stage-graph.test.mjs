import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  STAGES,
  STAGE_GRAPH,
  WIP_LABEL,
  isValidStage,
  isValidTransition,
  currentStage,
  stagesOf,
  priorityRank,
} from '../sdlc/bindings/gh-issue/sdlc.mjs';
import {
  throwsSdlc,
} from './sdlc-helpers.mjs';

describe('stage graph', () => {
  it('lists every stage in pipeline order', () => {
    assert.deepEqual(STAGES, ['intake', 'design', 'queued', 'build', 'verify', 'audit', 'ship']);
  });

  it('has a graph node for every declared stage and vice versa', () => {
    assert.deepEqual(Object.keys(STAGE_GRAPH).sort(), [...STAGES].sort());
  });

  it('only points to declared stages', () => {
    for (const [from, tos] of Object.entries(STAGE_GRAPH)) {
      for (const to of tos) {
        assert.equal(isValidStage(to), true, `${from} → ${to}`);
      }
    }
  });

  it('gives ship no forward edge — only the conflict bounce back to build', () => {
    assert.deepEqual(STAGE_GRAPH.ship, ['build']);
  });
});

describe('isValidTransition', () => {
  it('accepts the forward pipeline edges', () => {
    assert.equal(isValidTransition('queued', 'build'), true);
    assert.equal(isValidTransition('build', 'verify'), true);
    assert.equal(isValidTransition('audit', 'ship'), true);
  });

  it('accepts documented bounces', () => {
    assert.equal(isValidTransition('build', 'queued'), true);
    assert.equal(isValidTransition('build', 'design'), true);
    assert.equal(isValidTransition('verify', 'build'), true);
    assert.equal(isValidTransition('queued', 'design'), true); // human spec-rejection bounce
    assert.equal(isValidTransition('ship', 'build'), true); // conflict bounce
  });

  it('accepts the intake shortcuts: queued (declared fold deviation) and verify (already-built floor)', () => {
    assert.equal(isValidTransition('intake', 'queued'), true);
    assert.equal(isValidTransition('intake', 'verify'), true);
  });

  it('rejects skip-ahead jumps', () => {
    assert.equal(isValidTransition('build', 'ship'), false);
    assert.equal(isValidTransition('build', 'audit'), false);
    assert.equal(isValidTransition('queued', 'verify'), false);
  });

  it('rejects an unknown source stage', () => {
    assert.equal(isValidTransition('bogus', 'build'), false);
  });
});

describe('currentStage', () => {
  it('returns the single stage in the label set', () => {
    assert.equal(currentStage(['priority:critical', 'stage:build', WIP_LABEL]), 'build');
  });

  it('throws when there is no stage label', () => {
    throwsSdlc(() => currentStage(['bug', WIP_LABEL]), /no stage/);
  });

  it('throws on multiple stage labels', () => {
    throwsSdlc(() => currentStage(['stage:build', 'stage:verify']), /multiple/);
  });

  it('throws on an unrecognized stage label (the typo class)', () => {
    throwsSdlc(() => currentStage(['stage:verfy']), /unknown stage/);
  });
});

describe('stagesOf / priorityRank', () => {
  it('extracts every stage suffix', () => {
    assert.deepEqual(stagesOf(['bug', 'stage:build', 'stage:verify']), ['build', 'verify']);
    assert.deepEqual(stagesOf(['bug']), []);
  });

  it('ranks critical < medium < future < unlabeled', () => {
    assert.equal(priorityRank(['priority:critical']), 0);
    assert.equal(priorityRank(['priority:medium']), 1);
    assert.equal(priorityRank(['priority:future']), 2);
    assert.equal(priorityRank(['bug']), 3);
  });
});
