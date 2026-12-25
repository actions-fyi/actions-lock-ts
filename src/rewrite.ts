import { canonicalRef, splitRepository } from './pin.ts';
import { keyOfAction } from './issue.ts';
import { formatAction, parseUses } from './uses.ts';
import { findUses } from './workflow.ts';

/** What the `uses:` values of one `owner/repo@ref` change to. */
export interface Rewrite {
  readonly ref: string;
  /** The new name of a renamed repository. */
  readonly repository?: string;
}

/** Rewrites by the lockfile key of the value they replace. */
export type Rewrites = ReadonlyMap<string, Rewrite>;

interface Edit {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

const COMMENT_START = '#';
const LINE_END = '\n';
const SPACES: readonly string[] = [' ', '\t'];
/** What may close a value before its comment: a quote or a flow collection. */
const CLOSERS: readonly string[] = ['"', "'", '}', ']', ','];

/**
 * Finds a comment that belongs to the value ending at `end`. It names the old
 * version as a rule, so it goes with it.
 */
function findComment(text: string, end: number): Omit<Edit, 'text'> | undefined {
  const lineEnd = text.indexOf(LINE_END, end);
  const line = text.slice(end, lineEnd < 0 ? undefined : lineEnd);
  const hash = line.indexOf(COMMENT_START);
  const before = line.slice(0, Math.max(hash, 0));
  const isComment =
    SPACES.includes(before.at(-1) ?? '') &&
    [...before].every((char) => SPACES.includes(char) || CLOSERS.includes(char));
  if (!isComment) {
    return undefined;
  }
  const hasCarriageReturn = line.endsWith('\r');
  return {
    start: end + before.trimEnd().length,
    end: end + line.length - Number(hasCarriageReturn),
  };
}

/** Returns the start of a value in the text, if it is written there literally. */
function findValue(text: string, offset: number, value: string): number | undefined {
  return [offset, offset + 1].find((start) => text.startsWith(value, start));
}

interface StepUse {
  readonly value: string;
  /** Undefined when changing the value would change other places as well. */
  readonly start: number | undefined;
}

function findStepUses(text: string): readonly StepUse[] {
  return findUses(text)
    .uses.filter(({ position }) => position === 'step')
    .map(({ value: written, node }) => {
      const value = written.trim();
      const isShared = node.kind !== 'scalar' || node.anchored;
      return { value, start: isShared ? undefined : findValue(text, node.offset, value) };
    });
}

/**
 * Finds the actions, by lockfile key, that some step names in a way that can't
 * be edited: through a YAML anchor or alias, or with escapes.
 */
export function findFixedUses(text: string): ReadonlySet<string> {
  return new Set(
    findStepUses(text).flatMap(({ value, start }) => {
      const uses = parseUses(value);
      return start === undefined && uses.kind === 'action' ? [keyOfAction(uses.action)] : [];
    }),
  );
}

/** Replaces the values of steps for which `replace` returns another one. */
function editUses(text: string, replace: (value: string) => string | undefined): string {
  const edits = findStepUses(text)
    .flatMap(({ value, start }): readonly Edit[] => {
      const next = start === undefined ? undefined : replace(value);
      if (start === undefined || next === undefined || next === value) {
        return [];
      }
      const end = start + value.length;
      const comment = findComment(text, end);
      return [{ start, end, text: next }, ...(comment ? [{ ...comment, text: '' }] : [])];
    })
    .toSorted((a, b) => a.start - b.start);
  // Joined once: replacing one after another would copy a large file each time.
  const pieces = edits.map(
    (edit, index) => text.slice(edits[index - 1]?.end ?? 0, edit.start) + edit.text,
  );
  return pieces.join('') + text.slice(edits.at(-1)?.end ?? 0);
}

/**
 * Applies rewrites to the steps of a workflow and keeps everything else. The
 * call of a reusable workflow is never changed: the lockfile doesn't lock it,
 * so its ref is its only pin.
 */
export function rewriteUses(text: string, rewrites: Rewrites): string {
  return editUses(text, (value) => {
    const uses = parseUses(value);
    if (uses.kind !== 'action') {
      return undefined;
    }
    const { action } = uses;
    const rewrite = rewrites.get(keyOfAction(action));
    return (
      rewrite &&
      formatAction({
        ...action,
        ...(rewrite.repository && splitRepository(rewrite.repository)),
        ref: canonicalRef(rewrite.ref),
      })
    );
  });
}

/** Turns the given `./…` values of steps into `$/…`. */
export function migrateLocalUses(text: string, paths: ReadonlySet<string>): string {
  return editUses(text, (value) =>
    paths.has(value) ? `$/${value.slice('./'.length)}` : undefined,
  );
}
