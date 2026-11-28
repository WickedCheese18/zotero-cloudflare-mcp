// Minimal stand-in for the Workers-only "cloudflare:workers" module, for unit tests in Node.
export class WorkerEntrypoint {
  constructor(
    public ctx: unknown,
    public env: unknown,
  ) {}
}
export const env = {};
