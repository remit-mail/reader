namespace RemitImap;

@doc("Header-derived message category. Set by classifyByHeaders during body-sync. Defaults to `uncategorized`, which covers both a message that has not been classified yet and one the classifier declined to categorize; `Message.classificationState` is what tells those apart.")
enum MessageCategory {
  @doc("No category: the mail was not sorted yet, or no category fits. `classificationState` of the message says which.")
  uncategorized: "uncategorized",

  @doc("Mail from one person to another")
  personal: "personal",

  @doc("A newsletter from a mailing list")
  newsletter: "newsletter",

  @doc("Advertising that is sent to many people")
  marketing: "marketing",

  @doc("Mail that a program sent by itself")
  automated: "automated",

  @doc("Receipts, calendar invitations and the like")
  transactional: "transactional",

  @doc("A notification from a social platform")
  social: "social",

  @doc("Sales or recruiting mail that you didn't ask for, as the classification provider judged it")
  coldOutreach: "coldOutreach",
}
