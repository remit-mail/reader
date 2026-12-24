import "@kattebak/typespec-rust-emitter";

import "../enums/RescanFailureCode.tsp";
import "../scalars/string.tsp";
import "./Spam.tsp";

using Kattebak.Rust;

namespace RemitImap;

@doc("Messages to check again for spam and category (RFC 041).")
model RescanInput {
  @doc("The messages to check, all of this account, at most 10 in one call")
  @minItems(1)
  @maxItems(10)
  messageIds: UUID[];

  @doc("Also move a message that is judged to be spam to Junk. Where the mail server empties Junk by itself, that message stays and only gets the label. Without it messages are only judged and labelled, and none is moved.")
  move?: boolean = false;
}

@doc("One message the rescan checked.")
model RescanSuccess {
  messageId: UUID;
  verdict: MessageSpamVerdict;

  @doc("Names of the labels the rescan applied to the message.")
  labels: string[];

  @doc("Whether the rescan moved the message to another folder. Only a rescan with `move` moves.")
  moved: boolean;
}

@doc("One message the rescan left unchecked.")
model RescanFailure {
  messageId: UUID;
  code: RescanFailureCode;

  @doc("Whether the same id may succeed on a later call: true for `RateLimited` and `DailyCap`.")
  retryable: boolean;
}

@doc("The outcome per message, as SQS `SendMessageBatch` answers. The call succeeds when some messages fail.")
model RescanResult {
  successful: RescanSuccess[];

  @failureCount
  failed: RescanFailure[];
}
