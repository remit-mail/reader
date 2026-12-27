# Folder rename and delete

Applies the IMAP mutation rules (`imap-mutations.md`) to folder create, rename and delete. R0 (the mail server wins), R1 (record pending, settle on confirmation) and R2 (every dependent chooses wait or reconcile, explicitly) are not re-opened here; this document says what they mean for these operations.

## Decisions

### D1. The mailbox row is the durable record, and its state field is total

`syncStatus` is required with a default of `synced`, over `synced`, `pending`, `deleting`, `failed` and `gone`. The first four are states of a folder that people see, and `gone` hides one (D17). A row the sweep inserted from a server LIST is confirmed, so it is `synced`. The transitions in D3 are SQL predicates, so a row with no `syncStatus` could never start a mutation.

### D2. `fullPath` is always a path the server holds; the rename target lives in `pendingPath`

A rename records the target in `pendingPath` and leaves `fullPath` alone. The settle writes the confirmed path into `fullPath` and clears `pendingPath`.

Because `fullPath` never names a path the server does not hold, nothing that resolves a folder path from the row is exposed to a path that does not exist, and a failed rename needs no unwinding for the folder or its descendants: dropping `pendingPath` is the whole revert.

The confirmed path is the one ImapFlow resolved, not one the server echoed. IMAP's RENAME reply carries no path; `ImapFlow.mailboxRename` returns a `newPath` built client-side with the namespace prefix applied, special names resolved and the delimiter joined. That fixes namespace-prefix and delimiter drift, but it does not detect a server that stores a different name, and D9 forbids treating a later LIST as authoritative. That case is not covered.

### D3. Every transition is a conditional write, and the state field is the lock

`MailboxRepo` sets state only when the row is in an accepted from-state, as one `UPDATE … WHERE … syncStatus IN (…) RETURNING`. No `mailbox_lock` row participates: a second mechanism that can disagree with `syncStatus` is worse than one that is enforced. An unrelated metadata write — the sweep persisting fresh counters — cannot make a transition lose: it leaves `syncStatus` alone, and it leaves `updatedAt` alone while a change is recorded (D10).

The predicate is over the states in the state machine below, not over the enum values: `pending` covers both a create and a rename in flight, and `failed` covers a failed create, a failed rename and a failed delete. The transition therefore also takes a `pendingPath` predicate — a value to match, or explicitly absent — and every caller that means one of those states supplies it. A caller that ends one certain change also gives the time that change was recorded (D10).

Without it a redelivered create can settle a row a rename has claimed. A create settles; its acknowledgement is lost; the user renames the folder; the create is redelivered, CREATE collides and ImapFlow reports `{created: false}`, which is treated as success; the create settle writes `synced` while `pendingPath` is still set. The rename settle's guard then no longer matches, and the RENAME never runs.

**Invariant: `pendingPath` is non-null only while `syncStatus` is `pending` or `failed`.** The create settle's predicate requires `pendingPath` absent, so it does not match a row a rename has claimed, and the create resolves as superseded. The invariant spans two columns, so it is not expressible as a database CHECK; it holds because the transition is the only writer of either field. `syncStatus` and `pendingPath` are absent from `UpdateMailboxInput`, so bypassing the transition is a type error.

A client that loses the compare-and-set gets **409** naming the intent already in flight. Existence is established by the handler's read beforehand, so a lost CAS is a conflict; when the row disappeared in between, a single primary-key read on the conflict path reports it as 404.

### D4. A refusal that can never succeed is 400, a race is 409, an unready target is 422

400: deleting INBOX, renaming INBOX, renaming a folder to a path that canonicalizes to INBOX (D5), deleting a folder that has child folders, deleting a folder that durable references are bound to (D16). None become possible by retrying the same request.

409: a lost compare-and-set on the folder being mutated, or a delete that was confirmed for fewer mails than the folder holds by now (D13).

422: a write that binds to a folder whose own mutation has not settled (D12, first row). The error body carries no machine-readable code, so the status is the only thing a client can branch on, and "something else is already changing this folder" and "the folder you are pointing at is not ready yet" need different copy.

### D5. Renaming INBOX or renaming to INBOX is refused

The server would move INBOX's messages to the new name and leave INBOX behind, empty. That strands the account's inbox appointment on the renamed row, and the moved messages get new UIDs under a different `UIDVALIDITY`, voiding the row's cursor.

Conventional role names are allowed rename targets. The sweep retains every selectable folder, including unflagged name candidates beside a server-flagged folder. Name matching resolves roles; it never suppresses or deletes a real folder from the projection. Exactly one name candidate at the root or directly under INBOX is `Detected`; multiple candidates remain `Proposed`, with the best-ranked candidate preselected. Archive names do not include All Mail.

A user who wants to move INBOX's mail moves the mail.

### D6. A subtree rename is one intent recorded over N rows, in one transaction

RENAME renames the whole subtree on the server in one command, so recording the intent is all-or-nothing: one conditional UPDATE over the folder and every row under its path, each to `pending` with its own rewritten `pendingPath`. If any row in the subtree is not in an accepted from-state, the whole intent is refused with 409 — a descendant already mid-mutation blocks its ancestor.

The settle is a different atomicity requirement; see D15.

### D7. A folder change reads as failed only when nothing will try it again

This holds for a create, a rename and a delete. The row stays `pending` or `deleting` for as long as the queue will redeliver the event, so a dropped connection never looks like a refusal and every dependent goes on waiting. It moves to `failed`, with the reason, in four cases: the change is refused for good, by the server with a code that is final or by a check of the worker (D13), the folder of a rename is gone (D10), the last attempt failed, or the account has to sign in again.

Each of the four acks the event, so a dead-letter queue holds the events of folders that still wait, and sending one again finishes its change. The row and the queue are two stores: an event can come again after its row has moved on. D10 says what it may still do then.

The worker never records a change as `failed` when it landed on the server and lost only its local write. The row keeps waiting, also after the last delivery, and the next delivery, a redrive or the next folder sync finishes the write.

A `failed` create row lasts until the next sweep, which removes the row of a folder the server does not hold. A dependent that waited by `mailboxId` reads that missing row as the refusal. If the sweep does find the folder, because the last attempt reached the server and only its answer was lost, the row keeps `failed` until the user dismisses it, and an import binds to it. The sweep leaves a `pending` row alone, so it never removes one between two attempts.

The queue's own policy is the only limit on attempts. Two queues carry folder changes and their limits can differ, so the worker asks for the limit of the queue that delivered the event. A folder change does not run when that queue has no limit. Everything that can fail in an attempt, the account read included, counts as a failed attempt.

When the worker dies during the last attempt, or the outcome itself cannot be written, the row keeps waiting and the event is dead-lettered. For a create the dead-letter alarm owns that, and `remit redrive` sends the event again. The first start of a release does too.

**A rename or a delete always ends, also when no attempt is left to end it.** Two things see to that, and neither needs a person at the database:

- The folder sync. It compares the change with the server before it does anything else with the row. A change that happened on the server is finished (D8, D14). Any other change turns `failed` when no job can be left for it, and the person asks again. The sync knows that from the time the change was recorded. On a queue that keeps the jobs of an account in order, every change recorded before the sync was asked for has had its turn. There is one exception: the row is written first and the job is sent after that, so a sync that is asked for in between runs before the job. The change then turns `failed`, and its job does nothing when it comes. Nothing is lost, and the person asks again. On a queue without an order a job can still come for as long as the queue keeps it, so the host sets that time in `folderChangeOutlivesMs`.
- A host whose own code reads the dead-letter queue. It calls `recordGivenUpChange` with the event, and the folder reads as `failed` at once.

A rename that was given up this way and did happen on the server is `failed` only until the next folder sync, which finishes it. After such a delete the sync only removes the folder's row (D8). An event that comes after that is an old one, and D10 says why it does nothing.

### D8. A confirmed delete removes the folder's local mail

The messages go through `deleteMessageSubtree`, which deletes a message plus its child tables and writes the `message.removed` outbox row per message that cleans the search index. Then the mailbox's own child rows go, and last the mailbox row.

The removal is ordered, batched and resumable rather than one transaction: on SQLite one transaction holds the process's only write slot for its whole duration. The row stays `deleting` and visible until the final commit, so a redelivery re-enters the handler, D10's guard sees the intent still standing, and the cleanup resumes where it stopped.

A delete can be cut off after the folder went from the server, with some of its mail already removed here. The next folder sync finishes it while the row says `deleting` and no mail is on its way (D13): the server has no selectable folder at the path, so the rest of the mail and the row go the same ordered way. When the folder is still on the server, the delete turns `failed` and the person can ask again (D7).

A delete that is `failed` is over, and says nothing about a folder that is gone later. So the sweep treats it as any other folder that is gone (D17).

### D9. A surviving folder name is a successful delete

The tagged OK is the confirmation. Deleting a folder that has children removes the messages and keeps the path as a `\Noselect` placeholder, so the name being present in a later LIST does not mean the delete failed. The sweep never inserts a row for a non-selectable folder. D4 refuses this delete at the API; it remains reachable when another client created the children.

### D10. A worker re-reads the intent before touching the server

Each handler proceeds only if the row still carries the intent it was enqueued for, and the guard names one state: `pending` with `pendingPath` matching the event's target for rename, `pending` with `pendingPath` **absent** for create, `deleting` for delete. Otherwise it resolves the job successfully without an IMAP call, logging `superseded` or `already-settled`. A rename and a delete also compare the path in the event with `fullPath`. A create reads the row after it has the connection, directly before CREATE, because the wait for the connection is the long part and the row can change in it. A settle whose CAS finds the row already in its target state acks rather than failing, because failing holds back every later job in the account's FIFO group.

The state alone does not say which rename or delete the folder waits for: a person can ask the same change again after it failed. So the event carries the row's `updatedAt` from the write that recorded it, and that time names the change. While a row is `pending` or `deleting` no other write moves it, it never goes back, and every change recorded later has a later one, whatever the clock says. The rows of one rename all have the same time.

A job only acts for its own change. A rename runs, settles and fails only on rows whose time is not later than its event's, and a delete is recorded as `failed` only on such a row. A job or a dead letter of an earlier change therefore leaves the later one waiting, also when both ask for exactly the same thing.

Only the delete the folder waits for decides about the mail. The worker reads the row directly before it erases or moves mail, and compares the two times. When they differ, the mail stays. A folder that is empty or gone needs no such proof.

`NONEXISTENT` on a RENAME has three readings. Either another client deleted or renamed the folder; or this rename already landed and only its settle was lost, so a redelivery re-issues RENAME from a path that no longer exists; or the server is saying something this code cannot classify. The server's own listing, read through the account's namespace prefix, tells them apart. A source still listed means the rename was refused, whatever the target shows, because another folder can hold that name. Only once the source is gone does a present target mean this rename landed, and the settle runs against it. When the listing holds neither path, another client took the folder: the rename turns `failed` at once, for the folder and its subfolders, and the person reads that the server no longer has it. Everything the listing cannot answer is a failed attempt (D7).

**A rename never removes a folder or its mail.** It cannot know where the mail is now. This **reconciles**: the rows stay as they are, and the next folder sync treats the folder as any other that another client deleted or renamed. A rename that is asked again before that sync ends the same way, unless it asks for the name that the folder has on the server by then: that one settles as a rename that landed.

`ALREADYEXISTS` on a RENAME is read against the same listing. The target can be a folder of another client, or this rename landed before and lost its answer. A source still listed means the name is taken, and that refusal is final. Because the answer says the target is there, it never confirms that the folder is gone.

A delete reads absence the same way. The folder may be gone before the worker reaches it, because another client deleted it or because this delete landed and only its settle was lost, and any of its commands can be the one that finds out. Whichever it is, the folder and its mail are removed only when the server's own listing holds no selectable folder at the path. A response code other than `NONEXISTENT`, a listing that cannot be read, and the wording of an error confirm nothing, and the attempt fails (D7). A local removal that fails after the folder is gone is rethrown with the row still `deleting`, so the redelivery finishes it.

A path does not prove which folder it names. Between a DELETE that landed and the redelivery that finishes its settle, another client can create a new folder there, and a second DELETE would take that folder's mail. So the event carries the `UIDVALIDITY` the row held when the intent was recorded, and the worker compares the server's with it when it opens the folder to take the mail out, and again on the last STATUS before DELETE. The row cannot serve for this: a sync that started before the intent can still write the new folder's value into it. A different value means the folder is gone: the settle runs, no DELETE is sent, and the next sweep finds the new folder. When nothing says which folder it is, because the server refuses STATUS for a folder it lists or either side has no `UIDVALIDITY`, the delete settles as `failed`, with or without `permanent`.

`ImapFlow.mailboxRename` returns `undefined` when the connection is not AUTHENTICATED or SELECTED. An absent result means RENAME was never issued, and the attempt fails.

### D11. Unsettled and failed folders are listed

The folder list returns `deleting`, `pending` and `failed` rows with `syncStatus` and `pendingPath` on `MailboxResponse`. Hiding them turned a stuck mutation into a folder that silently disappears.

### D12. The dependents' R2 choices

| Dependent | Choice | Why |
| --- | --- | --- |
| A filter, move or role appointment binding to a folder | **Wait** — the API refuses a target that is not `synced` (422) | A dangling reference is permanent; blocking costs seconds. |
| A config import binding a filter, role or folder setting to a folder it names by path | **Wait** while the folder is `pending`, which includes a create between two attempts, or `deleting`; bind once it is `synced`, `failed-rename` or `failed-delete`. A `failed` row that no sync has read from the server yet waits for the next one. Only a missing row means the create was refused (D7) | Nobody is there to retry or dismiss a refused change for the import, and the server still holds the folder at `fullPath`. The import binds right after the sweep, which has taken away a folder that is gone (D10). A filter that is bound to a folder that is gone later is switched off. |
| `MESSAGE_MOVE`, `MESSAGE_COPY`, `MESSAGE_DELETE`, `EMPTY_TRASH` | **Reconcile** — resolve the path from the row at execution time instead of the event payload | A rename settling between enqueue and execution would leave a payload path that has moved. Under D2 the row's path is always server-valid. |
| A folder delete, while a move or copy into or out of that folder still has to run | **Wait** — the worker keeps the folder and its mail, and the delete settles as `failed` with the reason | See D13. |
| A folder delete that is recorded when a move or copy out of that folder is given up | **Reconcile** — the job of that move or copy ends the delete as `failed` with the reason, before the mail stops being on its way | See D13. |
| A move or copy into or out of a folder whose delete is recorded | **Wait** — refused before anything is sent. The user can move the mail once the delete has failed | See D13. |
| `FLAG_PUSH`, `PLACEMENT_MOVE_PUSH`, `APPEND_SENT_MESSAGE` | **Immune** — resolve the path from the row | `APPEND_SENT_MESSAGE` can still append into a `deleting` folder. That mail is new, so it stays, and the folder with it (D13). |
| `account-export` | **Immune** — keys export object paths on `fullPath`, which D2 keeps confirmed | An export taken mid-rename names the folder by the path the server held when it ran. |
| `SYNC_MESSAGES`, `SYNC_MESSAGE_BODY` | **Reconcile** | Skip an unsettled folder and resolve terminally; the next sync round is the repair. |
| The mailbox sweep | **Reconcile** — finish a rename or delete that happened on the server, end one that no job is left for, leave every other unsettled row alone, and do not claim a path a recorded rename owns | See D7 and D14. |
| A host that ends a given-up rename or delete (`recordGivenUpChange`) | **Reconcile** — record `failed` without asking the server; when the change did happen, the next folder sync finishes a rename, and after a delete it removes the folder's row (D8) | It has no connection to the mail server, and waiting for one could be cut off again. |
| A failure that comes late | **Reconcile** — it counts only for the change it belongs to | See D10. |
| The labels of role appointments, after the sweep finished a rename | **Reconcile** — moved as soon as the sweep has written the rename, also when the round fails later, and logged when the move itself fails | See D15. |
| Folder list reads | **Reconcile** — show the state | D11. |

A rename-pending folder is skipped by message sync even though its `fullPath` is live on the server. That keeps `pending || deleting` as the single off-server test and costs a few seconds of sync for one folder.

### D13. A delete takes the mail that the person agreed to, and then the folder if it is empty

These are two steps on the server, and mail that arrives later is in neither ([imap-mutations.md](imap-mutations.md) R0).

**The UID says which mail the person agreed to.** A server gives a new mail in a folder a higher UID than every mail that came before it. So the event carries the highest UID that Remit had read in the folder when the delete was recorded (`highWaterMarkUid`), with the `UIDVALIDITY` of the same read. All mail up to that UID goes, also mail that Remit counts and can't list. Mail that Remit itself moved there since its last read has a higher UID. It goes too when its row is from before the delete. No column or table is added for this.

**First that mail goes, the way the person chose.** `permanent` erases it, and `moveMailTo` moves it. Both commands give the UIDs, and never the whole folder. The worker sends nothing when the folder has another `UIDVALIDITY` (D10), or when the server lists fewer mails than it says the folder holds. The rows go right after their mail. They need no claim of their own, because nothing can move or copy a mail out of a folder that is `deleting`.

**Then one STATUS decides about the folder.** It says whether this is still the same folder, and whether it holds mail. Without mail the folder is deleted. With mail it stays, and its row goes back to `synced`: it is an ordinary folder, and the next sync shows the new mail.

**A delete that agrees to no mail takes no mail.** Without `permanent` and `moveMailTo` only an empty folder goes. One that holds mail stays, and the delete settles as `failed` with the number of mails. So does the delete of a folder that Remit has never read. An app that moves the mail out by itself ends with such a delete.

**A `confirmation` is compared when the delete is recorded.** It is the number of mails that the person saw. When the folder holds more by then, nobody can tell which ones the person meant. So the answer is 409, nothing is recorded, and the person is asked again. After that the number plays no part. A delete of only an empty folder is not compared: the count here can be old, and the worker asks the server.

A server that refuses the move settles the delete as `failed`. On a server with MOVE, a connection that drops during it is a failed attempt (D7), and the next one moves what is left of that mail. On a server without MOVE the move is a copy and then an erase, and when it stops between the two a second attempt would copy the same mail again. A retry must not create a duplicate ([imap-mutations.md](imap-mutations.md)), so there a lost connection or a refused erase is final too: the delete settles as `failed`, the reason says that some mail can be in both folders, and the person asks again.

D16's bindings check runs before any mail goes, so a user is not told to edit a filter after moving thousands of messages.

**A folder stays while mail is on its way into or out of it.** That holds with `permanent` too: it speaks about the mail that stays in the folder, not about a mail the user put somewhere else. The queue does not order this by itself, because the move of a filter rides another queue and a move can wait for its next attempt. So the worker asks the message rows before it takes any mail (`hasMailOnTheWay`). The delete does not hold the account's line until the mail has arrived: it settles as `failed`, and the user deletes again. Mail on its way between two other folders holds nothing up.

The delete records `deleting` first and looks after that, once. So nothing may start later. A move is written only while neither of its folders is `deleting`, in the same statement (`stayingMailboxIds`). A copy stores its row first and looks at both folders after that, and takes the row back when one is `deleting`. So one of the two always sees the other.

**A move or copy that is not made keeps the folder that its mail stays in.** The user deleted the folder and counted on that move or copy, so the mail in the folder can be the only one left. The delete can't see that afterwards, because nothing is on its way any more by then. So the job that gives up **reconciles** (`keepFolder`): it turns a delete that waits for the folder `failed` with the reason, and only then gives the mail back or removes the row of the copy. That goes for a move, a delete to Trash, a filing and a copy, and for a copy the folder is the one where the original is now. A delete that runs at the same moment finds the mail still on its way or finds itself ended, because it reads its own row again before it takes mail along (D10). A job that is cut off in between does the same steps again. It ends whichever delete is recorded, without the time of one (D10), because every delete was kept anyway while the mail was on its way. The user can delete the folder again, and that delete takes the mail.

A copy into a folder that is gone (D17) counts as waiting too, until its job has said that it was not made. When that job is lost, the re-drive of stranded placements sends it again, so the copy never holds a folder for good.

A copy row can stay behind when the same copy is asked twice at the same moment and both requests are refused, by the delete or by the queue. The second one claimed the row, so the first may not take it back, and the second can't know whether the first was sent. Both callers hear that the copy failed, and the folder waits for that row. The re-drive of stranded placements **reconciles** it. A copy that is already in the list is sent after all. One that the delete refused never got into the list, so its row is removed. Then the folder can go. No mail is lost.

When another program has already deleted the folder on the server and no mail is on its way, there is nothing left to keep, and the delete settles as before.

**With mail on its way, a folder that is gone was taken by another program,** because a delete of ours leaves such a folder alone. So a delete doesn't take its mail along then: it ends as `failed`, by its own job or by the folder sync, and the folder sync treats the folder as any other that is gone. It first gives back the mail that was on its way out. A mail on its way in is left to its own move, which finds no folder and gives it back.

### D14. The sweep does not insert a row for a path a recorded rename already claims

Between the server executing RENAME and the settle write, LIST returns the new path and no row is keyed to it. Without a guard the sweep would insert a second row with a fresh `mailboxId` and initial-sync the folder's mail into it. The sweep indexes its local rows a second time by `pendingPath` and skips the insert when a row claims the server's path, leaving it to the settle.

When that settle never came, the sweep does it. The old path is gone, by the LIST and by a STATUS of its own, and a selectable folder stands at the target: then the rename happened, and the rows that recorded it take their new paths as in D15. This goes for `pending-rename` and for `failed-rename`, because a change that was given up may have happened too. A subfolder that the server still lists at its old path did not move, so its row stays there. The folder keeps its row, so its mail stays in the list, and filters and role appointments go on pointing at it. It runs before the sweep looks for folders that are gone, because removing the row would take all of that along.

Two paths prove no identity (D10). So the sweep marks the cursor of these rows as invalid before it settles them, and the next message sync compares every mail with its row, as it does after a new `UIDVALIDITY`. Until then the folder says nothing about mail that is seen in another folder.

### D15. The intent is atomic; the settle is not

Subtree membership can change between intent and settle: the sweep inserts rows, and another client can delete a descendant. An all-or-nothing settle that re-resolves the subtree would fail whenever that happens — throwing poisons the account's FIFO group, and resolving leaves every row `pending` forever.

So the settle applies to exactly the rows that carry the intent. Each transitions on its own conditional write — `fullPath = pendingPath`, `pendingPath` cleared, `synced` — and a row in the subtree that never carried the intent is not touched. The failure path and the dismissal use the same set.

A path belongs to one row. When another row already holds the path a settle would write, that folder keeps it and the renamed row turns `failed` with that reason. Its old path is gone from the server, so the sweep then treats it as any other folder that is gone.

**Row identity is the pair, not the target alone.** A row carries the rename `oldPath → newPath` when it is `pending`, its `fullPath` is `oldPath` or beneath it under the renamed folder's delimiter, **and** its `pendingPath` is exactly what rebasing that `fullPath` from `oldPath` to `newPath` produces. Matching on the target alone breaks when two folders hold targets under one branch — `Work → Projects` in flight while `Other → Projects/Old` is recorded. The delimiter is the renamed folder's own, read from the row the settle already holds.

**The named folder settles last.** The redelivery's guard reads that row and nothing else, so while it still carries the intent, a redelivery re-enters and finishes whatever the last attempt left. Settling it first would ack a run that died part-way through its descendants and leave them `pending` forever.

**Nothing after the server RENAME may reach the failure path**, on the last delivery either (D7). Once the server has executed the command the rename has happened, so a settle that cannot finish is not a refused rename. Marking the rows `failed` there would offer a retry of work already done and leave `fullPath` naming a path the server no longer holds. It is raised as its own kind and rethrown: the rows are still `pending` with their targets recorded, so the redelivery's guard passes and the settle runs again. Display-only work — the paths recorded beside role appointments — is logged and dropped instead.

### D16. A folder that durable references are bound to cannot be deleted

A binding is only ever created against a settled folder (D12) and only ever removed by the user, so a `mailboxId` that names nothing never exists, and no reader of a filter's `actionMailboxId` or a role appointment needs a missing-target branch.

The alternatives both rewrite user configuration. `filter` has no enabled flag, and its `actionMailboxId` sentinel `"None"` means "no move action", so clearing the target silently turns a move-filter into one that does something else. Deleting the bound filters is not a decision a folder delete gets to make.

So the delete is refused with **400**, and the error names what is bound and links to it. Role appointments are `account_setting` rows whose value is a mailboxId string, so a `mailbox_id` column scan does not find them; the check reads the per-account appointment map and the account config's filters.

### D17. A folder that another program deleted is hidden until its mail is settled

The sweep finds that the server no longer has a folder, and no change of ours is on it. Mail of that folder may be somewhere else now, and its row has the category, the labels and the answers that the server doesn't know. Only the row of the folder leads to that mail. So the sweep removes the row when no mail stands in it, and otherwise sets it to `gone` (`deleteOnceEmpty`). [imap-mutations.md](imap-mutations.md) says when that mail and the row go.

- **To everything else the folder is not there.** Every read of folders leaves a `gone` row out, so it is in no answer, no role and no sync round. Only `findBySyncStatus` gives it, for the round that removes its mail and for the removal of a mailbox.
- **Its path is free.** Another program can make a new folder with the same name, and `(accountId, fullPath)` is unique. So `fullPath` becomes the id of the row. This is the one state in which `fullPath` is no path (D2).
- **A change of ours wins.** The sweep judges a folder that it read before it asked the server. So it hides the folder only while that is still at the same path and no change is recorded on it.
- **A copy that was given up doesn't hold it.** Its row is `deleted` and stands for no mail, so it goes with the folder.
- **It never comes back.** A folder that shows up at that path is a new folder with a row of its own, and its sync takes along the rows of the mail it holds.

It is a state and not a column or table of its own, because `syncStatus` already says whether a folder can be used, and one store has to answer that.

## The state machine

`synced` — `fullPath` is the path the server holds; nothing in flight.
`pending-create` — `pending` with no `pendingPath`. The server has not confirmed the folder yet and an attempt is running or still to come; `fullPath` is the requested path.
`pending-rename` — `pending` with `pendingPath`. The server holds `fullPath`; the target is `pendingPath`.
`deleting` — a delete is in flight; the server still holds `fullPath`.
`failed-rename` — `failed` with `pendingPath`. The rename did not land. The server holds `fullPath`, unless another client took the folder; the next sweep finds that out (D10).
`failed-delete` — `failed` with no `pendingPath`. The server holds `fullPath`; the delete did not land.
`failed-create` — `failed` with no `pendingPath` and no `uidValidity`. Nothing shows that the server holds `fullPath`; the next sweep decides (D7).
`gone` — the server no longer holds the folder, and rows of its mail still stand in it. Hidden; `fullPath` is the id of the row (D17).

| # | From | To | Trigger |
| --- | --- | --- | --- |
| T1 | (no row) | `pending-create` | Create intent recorded. |
| T2 | `pending-create` | `synced` | Create confirmed; `fullPath` adopts the path ImapFlow resolved. |
| T3 | `pending-create` | `failed-create` | Create failed for good (D7). |
| T4 | `synced` \| `failed-*` | `pending-rename` | Rename intent, whole subtree, one transaction (D6). |
| T5 | `pending-rename` \| `failed-rename` | `synced` | Rename confirmed, by its own job or by the sweep (D14); per row (D15). From `failed-rename` only by the sweep. |
| T6 | `pending-rename` | `failed-rename` | Rename failed for good or no job is left for it (D7); `fullPath` untouched, `pendingPath` kept so the UI can name the target. |
| T7 | `synced` \| `failed-*` | `deleting` | Delete intent. |
| T8 | `deleting` | (no row) | Delete confirmed, by its own job or by the sweep (D8); the folder's local mail goes with it (D8). |
| T9 | `deleting` | `failed-delete` | Delete failed for good, no job is left for it (D7), or a move or copy out of the folder was not made (D13); nothing to unwind, `fullPath` untouched. |
| T10 | `failed-rename` | `synced` | User dismisses; `pendingPath` cleared. |
| T11 | `failed-delete` | `synced` | User dismisses. |
| T12 | `failed-create` | (no row) | The next sweep does not find the folder on the server (D7). |
| T13 | `synced` \| `failed-*` | `gone` | The sweep does not find the folder on the server, and rows of its mail still stand in it (D17). |
| T14 | `gone` | (no row) | A later folder sync finds that no mail stands in it or is on its way out of it (D17). |
| T15 | `deleting` | `synced` | The mail that the person agreed to is gone, and the folder holds newer mail (D13). |

Every other transition is refused. `pending → deleting` and `deleting → pending` in particular: one intent at a time.

Retry is T4 or T7 from either failed state — the same row and the same `mailboxId`, so no duplicate can be created. Dismissal is a PATCH whose `fullPath` equals the row's confirmed `fullPath`: it clears `pendingPath` and settles, enqueuing nothing.
