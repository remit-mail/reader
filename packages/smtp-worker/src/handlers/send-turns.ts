/**
 * The deliveries this process is working on, by outbox message. One map for
 * everything that sends the same person's mail: the worker process, or on
 * Cloudflare the tenant's Durable Object. Two of them would each take the
 * other's live claim for dead.
 */
export type SendTurns = Map<string, Promise<void>>;
