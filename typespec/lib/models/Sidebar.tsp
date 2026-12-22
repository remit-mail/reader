import "../enums/SidebarRowKind.tsp";
import "./Label.tsp";
import "./Mailbox.tsp";

namespace RemitImap;

@doc("A label with its unread count, as the sidebar shows it.")
model SidebarLabelRow {
  kind: SidebarRowKind.Label;
  ...OmitProperties<LabelResponse, "filterCount">;

  @doc("Unread conversations with this label over every account that is not muted, counted at read time. The same number `listAllThreads` answers for `labelId` with `unread=true&count=true`.")
  unreadCount: int32;
}

@doc("A folder of one mail account, with the fields and the counts `listMailboxes` answers.")
model SidebarFolderRow {
  kind: SidebarRowKind.Folder;
  ...MailboxResponse;
}

@doc("One row of the sidebar. `kind` says which.")
union SidebarRow {
  label: SidebarLabelRow,
  folder: SidebarFolderRow,
}
