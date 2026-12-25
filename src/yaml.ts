/**
 * A small node tree over the `yaml` package's syntax tree. GitHub's tools read
 * these files with a Go parser that keeps every value as written, so nothing
 * here converts scalars to numbers, dates or booleans.
 */
import {
  isAlias,
  isMap,
  isScalar,
  isSeq,
  LineCounter,
  parseAllDocuments,
  type Alias,
  type Document,
  type Pair,
  type Scalar,
  type YAMLMap,
  type YAMLSeq,
} from 'yaml';
import { codePoint, exceedsMaxFileSize, hasLegacyLineBreak, MAX_FILE_BYTES } from './text.ts';

interface NodeBase {
  /** Position in the source, in UTF-16 units. */
  readonly offset: number;
  readonly tagged: boolean;
  readonly anchored: boolean;
}

export interface ScalarNode extends NodeBase {
  readonly kind: 'scalar';
  readonly value: string;
  readonly plain: boolean;
}

export interface MappingNode extends NodeBase {
  readonly kind: 'mapping';
  readonly entries: readonly MappingEntry[];
}

export interface SequenceNode extends NodeBase {
  readonly kind: 'sequence';
  readonly items: readonly YamlNode[];
}

export interface AliasNode extends NodeBase {
  readonly kind: 'alias';
  readonly name: string;
  readonly target: Exclude<YamlNode, AliasNode>;
}

export type YamlNode = ScalarNode | MappingNode | SequenceNode | AliasNode;
type ResolvedNode = Exclude<YamlNode, AliasNode>;

export interface MappingEntry {
  readonly key: YamlNode;
  readonly value: YamlNode;
}

export interface Position {
  readonly line: number;
  readonly column: number;
}

export interface YamlDocument {
  /** Undefined for a file without content. */
  readonly root: YamlNode | undefined;
  /** The first explicitly tagged node, such as `!!int 1`. */
  readonly firstTagged: YamlNode | undefined;
  /** The first anchor, such as `&name`. */
  readonly firstAnchor: YamlNode | undefined;
  /** The first alias, such as `*name`. */
  readonly firstAlias: YamlNode | undefined;
  position(node: YamlNode): Position;
}

/** Content that is not YAML, or that YAML parsers disagree about. */
export class YamlError extends Error {
  override readonly name = 'YamlError';
  readonly position: Position | undefined;

  constructor(message: string, position?: Position, options?: ErrorOptions) {
    super(message, options);
    this.position = position;
  }
}

const NULL_WORDS: readonly string[] = ['', '~', 'null', 'Null', 'NULL'];
const MERGE_KEY = '<<';
const PLAIN_STYLE = 'PLAIN';

const ALLOWED_CONTROLS: ReadonlySet<number> = new Set([0x09, 0x0a, 0x0d]);
const FIRST_PRINTABLE = 0x20;
const FIRST_BLOCKED_AFTER_ASCII = 0x7f;
const LAST_C1_CONTROL = 0x9f;
const FIRST_SURROGATE = 0xd800;
const LAST_SURROGATE = 0xdfff;
const NONCHARACTERS: ReadonlySet<number> = new Set([0xfffe, 0xffff]);
const BYTE_ORDER_MARK = '\ufeff';

function isUnreadable(char: string): boolean {
  const code = codePoint(char);
  return (
    (code < FIRST_PRINTABLE && !ALLOWED_CONTROLS.has(code)) ||
    (code >= FIRST_BLOCKED_AFTER_ASCII && code <= LAST_C1_CONTROL) ||
    (code >= FIRST_SURROGATE && code <= LAST_SURROGATE) ||
    NONCHARACTERS.has(code)
  );
}

function hasLoneCarriageReturn(text: string): boolean {
  return text.replaceAll('\r\n', '').includes('\r');
}

// Each rejected input is one that a YAML 1.1 parser and this one would split
// into different lines or keys, which could hide a `uses:` from the check.
const REJECTIONS: readonly (readonly [rejects: (text: string) => boolean, message: string])[] = [
  [exceedsMaxFileSize, `file is larger than ${MAX_FILE_BYTES} bytes`],
  [hasLoneCarriageReturn, 'a carriage return without a line feed is not supported'],
  [hasLegacyLineBreak, 'the line breaks U+0085, U+2028 and U+2029 are not supported'],
  [
    (text) => [...text].some(isUnreadable) || text.lastIndexOf(BYTE_ORDER_MARK) > 0,
    'control characters are not allowed',
  ],
];

/** Parses the first document in `text`, which is the only one GitHub reads. */
export function parseYaml(text: string): YamlDocument {
  const rejection = REJECTIONS.find(([rejects]) => rejects(text));
  if (rejection) {
    throw new YamlError(rejection[1]);
  }

  const lines = new LineCounter();
  const position = (offset: number): Position => {
    const { line, col } = lines.linePos(offset);
    const lineStart = offset - col + 1;
    return { line, column: [...text.slice(lineStart, offset)].length + 1 };
  };

  try {
    const documents = parseAllDocuments(text, {
      schema: 'failsafe',
      uniqueKeys: false,
      prettyErrors: false,
      keepSourceTokens: true,
      logLevel: 'silent',
      lineCounter: lines,
    });
    const error = documents.flatMap(({ errors }) => errors)[0];
    if (error) {
      throw new YamlError(error.message, position(error.pos[0]), { cause: error });
    }
    const tree = new TreeBuilder(position);
    const [document] = documents;
    const root = document && tree.build(document);
    return {
      root,
      firstTagged: tree.firstTagged,
      firstAnchor: tree.firstAnchor,
      firstAlias: tree.firstAlias,
      position: (node) => position(node.offset),
    };
  } catch (cause) {
    if (cause instanceof YamlError) {
      throw cause;
    }
    // Deeply nested input exhausts the stack inside the parser.
    throw new YamlError('file is nested too deeply to parse', undefined, { cause });
  }
}

/**
 * Finds what GitHub's parser rejects in a block mapping's entry and this one
 * accepts: a `:` with no key before it on its line, and a list after `? key`
 * without a `:`, which this parser drops without an error.
 */
function findMisplacedToken({ srcToken, value }: Pair): { readonly offset: number } | undefined {
  if (!srcToken) {
    return undefined;
  }
  if (srcToken.start.some(({ type }) => type === 'explicit-key-ind')) {
    return value ? undefined : srcToken.value;
  }
  const separators = srcToken.sep ?? [];
  const colon = separators.findIndex(({ type }) => type === 'map-value-ind');
  const isDetached = separators.slice(0, colon).some(({ type }) => type === 'newline');
  return !srcToken.key || isDetached ? separators[colon] : undefined;
}

/**
 * Whether a single-quoted scalar ends in an escaped quote instead of a closing
 * one. The parser ends such a scalar at the next less indented line and only
 * looks at its last character, so `'v1''` would read as `v1'`.
 */
function isUnterminated(source: string, type: Scalar['type']): boolean {
  return type === 'QUOTE_SINGLE' && source.split("'").length % 2 === 0;
}

type SourceNode = Alias | Scalar | YAMLMap | YAMLSeq;

/** Converts one document, resolving each alias to the latest anchor before it. */
class TreeBuilder {
  firstTagged: YamlNode | undefined;
  firstAnchor: YamlNode | undefined;
  firstAlias: YamlNode | undefined;
  readonly #anchors = new Map<string, ResolvedNode>();
  readonly #position: (offset: number) => Position;
  #lastOffset = 0;

  constructor(position: (offset: number) => Position) {
    this.#position = position;
  }

  build(document: Document): YamlNode | undefined {
    return document.contents ? this.#convert(document.contents) : undefined;
  }

  #convert(source: unknown): YamlNode {
    if (isAlias(source)) {
      return this.#alias(source);
    }
    if (isMap(source)) {
      return this.#mapping(source);
    }
    if (isSeq(source)) {
      return this.#sequence(source);
    }
    if (isScalar(source)) {
      return this.#scalar(source);
    }
    // The parser leaves out the value of `? key` and of `{ key }`.
    return {
      kind: 'scalar',
      value: '',
      plain: true,
      tagged: false,
      anchored: false,
      offset: this.#lastOffset,
    };
  }

  #base(source: SourceNode): NodeBase {
    this.#lastOffset = source.range?.[0] ?? this.#lastOffset;
    return {
      offset: this.#lastOffset,
      tagged: Boolean(source.tag),
      anchored: !isAlias(source) && Boolean(source.anchor),
    };
  }

  #register(source: Exclude<SourceNode, Alias>, node: ResolvedNode): void {
    if (source.anchor) {
      this.#anchors.set(source.anchor, node);
      this.firstAnchor ??= node;
    }
    if (node.tagged) {
      this.firstTagged ??= node;
    }
  }

  #alias(source: Alias): AliasNode {
    const base = this.#base(source);
    const target = this.#anchors.get(source.source);
    if (!target) {
      throw new YamlError(
        `unknown anchor '${source.source}' referenced`,
        this.#position(base.offset),
      );
    }
    const node: AliasNode = { ...base, kind: 'alias', name: source.source, target };
    this.firstAlias ??= node;
    return node;
  }

  #scalar(source: Scalar): ScalarNode {
    const token = source.srcToken;
    if (token && 'source' in token && isUnterminated(token.source, source.type)) {
      throw new YamlError('missing closing quote', this.#position(token.offset));
    }
    const node: ScalarNode = {
      ...this.#base(source),
      kind: 'scalar',
      value: String(source.value ?? ''),
      plain: !source.type || source.type === PLAIN_STYLE,
    };
    this.#register(source, node);
    return node;
  }

  // A collection is registered before its children are converted, so an alias
  // inside it can refer to the collection itself.
  #mapping(source: YAMLMap): MappingNode {
    const entries: MappingEntry[] = [];
    const node: MappingNode = { ...this.#base(source), kind: 'mapping', entries };
    this.#register(source, node);
    for (const pair of source.items) {
      const misplaced = !source.flow && findMisplacedToken(pair);
      if (misplaced) {
        throw new YamlError('expected a key, a : and a value', this.#position(misplaced.offset));
      }
      const key = this.#convert(pair.key);
      entries.push({ key, value: this.#convert(pair.value) });
    }
    return node;
  }

  #sequence(source: YAMLSeq): SequenceNode {
    const items: YamlNode[] = [];
    const node: SequenceNode = { ...this.#base(source), kind: 'sequence', items };
    this.#register(source, node);
    for (const item of source.items) {
      items.push(this.#convert(item));
    }
    return node;
  }
}

export function resolveAlias(node: YamlNode): ResolvedNode {
  return node.kind === 'alias' ? node.target : node;
}

/** The value a node holds as text; empty for anything but a scalar. */
export function rawValue(node: YamlNode): string {
  return node.kind === 'scalar' ? node.value : '';
}

export function isNull(node: YamlNode): boolean {
  return node.kind === 'scalar' && node.plain && !node.tagged && NULL_WORDS.includes(node.value);
}

/** Finds the first entry of a mapping with this key, as written. */
export function findEntry(node: YamlNode | undefined, key: string): MappingEntry | undefined {
  if (node?.kind !== 'mapping') {
    return undefined;
  }
  return node.entries.find((entry) => entry.key.kind === 'scalar' && entry.key.value === key);
}

function shapeError(document: YamlDocument, node: YamlNode, expected: string): YamlError {
  return new YamlError(`expected ${expected}, found a ${node.kind}`, document.position(node));
}

/** Reads a scalar as text. Null reads as undefined. */
export function readText(document: YamlDocument, node: YamlNode): string | undefined {
  const resolved = resolveAlias(node);
  if (resolved.kind !== 'scalar') {
    throw shapeError(document, node, 'text');
  }
  return isNull(resolved) ? undefined : resolved.value;
}

/** Reads a sequence. Null reads as empty. */
export function readSequence(document: YamlDocument, node: YamlNode): readonly YamlNode[] {
  const resolved = resolveAlias(node);
  if (isNull(resolved)) {
    return [];
  }
  if (resolved.kind !== 'sequence') {
    throw shapeError(document, node, 'a list');
  }
  return resolved.items;
}

function isMergeKey(key: YamlNode): boolean {
  return key.kind === 'scalar' && key.plain && key.value === MERGE_KEY;
}

function keyIdentity(key: YamlNode): string {
  return `${key.kind}:${key.kind === 'alias' ? key.name : rawValue(key)}`;
}

function duplicateKey(document: YamlDocument, key: YamlNode): YamlError {
  return new YamlError(
    `mapping key ${JSON.stringify(rawValue(resolveAlias(key)))} is already defined`,
    document.position(key),
  );
}

function rejectDuplicateKeys(document: YamlDocument, mapping: MappingNode): void {
  const seen = new Set<string>();
  for (const { key } of mapping.entries) {
    const identity = keyIdentity(key);
    if (seen.has(identity)) {
      throw duplicateKey(document, key);
    }
    seen.add(identity);
  }
}

/**
 * Reads a mapping whose keys must be unique. Null reads as empty. A merge key
 * is an error: GitHub Actions does not support them, and skipping one could
 * miss a `uses:` it brings in.
 */
export function readMapping(document: YamlDocument, node: YamlNode): ReadonlyMap<string, YamlNode> {
  const mapping = resolveAlias(node);
  if (isNull(mapping)) {
    return new Map();
  }
  if (mapping.kind !== 'mapping') {
    throw shapeError(document, node, 'a mapping');
  }
  rejectDuplicateKeys(document, mapping);

  const values = new Map<string, YamlNode>();
  for (const { key, value } of mapping.entries) {
    if (isMergeKey(key)) {
      throw new YamlError('merge keys are not supported', document.position(key));
    }
    const name = readText(document, key);
    // An alias can spell a name that the mapping already has.
    if (name !== undefined && values.has(name)) {
      throw duplicateKey(document, key);
    }
    if (name !== undefined) {
      values.set(name, value);
    }
  }
  return values;
}
