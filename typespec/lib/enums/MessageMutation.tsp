namespace RemitImap;

@doc("""
  Which mutation a message's placement gave up on. Read it only on an `active`
  row whose `syncStatus` isn't `synced`: `pending` when the change was refused,
  and `failed` when nobody knows whether it arrived (`abandoned` in rows of
  earlier versions) — outside that it says nothing about a give-up,
  except for `copy`, which counts on every `active` row,
  the way `originalUid` says nothing once a placement has settled
  (`docs/architecture/imap-mutations.md` R3).
  
  It exists because a hand-back erases the evidence: the give-up puts `status`
  back to `active`, and `status` was the only field naming the mutation that
  was outstanding. Without this the client can see that something was
  abandoned and cannot see what, which is how a move that gave up came to be
  explained to the user as a failed delete.
  
  On a `deleting` row it tells the two marks apart that share that status:
  `delete` for a permanent delete of that one message, `none` for Empty Trash.
  """)
enum MessageMutation {
  @doc("No mutation has been abandoned. The ordinary value on a settled row, and on an in-flight one that is not a permanent delete of its own.")
  none: "none",

  @doc("A move the user asked for. The row is back on the folder the server holds it in; the destination is not recorded, so a retry asks for one again.")
  move: "move",

  @doc("A delete the user asked for. The row is back on the folder the server holds it in, and a retry repeats the delete against it.")
  delete: "delete",

  @doc("A copy the user asked for. It stands on the original, which never left its folder, so it counts on an `active` row whatever `syncStatus` says. The destination is not recorded, so a retry asks for one again. Asking for any copy of the mail again clears it.")
  copy: "copy",
}
