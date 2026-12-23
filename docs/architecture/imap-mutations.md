# IMAP mutation rules

An IMAP mutation is any operation that changes state on the remote mail server: folder create, rename, delete; message move, copy, delete, flag; append. The remote server is the source of truth; the local database is a projection of it. A mutation is therefore not done when the local row is written — it is done when the server has confirmed it.

## R1. Every IMAP mutation uses the mutator pattern

A mutation is a record-pending state change, settled by confirmation:

1. Write the local record with a pending marker (`syncStatus: pending`, or the operation's equivalent).
2. Enqueue the remote operation.
3. The worker performs it and writes back the settled state (`synced`, with the server's canonical values — e.g. the normalized path) or `failed`.

No fire-and-forget writes to the server. No local state that claims server truth before confirmation. Reconciliation treats pending records as in-flight, never as absent — a reconcile sweep must not delete or rebuild a record whose mutation has not settled.

A mutation may settle by deleting its own record: a send APPENDs the message to Sent and then drops the outbox row, so the delete is the confirmation. Where that is the design, the record's absence is a settled state and every reader of it treats a 404 as the confirmed outcome, not a failure — but only where the flow says so, because absence otherwise means a pending record that went missing.

**A send is claimed before it leaves, and a claimed mail is never sent by another job.** SMTP has no way to ask whether a mail arrived, so a send cannot be repeated and checked like the mutations here. Right before the worker hands the mail over, one conditional write takes the outbox row from `queued` to `sending`. That is the claim. It holds only while the row is still the one the mail was built from, so one delivery of the job wins it, and no other status is an order to send. The worker gives the claim back only when the mail certainly did not leave: the connection failed before the whole mail was handed over, or the server refused it. After five minutes it says `failed` instead of giving back, because the queue may have used up its deliveries by then. Every settle names the claim it belongs to by the row's `updatedAt`, which every write moves forward. So a worker that was slow never settles a send that the person ordered after it, and the request that queued the mail never takes back a row that a worker has had.

**Only the scheduler settles a claim whose worker stopped, and only when the claim is dead.** Another delivery proves nothing: the first worker can still be sending. So a delivery that finds a claim leaves it alone. A send has fifteen minutes from its claim on. After that the worker no longer lets the end of the mail out, and a server accepts no mail without it. Thirty minutes after the claim nobody can still be sending on it. The scheduler's next tick then settles the row as `unfiled` with the reason, and the person decides.

## R2. Every dependent operation decides: wait or reconcile — explicitly

Any operation that reads or references a record with a pending mutation must choose one of two models, and the choice is a design decision stated in the PR or design doc, never an implicit default:

- **Wait**: block until the mutation settles, then bind to the confirmed record. Failure surfaces before the dependent write exists.
- **Reconcile**: bind optimistically and design the reconciliation path that repairs the reference when confirmation changes the record. The repair path is part of the change, not a follow-up.

Default guidance: dependent writes wait (a filter binding a just-created folder, a move into it — cheap to block, and cross-queue ordering between mailbox and message queues is not guaranteed). Independent reads may show pending state, honestly labeled.

## R3. Every placement transition is a conditional write, and the placement fields are the lock

A message's placement is the four fields that say where the message is and what is happening to it: `status`, `syncStatus`, `mailboxId`, `uid`. Every write of any of them is a **transition** — one `UPDATE … WHERE messageId = ? AND <expected placement> RETURNING`, issued through `IMessageRepository.transitionPlacement`. No lock row and no version column: a second mechanism that can disagree with the fields every reader already consults is worse than the fields themselves. This generalizes `folder-rename-and-delete.md` D3 from folders to messages.

The predicate names the state the caller decided against, not merely the row's id. A mutator that read a row at `active` / INBOX / uid 42 and decided to move it writes `WHERE status = 'active' AND mailboxId = <INBOX> AND uid = 42`. What the caller did not read, it does not predicate on.

**The rule is enforced by the type system, not by remembering it.** The placement fields — `status`, `syncStatus`, `abandonedMutation`, `mailboxId`, `uid`, `originalMailboxId`, `originalUid` — are absent from `UpdateMessageInput`, so the general-purpose `update()` cannot carry one. Four doors write a placement and there are no others. `transitionPlacement` takes a predicate. `saveSighted` stores a mail that sync found, and its claim on the row carries the predicate. `renumberUids` changes a UID after a cursor rebuild, and only while the row still has the UID the rebuild read. The settle in `updateUid` takes no input object and writes what the mail server confirmed. A predicate-less placement write is a compile error, and `message-placement-doors.test.ts` fails the build if that stops being true.
**A redelivered worker asks whether ITS mutation is still outstanding, not whether any is.** A move to Trash records `moving`, a permanent delete records `deleting`, a copy records `moving`; a row carrying the other one belongs to a different mutation, and reading it as merely "unsettled" is how a redelivered COPY issues a second copy the server has no way to undo. The shared `isPlacementUnsettled` predicate answers a different question — "may a dependent operation bind this row" — and belongs to callers like `flag-push` that are waiting on somebody else's work.

**A failed predicate means someone else won.** The transition returns nothing. The loser never blind-retries and never writes anyway: it re-reads the row and re-decides against what it now says — skip, refuse with 409, take a different branch. Losing is an ordinary outcome, logged as one, not an error.

The lanes are genuinely concurrent, which is what makes this load-bearing. User moves, deletes and Empty Trash ride a FIFO queue grouped by `accountId`, so they are ordered against each other; `PLACEMENT_MOVE_PUSH` rides a standard queue and is ordered against nothing (`deploy/vps/queues.json`). Read-then-filter-then-write over a snapshot cannot be made safe by queue ordering, and a comment claiming otherwise is wrong.

### The placement states

`status` and `syncStatus` are read as a pair. Neither alone is a state.

| state | pair | meaning |
| --- | --- | --- |
| settled | `active` + `synced` or `pending` | a faithful projection; no mutation outstanding |
| moving | `moving` + `synced` or `pending` | a move or copy is in flight |
| deleting | `deleting` + `synced` or `pending` | a delete or Empty Trash is in flight |
| retrying | `moving` or `deleting`, + `failed` | an attempt failed; a redelivery is coming |
| abandoned | `active` + `abandoned`, plus `abandonedMutation` | the named mutation gave up, and the row was put back on its source |

`syncStatus: pending` on an `active` row means nothing: an ordinary inbound sync writes it and nothing later promotes it. `failed` is a transient attempt marker — the move, delete and copy handlers write it and re-throw for redelivery — so it never means give-up on its own. Give-up is `abandoned`, written together with the row's return to its source. The caller holds the server's own answer rather than an inference: the source still has the mail, or no folder can prove which mail it is (R4).

**A give-up names the mutation it gave up on.** `abandonedMutation` carries it, and is read only while `syncStatus` is `abandoned` — outside that gate it is `none` and says nothing, the way `originalUid` says nothing once a placement has settled. It exists because the hand-back erases the evidence: restoring the row sets `status` back to `active`, and `status` was the only field naming the mutation that was outstanding. Without it a surface can see that something was abandoned and not what, which is how a move that handed back came to be reported to the user as a failed delete, under a button that deleted the message.

**A `deleting` row says whose mark it carries.** A permanent delete of one message and Empty Trash both write `deleting`, and each settles only its own rows. The permanent delete also writes `abandonedMutation: delete`; Empty Trash writes `none`. Giving a row back, and removing it after a permanent delete, both predicate on the mark, the folder and the uid. The event of one delete therefore never settles a later delete of the same message.

**An erase names the folder's UIDVALIDITY.** A uid names the mail the user confirmed only under the UIDVALIDITY it was read with. Both erase events carry it, and the worker sends nothing to a folder that serves another one. An event without it erases nothing: the message goes back to its folder and shows as not deleted.

**Empty Trash erases a mail only when it holds every row of it.** The server holds a mail that was moved out of Trash until its move has run, and nothing orders the two: a move can wait for a retry, and a host may have queues without an order. Empty Trash reconciles. The press marks the rows whose uid belongs to Trash, and a move does not take a marked row. It leaves alone a row whose move into Trash has not settled, and a row that waits for a permanent delete of its own. In one read the worker takes the rows in Trash and the rows on their way out. It claims an unmarked row right before the expunge, and a lost claim spares its uid. So does a row on its way out, also when a second row for the same mail is marked. A move out that gave up leaves Trash as the row's last source. An unmarked row that says so was not in Trash at the press, so its mail stays until the user empties Trash again, and the claim names the last source as it was read. A mail without a row stays on the server until sync lists it: it can be one that is on its way out, and a user can move it as soon as it has a row.

**A sweep of Empty Trash gives a mark back only when the server no longer has that mail in Trash.** The worker reads the rows before the SELECT and searches after it, so a uid that the search does not return is gone for good, and no later move can lose its mail. A mail the server still has keeps its mark, because another sweep may be erasing on it. So a sweep writes nothing to a second row of a spared mail. The row that spared it stands for the mail. The second row stays marked, and after an hour the scheduler sends it to the worker, which gives it back as not deleted, unless Trash is emptied first. A refusal is not a sweep: it gives back every row that Empty Trash marked.

**A lost erase is sent again, and only the worker settles it.** The scheduler sends a permanent delete whose event was lost with the UIDVALIDITY the folder has at that moment, and only while the folder does not wait for a rebuild. A rebuild gives every row its new uid, or none when it cannot tell which mail is the row's own. So a row that still waits has no uid from an older UIDVALIDITY, and the worker does all its checks again. The event that was queued before the rebuild erases nothing: it gives the mail back. A row that Empty Trash marked is sent without one, so the worker gives it back. The scheduler never gives an erase back itself, because the worker may be erasing that mail at the same moment. An account that needs a sign-in keeps its erase waiting until it connects.

**A permanent delete erases only a mail it has recognised.** The server must show the confirmed mail at the uid, and the worker claims its row right before the expunge. An equal envelope and size prove a mail with a Message-ID. The Message-ID alone is not enough, because another delivery can carry the same one. Otherwise only equal content proves it, so a mail without a Message-ID is downloaded and compared. When the server shows something else or nothing at all while the uid is still there, the message goes back and the folder is rebuilt. A mail with neither a Message-ID nor a stored body cannot be recognised, so a permanent delete gives it back; Empty Trash still erases it. A search never allows an erase: it answers with the best match in a folder, not with the mail at the confirmed uid.

**A mail that is not at its uid may still exist.** Before the worker removes the row, it asks every selectable folder the server lists at that moment, also one Remit has no row for. It looks for the mail itself, by envelope and content, and leaves out the copies that other rows list. A mail that may still be in one of the folders keeps its row and shows as not deleted.

**Giving a mail back never removes its row.** The row holds the category and the Undo folder, and the server has neither. A row that lost its place in the list goes back too: the folder is marked for a rebuild first, and the rebuild lists the mail again under the same row.

Two give-ups deliberately carry no marker. `flag-push` never writes a placement at all — its give-up lives on its own marker row and in an operator alert. `placement-move-push` does write one: a push that gives up restores the row to its source and drops its marker, so the message stops being stuck. It leaves `abandonedMutation` at `none` all the same, because Remit's own classification filing is not a mutation the user asked for, and a per-message treatment would report a failure against an intent nobody formed. The alert is that give-up's whole surface.

Three consequences every reader gets from this:

- A dependent mutation blocked on an unsettled placement waits on any in-flight or retrying state and refuses only `abandoned`. A mid-retry row is about to succeed; that is what the settle ceiling is for.
- A sighting from the server repairs any `active` row, whatever its `syncStatus`. `active` is exactly the set nothing else is coming for.
- Sync waits on a row that is mid-move or mid-delete. A mail that could be that row's holds the folder's UID cursor below it until the mutation settles, so the next round serves it again. This also holds for a mail in the folder the row is on its way to: another client can have put it there.

## R4. A row is bound to a mail only on proof

The proof is the UID the server confirmed (COPYUID), an equal envelope and size, or equal content. A mail with the same Message-ID and Date and other content is not proof. The server may have rewritten the mail, or it may be another one.

- **A mutation sends the UID on the row, never the one in its event.** A cursor rebuild gives rows new UIDs while events wait in the queue, and the old number can name another mail. The handler reads the folder before the row, because the rebuild renumbers the rows before it returns the folder to `normal`.
- **Without proof the mutation gives up.** The row goes back to its source with its labels, marked `abandoned`, and is bound to nothing. Sync lists the mail in the destination as a mail of its own.
- **A `moving` row without a source folder has no UID in any folder.** `lacksSource` says so, and every path that turns a row into a folder and a UID asks it, through `uidMailboxIdOf` or the binding. No command is sent for such a row, nothing that sync sees at its number is written on it, and a user action on it gets a 409. A fresh copy is such a row until its COPYUID lands. An undone spam report of an earlier release can be one too, and `redriveStrandedPlacements` settles it: it marks Junk for a rebuild and gives the row back there without a UID, and sync binds it by content.
- **UID `0` on a row that is not a fresh copy means that a rebuild could not tell which mail is its own.** No command is sent for it, and no handler looks for a uid to fill in: with two identical copies in the folder, that search would pick the other one. A move or delete that finds such a row gives it back, and sync binds the row to its mail by content. The row goes only after an empty scan of every folder, by the rule below.
- **An empty scan removes a row only when no mail arrived anywhere while it ran.** The folders are asked one after the other, so a mail can move from one that is still to be asked to one that already answered. The worker notes the UIDVALIDITY and UIDNEXT of each folder before it searches it. After the last one it lists the folders again and selects each one again. UIDNEXT changes whenever a mail is added (RFC 9051, 2.3.1.1). So a value that differs or is missing, or another set of folders, means that the mail may still exist, and the row is given back.
- **A folder says "absent" only for a mail with a Message-ID, after a search for that Message-ID.** A server may decode a header before it searches: Dovecot reads an encoded word first, so the text as written is not found. So a mail whose Message-ID holds a space, an encoded word or a character outside ASCII is in doubt. A mail that looks the same with other content is doubt too. In doubt the row stays. A mail without a Message-ID is never absent by a search. It is searched for by the day it arrived, which can change when a mail is filed again, so finding none says nothing. Not by the text of its Date, because whether a server finds a mail by that differs per server. Not by its size, because a server can add a header when it files the mail. So the row of such a mail that is gone from the server stays, and a delete gives it back as not deleted, each time again. No sync round removes it; only the rebuild after a UIDVALIDITY change does.
- **A mail is compared only up to 10 MiB.** The hosted worker has 128 MiB for everything it does, and a mail is held whole while it is compared. The size is the one that comes with its envelope, so the check costs no request, and a larger mail is never asked for. A size of 0 means that the server did not say it, and counts as too large. A mail within the limit is read in one piece, on the connection that is already open. Above the limit its identity stays undecided. Sync lists it as a mail of its own and goes on with the folder, and the row it could belong to stays as it is. A search answers "in doubt". A permanent delete that needs its content gives it back. A mail whose Message-ID, envelope and size are equal is recognised at any size, without a download. A stored body is read whole once, for the hash of a row from before the hash existed. This host has parsed that body before, which takes several times its size.
- **Sync looks again before it writes a fetch that a move may have overtaken.** A move can land between the FETCH and the read of the rows. So when a fetched mail could be the mail of a row from elsewhere, the round asks the synced folder once more which of those UIDs it still holds, and counts `\Deleted` as gone. For a mail that left it writes nothing, and the watermark moves on. The folder is selected again even when it is open, because an open session can answer for mail that has left. When its UIDVALIDITY is not the one of the FETCH, the round throws before it writes. The queue sends it again, and its cursor check starts the rebuild. A queued structure repair follows its message to the new folder, and is cleared only when its own row was saved or the server has nothing usable for it.
- **A body is fetched only from the folder the row's UID belongs to.** The body is stored with the hash that says from then on which mail this is. While a move waits, the UID is one of the source, so opening a mail without a stored body answers 409.
- **A failed read is not an answer.** An error from storage or the mail server fails the event, and the queue retries it a bounded number of times. A `NO` without a response code is such an error, because it can be temporary. Only `NONEXISTENT`, `NOPERM` and `CANNOT` say that a folder stays closed.
- **A row in flight keeps the pair it left.** `originalMailboxId` and `originalUid` say which folder the uid belongs to, so nothing clears them before the move has settled. An event acts only on a row that waits for the move between its own two folders.

## FAQ

**Why not always wait?** Standalone mutations with no dependent write (creating a folder from settings) gain nothing from blocking; optimistic display with a pending marker is honest and snappy.

**Why not always reconcile?** Reconciliation is the more machinery: every reference to the record needs a repair path, and each missed one is a dangling-reference bug. Waiting costs seconds once; reconciliation costs correctness forever after.

**What happens on wait timeout?** The dependent write is not made. The pending record remains and settles on its own; the user is told the dependency failed and can retry against the same record — retry must not create a duplicate.

**Does this apply to reads?** No. Reads show the projection, including pending state. The rules govern mutations and writes that depend on them.

**What does a client see when it loses a placement transition?** 409, naming the mutation already outstanding on the message. The row exists — the caller read it — so a lost compare-and-set is a conflict, not a 404.