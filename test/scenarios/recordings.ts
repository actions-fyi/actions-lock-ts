import type { Finding } from '../../src/index.ts';
import type { Scenario } from './scenarios.ts';

/** What `gh actions-lock` made of a scenario. */
export interface Recording {
  readonly valid: boolean;
  readonly findings: readonly Pick<Finding, 'category' | 'severity' | 'workflow' | 'dependency'>[];
  /** The new content of each file it wrote. Null when it deleted the file. */
  readonly changes: Readonly<Record<string, string | null>>;
}

/** The arguments that make the tool do what the library does. */
export function toolFlags({ mode, options }: Scenario): readonly string[] {
  const isPlainCheck = mode === 'verify' && !options.relock && options.onboard !== false;
  const flags: readonly (readonly [boolean | undefined, string])[] = [
    [isPlainCheck, '--verify'],
    [mode === 'verify' && !isPlainCheck, '--no-fix'],
    [options.relock, '--relock'],
    [options.acceptMoved, '--accept-moved'],
    [options.narrow === false, '--no-narrow'],
    [options.onboard === false, '--no-onboard'],
    [options.migrateLocalActions, '--migrate-local-actions'],
    [options.ignoreLocalActions, '--ignore-local-actions'],
  ];
  return [
    ...(options.paths ?? []),
    '--no-interactive',
    '--json=valid,findings',
    ...flags.flatMap(([isSet, flag]) => (isSet ? [flag] : [])),
  ];
}
