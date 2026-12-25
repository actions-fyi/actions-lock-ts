import type { Issue } from './issue.ts';

/** A container image that runs without being pinned by digest. */
export interface ContainerImage {
  /** The image without `docker://`, or the Dockerfile's path for a `build`. */
  readonly name: string;
  readonly kind: ContainerImageKind;
  /** The job, service or action that uses it. */
  readonly where: string;
  /**
   * The remote action that names the image, whose maintainer alone can pin it.
   * Absent when the repository's own files name it.
   */
  readonly action?: string;
}

/**
 * How the image is chosen: by a `tag`, by an `expression` at run time, or by a
 * `build` from a Dockerfile.
 */
export type ContainerImageKind = 'tag' | 'expression' | 'build';

const DOCKER_PREFIX = 'docker://';
const DIGEST = '@sha256:';
const EXPRESSION_START = '${{';

export function isDockerUse(value: string): boolean {
  return value.trim().startsWith(DOCKER_PREFIX);
}

/** Reads an image reference. Undefined when there is none, or it has a digest. */
export function readImage(value: string, where: string): ContainerImage | undefined {
  const text = value.trim();
  const name = (isDockerUse(text) ? text.slice(DOCKER_PREFIX.length) : text).trim();
  if (!name || name.toLowerCase().includes(DIGEST)) {
    return undefined;
  }
  return { name, kind: name.includes(EXPRESSION_START) ? 'expression' : 'tag', where };
}

const HEADLINES: Readonly<Record<ContainerImageKind, (image: ContainerImage) => string>> = {
  tag: ({ name }) => `container image ${name} is not pinned by digest`,
  expression: ({ name }) =>
    `container image \`${name}\` is chosen at runtime, so the lockfile can't check it`,
  build: ({ name, action }) =>
    `${action} builds its container from ${name}; the lockfile doesn't cover its base image`,
};

function headline(image: ContainerImage): string {
  return HEADLINES[image.kind](image);
}

function describeTag(name: string, isOwn: boolean, actions: readonly string[]): string {
  const start = 'the lockfile pins action commits, not container images;';
  return isOwn
    ? `${start} pin it as ${name}@sha256:…`
    : `${start} ask the maintainer of ${actions.join(', ')} to pin it by digest`;
}

function imageIssue(workflow: string, uses: readonly [ContainerImage, ...ContainerImage[]]): Issue {
  const [image] = uses;
  const actions = [...new Set(uses.flatMap(({ action }) => action ?? []))];
  const isOwn = uses.some(({ action }) => !action);
  const [parent] = actions;
  const remediations: Readonly<Record<ContainerImageKind, string>> = {
    tag: describeTag(image.name, isOwn, actions),
    expression:
      'use a literal image pinned by digest where possible, or pin each value of the matrix or input by digest',
    build: `ask the maintainer of ${image.action} to pin its base image by digest`,
  };
  return {
    finding: {
      category: 'container-image',
      severity: 'warning',
      workflow,
      ...(parent && !isOwn && actions.length === 1 && { parent }),
      detail: `${headline(image)}; used by ${uses.map(({ where }) => where).join(', ')}`,
      remediation: remediations[image.kind],
    },
  };
}

/** Reports each image once, with every place that uses it. */
export function imageIssues(workflow: string, images: readonly ContainerImage[]): readonly Issue[] {
  const unique = new Map(images.map((image) => [JSON.stringify(image), image]));
  return [...Map.groupBy(unique.values(), headline).values()].flatMap(([first, ...rest]) =>
    first ? [imageIssue(workflow, [first, ...rest])] : [],
  );
}
