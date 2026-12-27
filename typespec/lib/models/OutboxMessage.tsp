import "@kattebak/typespec-rust-emitter";
import "typespec-electrodb-emitter";

import "../enums/MessageDraftKind.tsp";
import "../enums/OutboxMessageStatus.tsp";
import "../scalars/string.tsp";
import "../util.tsp";

using Kattebak.Rust;

namespace RemitImap;

@doc("Outbound message queued for sending via SMTP")
@entity("outboxMessage", "remit")
@index(
  "OutboxMessage",
  {
    pk: [OutboxMessage.outboxMessageId],
    sk: [],
  }
)
@index(
  "byAccountId",
  {
    index: "gsi0",
    pk: [OutboxMessage.accountId],
    sk: [OutboxMessage.createdAt],
  }
)
@index(
  "byAccountStatus",
  {
    index: "gsi1",
    pk: [OutboxMessage.accountId, OutboxMessage.status],
    sk: [OutboxMessage.createdAt, OutboxMessage.outboxMessageId],
  }
)
model OutboxMessage {
  @doc("Primary identifier")
  @visibility(Lifecycle.Read)
  outboxMessageId: UUID;

  @doc("Reference to sending account")
  @visibility(Lifecycle.Read)
  accountId: UUID;

  @doc("Reference to account config")
  @visibility(Lifecycle.Read)
  accountConfigId: UUID;

  // ============================================
  // Envelope (SMTP MAIL FROM / RCPT TO)
  // ============================================

  @doc("Sender address for MAIL FROM (bounce address)")
  @visibility(Lifecycle.Read)
  fromAddress: string;

  @doc("Display name for From header")
  @visibility(Lifecycle.Read)
  fromName?: string;

  @doc("Recipient addresses (To)")
  @visibility(Lifecycle.Read)
  toAddresses: string[];

  @doc("CC recipient addresses. Empty when none.")
  @visibility(Lifecycle.Read)
  ccAddresses: string[] = #[];

  @doc("BCC recipient addresses. Empty when none.")
  @visibility(Lifecycle.Read)
  bccAddresses: string[] = #[];

  @doc("Reply-To address if different from From")
  @visibility(Lifecycle.Read)
  replyToAddress?: string;

  // ============================================
  // Headers
  // ============================================

  @doc("Subject line")
  @visibility(Lifecycle.Read)
  subject?: string;

  @doc("Generated Message-ID (stored without angle brackets)")
  @visibility(Lifecycle.Read)
  messageIdValue: string;

  @doc("In-Reply-To header value (parent message-id, without brackets)")
  @visibility(Lifecycle.Read)
  inReplyTo?: string;

  @doc("References header values (array of message-ids, without brackets). Empty when none.")
  @visibility(Lifecycle.Read)
  references: string[] = #[];

  // ============================================
  // Content
  // ============================================

  @doc("Plain text body")
  @visibility(Lifecycle.Read)
  textBody?: string;

  @doc("HTML body")
  @visibility(Lifecycle.Read)
  htmlBody?: string;

  @doc("The message this draft forwards, while its text or one of its files is not in the draft yet. Absent when the original is in it, and for every other mail.")
  @visibility(Lifecycle.Read)
  missingOriginalId?: UUID;

  // ============================================
  // Status
  // ============================================

  @doc("Current send status")
  @visibility(Lifecycle.Read)
  status: OutboxMessageStatus;

  @doc("Last error message if status is failed")
  @visibility(Lifecycle.Read)
  lastError?: string;

  @doc("SMTP response code from last attempt")
  @visibility(Lifecycle.Read)
  lastSmtpCode?: int32;

  @doc("Timestamp when message was successfully sent")
  @visibility(Lifecycle.Read)
  @unixTime("milliseconds")
  sentAt?: int64;

  @doc("SMTP server's Message-ID response (if different)")
  @visibility(Lifecycle.Read)
  smtpMessageId?: string;

  @doc("""
    Whether the IMAP APPEND that files a copy in Sent has been confirmed, and
    the uid it produced. Written between the APPEND and the row delete that
    follows it, so a redelivered APPEND event skips straight to the delete
    instead of filing a second copy of the same message.
    
    Four readings, no absent one: the named sentinel `0` means no APPEND has
    been confirmed for this row. The named sentinel `-1` means an APPEND was
    confirmed but the server named no uid for it — UIDPLUS is an extension, and
    a server without it files the copy and reports nothing. Any positive value
    is the uid the server assigned. Only the latter two mean the copy exists, so
    a value neither of them reads as unfiled, which re-files at worst rather
    than dropping the row of a message that reached no folder. The named sentinel
    `-2` means that the server which took the message files the copy by itself.
    Until that copy is found the row stays at `sent` with its text.
    
    Deliberately not paired with a uidValidity: this never addresses the
    message, it only records that the copy exists. Everything that names a
    message forever (Message, Quarantine) stores both.
    """)
  @visibility(Lifecycle.Read)
  appendedUid: int64 = 0;

  @doc("""
    Which send the row is claimed by: the `updatedAt` of the write that took it
    to `sending`. The job that files the copy in Sent carries the same value, so
    the result of a send lands only on the mail that was sent. Absent when no
    send has claimed the mail, and after an edit, another order to send, or a
    send that certainly did not deliver.
    """)
  @visibility(Lifecycle.Read)
  @unixTime("milliseconds")
  claimedAt?: int64;

  @doc("""
    Since when the mail may have arrived: the `claimedAt` of the first send that
    did not certainly fail. Only a certain refusal of that same send removes it.
    An edit, another order to send and a later refusal leave it. The `createdAt`
    of the mail stands for a send that nothing more is known about. Absent when
    the mail certainly has not arrived.
    """)
  @visibility(Lifecycle.Read)
  @unixTime("milliseconds")
  mayHaveArrivedAt?: int64;

  @visibility(Lifecycle.Read)
  @createdAt
  @unixTime("milliseconds")
  createdAt: int64;

  @visibility(Lifecycle.Read)
  @updatedAt
  @unixTime("milliseconds")
  updatedAt: int64;
}

// ============================================
// API Response Model
// ============================================

@doc("Outbox message response")
model OutboxMessageResponse {
  ...PickProperties<
    OutboxMessage,
    | "outboxMessageId"
    | "accountId"
    | "fromAddress"
    | "fromName"
    | "toAddresses"
    | "ccAddresses"
    | "bccAddresses"
    | "subject"
    | "textBody"
    | "htmlBody"
    | "missingOriginalId"
    | "inReplyTo"
    | "references"
    | "status"
    | "lastError"
    | "sentAt"
    | "createdAt"
    | "updatedAt"
  >;

  @doc("Whether an earlier attempt may have delivered this mail, so that sending it again can deliver it twice. It stays true after an edit, and when a later attempt fails. False while the mail is on its way and once it was sent. Absent when the server is older than this field: then only a mail with the status `unfiled` says so.")
  mayHaveArrived?: boolean;

  @doc("Opens this mail in the app, for as long as it is in the outbox. A draft that moves to another account gets another link. Absent when the server is older than this field.")
  link?: string;

  @doc("Files on this message. Empty when it carries none.")
  attachments: OutboxAttachmentResponse[];
}

@doc("A draft made from a message")
model MessageDraftResponse {
  ...OutboxMessageResponse;

  @doc("What a forward could not take along, with the reason, one sentence each. Empty when everything came along, absent for a reply.")
  attachmentsLeftBehind?: string[];
}

// ============================================
// API Input Models
// ============================================

@doc("Input for creating an outbox message")
model CreateOutboxMessageInput {
  @doc("Account to send from")
  accountId: UUID;

  @doc("Recipient addresses (To). Empty for a draft that nobody is in yet. A mail without anybody in To, Cc or Bcc is not sent.")
  toAddresses: string[];

  @doc("CC recipient addresses")
  ccAddresses?: string[];

  @doc("BCC recipient addresses")
  bccAddresses?: string[];

  @doc("Subject line")
  subject?: string;

  @doc("Plain text body")
  textBody?: string;

  @doc("The text as HTML")
  htmlBody?: string;

  @doc("For a reply: the Message-ID of the mail it answers")
  inReplyTo?: string;

  @doc("For a reply: the Message-IDs of all earlier mail in the conversation, the oldest first")
  references?: string[];

  @doc("For a forward that does not have the whole original in it yet: the message it forwards. A send is refused while this is set.")
  missingOriginalId?: UUID;

  @doc("Whether to send immediately or save as draft")
  @harmlessWhen(false)
  sendImmediately?: boolean = false;

  @doc("A key you make up for this draft, such as a random UUID, so that you can repeat the request when its answer got lost. The first request with a key makes the draft. A repeat makes and changes nothing, whatever else is in it: the answer is the mail as it is now, with its own text and `status`. Refused with 409 `draft_gone` once that draft was sent, deleted or given another id. Not together with `sendImmediately`.")
  @minLength(16)
  @maxLength(64)
  draftKey?: string;
}

@doc("Input for drafting a reply to a message, or a forward of it")
model CreateMessageDraftInput {
  @doc("Whether to answer the message or pass it on")
  kind: MessageDraftKind;

  @doc("What the person writes above the signature and the quote.")
  textBody?: string;

  @doc("Needed for a forward. Added to the recipients of a reply.")
  toAddresses?: string[];

  @doc("Who gets a copy, besides those of a reply to everybody.")
  ccAddresses?: string[];

  @doc("Who gets a copy that nobody else sees.")
  bccAddresses?: string[];

  @doc("The account to send from. Absent: the account that received the mail.")
  accountId?: UUID;
}

@doc("Input for updating a draft outbox message")
model UpdateOutboxMessageInput {
  @doc("The account to send from. Left out, it stays the account that the draft has. With another account the draft gets a new `outboxMessageId`, which is in the answer, and the old one no longer works (404). Refused (409) for a mail that may already have arrived, for a calendar message, and while a file of the draft is still uploading.")
  accountId?: UUID;

  @doc("The files that stay on the draft. A file that is not in the list is erased, and an empty list erases them all. Without the list every file stays.")
  attachmentIds?: UUID[];

  @doc("Recipient addresses (To). Left out they stay as they are; an empty list takes everybody out.")
  toAddresses?: string[];

  @doc("CC recipient addresses. Left out they stay as they are; an empty list takes everybody out.")
  ccAddresses?: string[];

  @doc("BCC recipient addresses. Left out they stay as they are; an empty list takes everybody out.")
  bccAddresses?: string[];

  @doc("Subject line. Left out it stays as it is; an empty one makes it empty.")
  subject?: string;

  @doc("Plain text body. When the message has an `htmlBody` too, that is what most recipients see: change both, or make `htmlBody` empty to send plain text.")
  textBody?: string;

  @doc("The text as HTML")
  htmlBody?: string;

  @doc("For a reply: the Message-ID of the mail it answers")
  inReplyTo?: string;

  @doc("For a reply: the Message-IDs of all earlier mail in the conversation, the oldest first")
  references?: string[];

  @doc("Pass `null` in the same call that puts the text of the original in the draft, once its files are in. Left out, it stays as it was.")
  missingOriginalId?: string | null;
}

@doc("A page of the current account's outbox messages.")
model OutboxMessageListResponse is ResultList<OutboxMessageResponse>;
