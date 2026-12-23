/**
 * How long one send may take, from its claim on. After this the worker can no
 * longer finish handing the message over, see `sendMail` in
 * `@remit/smtp-service`. A message of 25 MiB fits at 300 kbit/s.
 */
export const SEND_TIME_LIMIT_MILLIS = 15 * 60 * 1000;

/**
 * When a claim is dead: no worker can still be sending on it. The time beyond
 * the limit is for the bytes that were already in the socket, the wait for the
 * server's answer, and two hosts whose clocks differ.
 */
export const SEND_CLAIM_DEAD_AFTER_MILLIS = 2 * SEND_TIME_LIMIT_MILLIS;
