namespace RemitImap;

@doc("What an import does when the configuration it is importing into is not empty.")
enum ConfigImportOnExisting {
  @doc("Refuse the document (409 `config_not_empty`)")
  Abort: "abort",

  @doc("Add what is new, and let the document win where both have something. What is not in the document stays.")
  Merge: "merge",
}
