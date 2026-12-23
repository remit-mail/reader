namespace RemitImap;

@doc("Whether mail of this account may go to the classification service that is set now.")
enum OutsideClassification {
  NotNeeded: "NotNeeded",
  NotAsked: "NotAsked",
  Allowed: "Allowed",
  Refused: "Refused",
}
