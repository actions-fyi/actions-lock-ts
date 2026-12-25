import { describe, expect, test } from 'vitest';
import { parseYaml, readMapping, readText, YamlError, type YamlDocument } from '../src/yaml.ts';
import { thrownBy } from './support.ts';

function textAt(document: YamlDocument, key: string): string | undefined {
  const node = document.root && readMapping(document, document.root).get(key);
  return node && readText(document, node);
}

describe('parseYaml', () => {
  test.each([
    ['010', '010'],
    ['1.0', '1.0'],
    ['on', 'on'],
    ['2024-01-01', '2024-01-01'],
    ["'it''s'", "it's"],
    ["''''", "'"],
    ["''", ''],
    ['"v\\" b"', 'v" b'],
    ['"v\\\\"', 'v\\'],
  ])('keeps the value %s as written', (source, value) => {
    expect(textAt(parseYaml(`a: ${source}\n`), 'a')).toBe(value);
  });

  test('reads only the first document but checks them all', () => {
    expect(textAt(parseYaml('a: 1\n---\na: 2\n'), 'a')).toBe('1');
    expect(() => parseYaml('a: 1\n---\na: [\n')).toThrow(YamlError);
  });

  // The `yaml` package reads each of these without an error and drops or
  // changes part of the content, which could hide a `uses:`.
  test.each([
    ['a list after ? without :', '? steps\n- uses: a/b@v1\n'],
    ['a quote that only looks closed', "a: 'v1''\nb: 2\n"],
  ])('refuses %s', (_, text) => {
    expect(thrownBy(() => parseYaml(text))).toMatchObject({
      name: 'YamlError',
      position: { line: expect.any(Number), column: expect.any(Number) },
    });
  });

  test.each([
    ['a lone carriage return', 'a: 1\rb: 2\n'],
    ['U+0085', 'a: 1\u0085b: 2\n'],
    ['U+2028', 'a: 1 # x\u2028b: 2\n'],
    ['U+2029', 'a: 1 # x\u2029b: 2\n'],
    ['a null character', 'a: \u0000\n'],
    ['a lone surrogate', 'a: \ud800\n'],
    ['a byte order mark inside the text', 'a: \ufeff1\n'],
    ['an unknown alias', 'a: *missing\n'],
    ['quoted text that continues on a less indented line', 'a:\n  b: "x\ny"\n'],
    ['content after the end of a document', 'a: 1\n... b\n'],
  ])('refuses %s', (_, text) => {
    expect(() => parseYaml(text)).toThrow(YamlError);
  });

  test('reads Windows line endings and a leading byte order mark', () => {
    const document = parseYaml('\ufeffa: 1\r\nb: 2\r\n');
    expect(document.root && [...readMapping(document, document.root).keys()]).toEqual(['a', 'b']);
  });

  // Each level doubles the last one, so expanding the aliases would not end.
  test('reads nested aliases without expanding them', () => {
    const levels = Array.from(
      { length: 60 },
      (_, index) => `l${index + 1}: &l${index + 1} [*l${index}, *l${index}]\n`,
    );
    expect(parseYaml(`l0: &l0 [x]\n${levels.join('')}`).root?.kind).toBe('mapping');
  });
});
