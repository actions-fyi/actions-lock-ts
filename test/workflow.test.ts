import { describe, expect, test } from 'vitest';
import { scanWorkflow, WorkflowError } from '../src/index.ts';
import { formatAction } from '../src/uses.ts';
import { isActionDefinition, readActionUses } from '../src/workflow.ts';
import { composite, workflow } from './support.ts';

const NO_EXPRESSION = "`uses:` can't contain an expression";

function actionsOf(text: string): readonly string[] {
  return scanWorkflow(text).actions.map(formatAction);
}

describe('scanWorkflow', () => {
  test('sorts the values of a workflow by kind', () => {
    const text = `on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: ./local-action
      - uses: docker://alpine:3.18
      - uses: actions/cache/save@v4
      - uses: actions/checkout@v4
      - uses: actions/checkout
      - uses: ./.github/workflows/reusable.yml
      - uses: $/
      - uses: $/actions/foo
      - uses: $/actions/foo
      - uses: "$/actions/expression@\${{ matrix.ref }}"
  call:
    uses: owner/repo/.github/workflows/called.yml@v1
  call-self:
    uses: $/.github/workflows/reusable.yml
  bad:
    uses: $/actions/foo@v1
`;
    expect(scanWorkflow(text)).toEqual({
      actions: [
        { owner: 'actions', repo: 'checkout', path: '', ref: 'v4' },
        { owner: 'actions', repo: 'cache', path: 'save', ref: 'v4' },
      ],
      localPaths: ['./local-action'],
      selfRepositoryActions: ['$/', '$/actions/foo'],
      versionedSelfRepositoryUses: ['$/actions/expression@${{ matrix.ref }}', '$/actions/foo@v1'],
      images: [{ kind: 'tag', name: 'alpine:3.18', where: 'job build' }],
      problems: ['uses: actions/checkout is not an action reference the Actions backend accepts'],
    });
  });

  test('refuses a reusable workflow only in a step', () => {
    const call = 'octo/workflows/.github/workflows/release.yml@v1';
    expect(scanWorkflow(`jobs:\n  call:\n    uses: ${call}\n`).problems).toEqual([]);
    expect(scanWorkflow(workflow(call)).problems).toEqual([
      expect.stringContaining('is a reusable workflow'),
    ]);
  });

  test.each([
    ['a step', workflow("${{ format('actions/checkout@v4') }}")],
    ['a job', 'jobs:\n  a:\n    uses: o/r/.github/workflows/x.yml@${{ github.ref_name }}\n'],
    [
      'a parallel step',
      'jobs:\n  a:\n    steps:\n      - parallel:\n          - uses: ${{ matrix.action }}\n',
    ],
    [
      'an aliased step',
      'x: &step\n  uses: ${{ matrix.a }}\njobs:\n  a:\n    steps:\n      - *step\n',
    ],
  ])('refuses a workflow with an expression in %s', (_, text) => {
    expect(() => scanWorkflow(text)).toThrow(NO_EXPRESSION);
  });

  test('ignores uses keys that are data', () => {
    const text = `env:
  uses: \${{ github.repository }}
jobs:
  build:
    steps:
      - uses: actions/checkout@v4
        with:
          uses: \${{ github.ref }}
`;
    expect(actionsOf(text)).toEqual(['actions/checkout@v4']);
  });

  test('reads parallel groups one level deep', () => {
    const text = `jobs:
  build:
    steps:
      - uses: a/dup@v1
      - parallel:
          - uses: a/dup@v1
          - uses: a/dup/sub@v1
          - uses: ./local/action
          - uses: $/self/action
          - uses: $/self/versioned@main
          - parallel:
              - uses: a/too-deep@v1
`;
    expect(actionsOf(text)).toEqual(['a/dup@v1', 'a/dup/sub@v1']);
    expect(scanWorkflow(text)).toMatchObject({
      localPaths: ['./local/action'],
      selfRepositoryActions: ['$/self/action'],
      versionedSelfRepositoryUses: ['$/self/versioned@main'],
    });
  });

  test('follows aliases', () => {
    const text = `x-group: &grp
  - uses: a/one@v1
  - &step
    uses: a/two@v1
jobs:
  group-alias:
    steps:
      - parallel: *grp
  step-alias:
    steps:
      - parallel:
          - *step
          - uses: a/three@v1
  job-anchor: &job
    steps:
      - parallel:
          - uses: a/four@v1
  job-alias: *job
`;
    expect(actionsOf(text)).toEqual(['a/one@v1', 'a/two@v1', 'a/three@v1', 'a/four@v1']);
  });

  test.each([
    '      - parallel:\n',
    '      - parallel: a/x@v1\n',
    '      - parallel:\n          uses: a/x@v1\n',
    '      - parallel:\n          - a/x@v1\n',
    '      - uses:\n',
    '      - text\n',
  ])('finds nothing in the step %j', (step) => {
    expect(actionsOf(`jobs:\n  b:\n    steps:\n${step}`)).toEqual([]);
  });

  test.each([
    ['jobs', 'jobs: {}\njobs: {}\n'],
    ['a job', 'jobs:\n  a: {}\n  a: {}\n'],
    ['steps', 'jobs:\n  a:\n    steps: []\n    steps: []\n'],
    ['uses', 'jobs:\n  a:\n    steps:\n      - uses: a/b@v1\n        uses: a/c@v1\n'],
    ['uses through an alias', 'x: &u uses\njobs:\n  a:\n    uses: ./x.yml\n    *u : a/c@v1\n'],
  ])('refuses a workflow that repeats %s', (_, text) => {
    expect(() => scanWorkflow(text)).toThrow('is already defined');
  });

  test('refuses a merge key where it could bring in a uses', () => {
    const text = 'x: &x\n  uses: a/b@v1\njobs:\n  a:\n    steps:\n      - <<: *x\n';
    expect(() => scanWorkflow(text)).toThrow('merge keys are not supported');
  });

  test('reads a job without a name', () => {
    expect(actionsOf('jobs:\n  ~:\n    steps:\n      - uses: a/b@v1\n')).toEqual(['a/b@v1']);
  });

  // Reading each repetition would take minutes for these files.
  test.each([
    [
      'jobs',
      (step: string, times: number) =>
        `x: &j\n  steps:\n${step.repeat(times)}jobs:\n${Array.from({ length: times }, (_, i) => `  j${i}: *j\n`).join('')}`,
    ],
    [
      'parallel groups',
      (step: string, times: number) =>
        `x: &p\n${step.repeat(times)}y: &s\n  parallel: *p\njobs:\n  a:\n    steps:\n${'      - *s\n'.repeat(times)}`,
    ],
  ])('reads %s that aliases repeat only once', (_, build) => {
    expect(actionsOf(build('    - uses: a/b@v1\n', 20_000))).toEqual(['a/b@v1']);
  });

  test('finds nothing in an empty file', () => {
    expect(actionsOf('')).toEqual([]);
  });

  test('reads the steps of an action definition, but no parallel groups', () => {
    const text = `${composite('actions/checkout@v4')}    - parallel:\n        - uses: a/b@v1\n`;
    expect(actionsOf(text)).toEqual(['actions/checkout@v4']);
  });

  test('names the line of a syntax error', () => {
    const run = (): unknown => scanWorkflow('jobs:\n  a: [\n');
    expect(run).toThrow(WorkflowError);
    expect(run).toThrow(/^parsing workflow YAML: line \d+: /);
  });
});

test.each([
  ['runs:\n  using: node20\n', true],
  ['runs: {}\njobs: {}\n', false],
  ['jobs: {}\n', false],
  ['', false],
  ['runs: [\n', false],
])('%j is an action definition: %s', (text, expected) => {
  expect(isActionDefinition(text)).toBe(expected);
});

describe('readActionUses', () => {
  test.each([
    ['a composite action', composite('a/b@v1', './c'), ['a/b@v1', './c']],
    ['another kind of action', 'runs:\n  using: node20\n  main: index.js\n', []],
    ['an empty file', '', []],
  ])('reads %s', (_, text, uses) => {
    expect(readActionUses(text)).toEqual(uses);
  });

  test.each([
    ['an expression', composite('actions/checkout@${{ inputs.ref }}'), NO_EXPRESSION],
    ['steps that are not a list', 'runs:\n  using: composite\n  steps: x\n', 'expected a list'],
    ['a merge key', 'x: &x {}\nruns:\n  <<: *x\n  using: composite\n', 'merge keys'],
  ])('refuses %s', (_, text, message) => {
    const run = (): unknown => readActionUses(text);
    expect(run).toThrow(WorkflowError);
    expect(run).toThrow(message);
  });
});
