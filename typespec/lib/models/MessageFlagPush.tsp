import "typespec-electrodb-emitter";

import "../enums/MessageFlagPushState.tsp";
import "../enums/FlagPushOperation.tsp";

namespace RemitImap;

@doc("""
  A read, star or keyword change that the mail server doesn't show yet. At most one
  waits per flag of a mail: a later change of the same flag takes its place. It names
  the mail and no UID, because the job reads where the mail is when it runs.
  """)
@entity("messageFlagPush", "remit")
@index(
  "MessageFlagPush",
  {
    pk: [MessageFlagPush.messageId],
    sk: [MessageFlagPush.flagName],
  }
)
@doc("The waiting changes of an account, for its unread counts and for its removal.")
@index(
  "byAccountId",
  {
    index: "gsi0",
    pk: [MessageFlagPush.accountId],
    sk: [MessageFlagPush.messageId, MessageFlagPush.flagName],
  }
)
model MessageFlagPush {
  @doc("The mail.")
  @visibility(Lifecycle.Read)
  messageId: UUID;

  @doc("The flag, such as \\Seen or \\Flagged. A plain string, because it is part of two keys.")
  @visibility(Lifecycle.Read)
  flagName: string;

  @doc("Account the message belongs to.")
  @visibility(Lifecycle.Read)
  accountId: UUID;

  @doc("Account config id, for thread/address lookups.")
  @visibility(Lifecycle.Read)
  accountConfigId: UUID;

  @doc("The folder of the mail when the change was made. Only the unread counts use it.")
  @visibility(Lifecycle.Read)
  mailboxId: UUID;

  @doc("Whether the server gets the flag or loses it.")
  @visibility(Lifecycle.Read)
  operation: FlagPushOperation;

  @doc("Not read any more. It goes with the column.")
  @visibility(Lifecycle.Read)
  state: MessageFlagPushState = MessageFlagPushState.pending;

  @visibility(Lifecycle.Read)
  @createdAt
  createdAt: int64;

  @visibility(Lifecycle.Read)
  @updatedAt
  updatedAt: int64;
}
