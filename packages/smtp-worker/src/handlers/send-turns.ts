/**
 * The deliveries this process is working on, by outbox message. One map for
 * everything that sends the same person's mail: the worker process, or on
 * Cloudflare the tenant's Durable Object. A later delivery in the same process
 * waits here for the one that is busy, instead of settling its claim as a send
 * that stopped. Nothing else depends on it: in another process the claim on the
 * row decides.
 */
export type SendTurns = Map<string, Promise<void>>;
