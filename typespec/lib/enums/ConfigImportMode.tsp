namespace RemitImap;

@doc("Whether an import writes. The default is the dry run, so the wizard can show what a file would do before anything lands.")
enum ConfigImportMode {
  @doc("Check the document and report what it would do, and write nothing")
  Validate: "validate",

  @doc("Check the document in the same way, and then load it")
  Apply: "apply",
}
