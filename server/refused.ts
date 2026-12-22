/** A request the server will not carry out, with the reason in plain words and the HTTP status it travels as. */
export class Refused extends Error {
  readonly status: number;
  readonly extra: Record<string, unknown>;
  constructor(message: string, status = 400, extra: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}
