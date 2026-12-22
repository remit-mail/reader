namespace RemitImap;

@doc("What a sidebar row holds.")
enum SidebarRowKind {
  @doc("A label of the caller.")
  Label: "Label",

  @doc("A folder of one mail account.")
  Folder: "Folder",
}
