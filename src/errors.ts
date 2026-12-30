/** Exit codes: 0 success, 1 negative verdict, 2 usage, 3 refused by a rule, 4 blocked by the environment. */
export const EXIT = { ok: 0, verdict: 1, usage: 2, refused: 3, blocked: 4 } as const;

export class VostError extends Error {
  constructor(
    message: string,
    readonly exitCode: number,
  ) {
    super(message);
    this.name = "VostError";
  }
}

/** A rule said no (exit 3). Thrown by pure logic such as `transition`. */
export class Refused extends VostError {
  constructor(message: string) {
    super(message, EXIT.refused);
    this.name = "Refused";
  }
}

export const usageError = (m: string) => new VostError(m, EXIT.usage);
export const refused = (m: string) => new Refused(m);
export const blocked = (m: string) => new VostError(m, EXIT.blocked);
