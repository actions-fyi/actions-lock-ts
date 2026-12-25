import { describe, expect, test } from 'vitest';
import { freshTagFinding, readCooldown } from '../src/cooldown.ts';
import { repository } from './support.ts';

const NOW = Date.parse('2026-01-10T12:00:00Z');

async function read(cooldown: string, ecosystem = 'github-actions') {
  const text = `version: 2\nupdates:\n  - package-ecosystem: ${ecosystem}\n    cooldown: ${cooldown}\n`;
  return await readCooldown(repository({ '.github/dependabot.yml': text }));
}

describe('readCooldown', () => {
  test.each([
    ['the days', '{ default-days: 7 }', 7, []],
    ['no cooldown', '', 0, []],
    ['a negative number', '{ default-days: -1 }', 0, []],
    ['days by version', '{ default-days: 7, semver-major-days: 30 }', 7, ['semver-major']],
    ['filters', '{ default-days: 7, exclude: [actions/*] }', 7, ['include/exclude']],
    ['a wrong value', '{ default-days: soon }', 0, ['must be a whole number']],
  ])('reads %s', async (_, cooldown, days, warnings) => {
    expect(await read(cooldown)).toEqual({
      days,
      findings: warnings.map((text) =>
        expect.objectContaining({ severity: 'warning', detail: expect.stringContaining(text) }),
      ),
    });
  });

  test('ignores other ecosystems and a missing file', async () => {
    const none = { days: 0, findings: [] };
    expect(await read('{ default-days: 7 }', 'npm')).toEqual(none);
    expect(await readCooldown(repository({}))).toEqual(none);
  });
});

describe('freshTagFinding', () => {
  test.each([
    ['2026-01-10T11:58:00Z', 0, 'released 2m ago'],
    ['2026-01-10T07:00:00Z', 0, 'released 5h ago'],
    ['2026-01-07T12:00:01Z', 0, 'released 2d ago'],
    ['2026-01-04T12:00:00Z', 7, 'cooldown (7 days)'],
    ['2026-01-10T12:00:30Z', 1, 'cooldown (1 day)'],
  ])('points out %s with a cooldown of %i days', (published, days, detail) => {
    expect(freshTagFinding('a/b', 'v1', published, days, NOW)?.detail).toContain(detail);
  });

  test.each([
    ['2026-01-07T12:00:00Z', 0],
    ['2026-01-03T12:00:00Z', 7],
    ['', 0],
  ])('ignores %j with a cooldown of %i days', (published, days) => {
    expect(freshTagFinding('a/b', 'v1', published, days, NOW)).toBeUndefined();
  });
});
