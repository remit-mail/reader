import "@kattebak/typespec-rust-emitter";
import "typespec-electrodb-emitter";
import "@typespec/http";

import "../enums/AccountExportState.tsp";
import "../scalars/string.tsp";

using Kattebak.Rust;
using TypeSpec.Http;

namespace RemitImap;

@doc("An async request to export all of a user's email data as a ZIP archive of .eml files")
@entity("accountExportRequest", "remit")
@index(
  "AccountExportRequest",
  {
    pk: [AccountExportRequest.accountExportRequestId],
    sk: [],
  }
)
@index(
  "byAccountConfigId",
  {
    index: "gsi0",
    pk: [AccountExportRequest.accountConfigId],
    sk: [AccountExportRequest.createdAt],
  }
)
model AccountExportRequest {
  @doc("Primary identifier")
  @visibility(Lifecycle.Read)
  accountExportRequestId: UUID;

  @doc("Owning account config")
  @visibility(Lifecycle.Read)
  accountConfigId: UUID;

  @doc("Cognito user id of the requesting user")
  @visibility(Lifecycle.Read)
  userId: string;

  @doc("Current lifecycle state of the export")
  @visibility(Lifecycle.Read)
  state: AccountExportState = AccountExportState.Pending;

  @doc("Epoch millis when the request was created")
  @visibility(Lifecycle.Read)
  @createdAt
  @unixTime("milliseconds")
  createdAt: int64;

  @doc("Epoch millis when the request was last updated")
  @visibility(Lifecycle.Read)
  @updatedAt
  @unixTime("milliseconds")
  updatedAt: int64;

  @doc("Epoch millis after which the server may remove the archive, 30 days after it was ready. A self-hosted server removes it when a later copy of the same person is ready. What a copy that never got ready left behind goes at the same moment, 30 days after its last try started or failed. Without a later copy both stay there until the person deletes their Remit account")
  @visibility(Lifecycle.Read)
  @unixTime("milliseconds")
  expiresAt?: int64;

  @doc("S3 object key of the ZIP archive; present only when state is Ready. The download URL is signed on demand at read time and never stored.")
  @visibility(Lifecycle.Read)
  objectKey?: string;

  @doc("URL of the ZIP archive, made on demand at read time and never stored; present only when state is Ready and expiresAt hasn't passed")
  @visibility(Lifecycle.Read)
  downloadUrl?: string;

  @doc("How many mails are missing from the archive, because their text or the mails themselves weren't in Remit yet when it was made. about-this-copy.txt in the archive lists them. 0 when the archive holds all mail that the server had at createdAt; mail that it hadn't read from the mail server by then, or that came later, can be missing without being counted. While a folder is read for the first time, this can also count mail that the archive holds from another folder. Absent until state is Ready, and in a copy from before servers counted this")
  @visibility(Lifecycle.Read)
  missingMailCount?: int32;

  @doc("Human-readable error message; present only when state is Failed")
  @visibility(Lifecycle.Read)
  errorMessage?: string;
}

@doc("Response body for POST /me/export")
model CreateExportResponse {
  @statusCode statusCode: 202;

  @doc("ID of the newly created export request")
  exportId: string;
}

@doc("Response body for GET /me/export/{exportId}")
model AccountExportRequestResponse is PickProperties<
  AccountExportRequest,
  | "accountExportRequestId"
  | "accountConfigId"
  | "userId"
  | "state"
  | "createdAt"
  | "updatedAt"
  | "expiresAt"
  | "objectKey"
  | "downloadUrl"
  | "missingMailCount"
  | "errorMessage"
>;
