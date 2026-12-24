namespace RemitImap;

@doc("Status of an outbox message in the send queue")
enum OutboxMessageStatus {
  @doc("Message is being composed, not yet queued")
  draft: "draft",

  @doc("Message is queued for sending")
  queued: "queued",

  @doc("Claimed by one worker, which is sending it. No other delivery of the job sends it.")
  sending: "sending",

  @doc("Message was successfully sent")
  sent: "sent",

  @doc("May have been delivered but is not filed in the Sent mailbox: the account has no Sent folder, the connection dropped after the message was written, or sending stopped before its result was stored. Never re-sent on its own; the user can edit and send it again.")
  unfiled: "unfiled",

  @doc("Permanent failure - exceeded retries or non-retryable error")
  failed: "failed",

  @doc("Cannot be sent until account is reconfigured (e.g. SMTP not configured). Distinct from `failed` — no auto-retry, requires user action. Only a message that waits for the password of its account goes out by itself, once that password is saved.")
  blocked: "blocked",
}
