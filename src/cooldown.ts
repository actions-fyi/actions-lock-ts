import type { RepoFiles } from './action-scan.ts';
import { Category, type Finding } from './issue.ts';
import {
  findEntry,
  parseYaml,
  readSequence,
  readText,
  resolveAlias,
  YamlError,
  type YamlDocument,
  type YamlNode,
} from './yaml.ts';

/** How long Dependabot waits before it proposes a new release of an action. */
export interface Cooldown {
  /** 0 when none is configured. */
  readonly days: number;
  /** Settings that are not supported here. */
  readonly findings: readonly Finding[];
}

const CONFIG_PATHS: readonly string[] = ['.github/dependabot.yml', '.github/dependabot.yaml'];
const ECOSYSTEM = 'github-actions';
const VERSION_KEYS: readonly string[] = [
  'semver-major-days',
  'semver-minor-days',
  'semver-patch-days',
];
const FILTER_KEYS: readonly string[] = ['include', 'exclude'];
const NONE: Cooldown = { days: 0, findings: [] };

const FRESH_DAYS = 3;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

function ignored(detail: string): Finding {
  return { category: Category.CooldownConfigIgnored, severity: 'warning', detail };
}

function child(node: YamlNode | undefined, key: string): YamlNode | undefined {
  return findEntry(node && resolveAlias(node), key)?.value;
}

function readDays(document: YamlDocument, cooldown: YamlNode, key: string): number {
  const node = child(cooldown, key);
  const text = node && readText(document, node);
  const days = Number(text ?? 0);
  if (!Number.isInteger(days)) {
    throw new YamlError(`${key} must be a whole number`, node && document.position(node));
  }
  return days;
}

function parseCooldown(text: string): Cooldown {
  const document = parseYaml(text);
  const updates = child(document.root, 'updates');
  const cooldown = (updates ? readSequence(document, updates) : [])
    .filter((update) => {
      const ecosystem = child(update, 'package-ecosystem');
      return ecosystem && readText(document, ecosystem) === ECOSYSTEM;
    })
    .flatMap((update) => child(update, 'cooldown') ?? [])
    .find((node) => resolveAlias(node).kind === 'mapping');
  if (!cooldown) {
    return NONE;
  }
  const hasVersionDays = VERSION_KEYS.some((key) => readDays(document, cooldown, key) > 0);
  const hasFilter = FILTER_KEYS.some((key) => {
    const node = child(cooldown, key);
    return node && Boolean(readSequence(document, node).length);
  });
  return {
    days: Math.max(readDays(document, cooldown, 'default-days'), 0),
    findings: [
      ...(hasVersionDays
        ? [
            ignored(
              'Dependabot cooldown semver-major/minor/patch-days are not supported and were ignored',
            ),
          ]
        : []),
      ...(hasFilter
        ? [
            ignored(
              'Dependabot cooldown include/exclude filters are not supported and were ignored',
            ),
          ]
        : []),
    ],
  };
}

/** Reads the cooldown that Dependabot's configuration sets for actions. */
export async function readCooldown(files: RepoFiles): Promise<Cooldown> {
  const texts = await Promise.all(CONFIG_PATHS.map((path) => files.read(path)));
  const text = texts.find((candidate) => candidate !== undefined);
  try {
    return text === undefined ? NONE : parseCooldown(text);
  } catch (error) {
    if (!(error instanceof YamlError)) {
      throw error;
    }
    return {
      days: 0,
      findings: [ignored(`ignoring malformed Dependabot config: ${error.message}`)],
    };
  }
}

const AGE_UNITS = [
  [DAY, 'd'],
  [HOUR, 'h'],
  [MINUTE, 'm'],
] as const;

function formatAge(age: number): string {
  const [size, unit] = AGE_UNITS.find(([length]) => age >= length) ?? [MINUTE, 'm'];
  return `${Math.floor(age / size)}${unit} ago`;
}

/** Points out a release that is newer than the cooldown, or than three days. */
export function freshTagFinding(
  repository: string,
  tag: string,
  published: string,
  days: number,
  now: number,
): Finding | undefined {
  const age = now - Date.parse(published);
  // An unreadable date gives NaN, which no comparison accepts.
  if (!(age < (days || FRESH_DAYS) * DAY)) {
    return undefined;
  }
  const name = `${repository}@${tag}`;
  const released = formatAge(Math.max(age, 0));
  return {
    category: Category.FreshTag,
    severity: 'info',
    dependency: name,
    detail: days
      ? `pinned tag ${name} was released ${released}, newer than your configured cooldown (${days} ${days === 1 ? 'day' : 'days'}); cooldown only warns and does not hold back fresh releases, so review this release before merging`
      : `${name} was released ${released} — pinned to a very recent tag with no Dependabot cooldown configured; add a github-actions \`cooldown\` block if you'd rather let fresh releases settle`,
  };
}
