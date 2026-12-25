/** Remembers the answer to each question, and shares one that is under way. */
export class Memo<TValue> {
  readonly #answers = new Map<string, Promise<TValue>>();

  /** Returns the answer for `key`, asking for it once. A failure is not kept. */
  async get(key: string, load: () => Promise<TValue>): Promise<TValue> {
    const known = this.#answers.get(key);
    if (known) {
      return await known;
    }
    const answer = load();
    this.#answers.set(key, answer);
    try {
      return await answer;
    } catch (error) {
      this.#answers.delete(key);
      throw error;
    }
  }
}

/** Runs tasks with at most `limit` of them under way. */
export class Limiter {
  #free: number;
  readonly #waiting: (() => void)[] = [];

  constructor(limit: number) {
    this.#free = limit;
  }

  async run<TValue>(task: () => Promise<TValue>): Promise<TValue> {
    if (this.#free) {
      this.#free--;
    } else {
      await new Promise<void>((resolve) => {
        this.#waiting.push(resolve);
      });
    }
    try {
      return await task();
    } finally {
      // A finished task hands its place on, so the count only grows when idle.
      const next = this.#waiting.shift();
      if (next) {
        next();
      } else {
        this.#free++;
      }
    }
  }
}

export function chunk<TValue>(
  values: readonly TValue[],
  size: number,
): readonly (readonly TValue[])[] {
  return Array.from({ length: Math.ceil(values.length / size) }, (_, index) =>
    values.slice(index * size, (index + 1) * size),
  );
}
