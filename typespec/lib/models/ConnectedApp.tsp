import "@kattebak/typespec-rust-emitter";

using Kattebak.Rust;

namespace RemitImap;

@doc("One thing a connected app may do.")
model ConnectedAppPermission {
  @doc("The permission the app holds, such as `mail:read`.")
  scope: string;

  @doc("What it lets the app do, as a sentence for the person.")
  description: string;
}

@doc("An app that may use the person's mail through the connector.")
model ConnectedApp {
  @doc("The id the app got when it registered.")
  clientId: string;

  @doc("The name the app gave itself, or its `clientId` when it gave none.")
  name: string;

  @doc("What the app may do.")
  permissions: ConnectedAppPermission[];

  @doc("When the person first connected the app, epoch milliseconds.")
  @unixTime("milliseconds")
  connectedAt: int64;
}

@doc("The apps connected to the person's mail. The one that was connected first comes first.")
model ConnectedAppListResponse {
  items: ConnectedApp[];
}
