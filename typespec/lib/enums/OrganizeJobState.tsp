namespace RemitImap;

@doc("Lifecycle state of a smart-organize back-apply job (RFC 034, #1278). Mirrors the account-export job's lifecycle: a Pending row the worker picks up, drives to Running, then to a terminal Complete, Failed or Stopped.")
enum OrganizeJobState {
  @doc("Not started yet, or between two pages")
  Pending: "Pending",

  @doc("Worker is matching the corpus and applying the action")
  Running: "Running",

  @doc("Every matching message has had the action applied")
  Complete: "Complete",

  @doc("Job failed; errorMessage describes the cause")
  Failed: "Failed",

  @doc("The person ended the job, and the page that runs now is still finished. Stopped comes next")
  Stopping: "Stopping",

  @doc("The person ended the job before its last page. What was done stays done")
  Stopped: "Stopped",
}
