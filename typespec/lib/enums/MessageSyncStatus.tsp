namespace RemitImap;

@doc("Of a mail this is always `pending`. `status` and `abandonedMutation` say what waits and what was not made.")
enum MessageSyncStatus {
  synced: "synced",
  pending: "pending",
  failed: "failed",
  abandoned: "abandoned",
}
