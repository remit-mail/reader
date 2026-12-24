import "@typespec/http";
import "@typespec/openapi";
import "@typespec/openapi3";
import "@kattebak/typespec-mcp-emitter";
import "@kattebak/typespec-rust-emitter";

// Extensions and utilities
import "./lib/extensions/api-gateway.tsp";
import "./lib/util.tsp";
import "./lib/errors.tsp";
import "./lib/cognito-auth.tsp";
import "./lib/require-marks.js";

// Scalars
import "./lib/scalars/string.tsp";

// Enums
import "./lib/enums/index.tsp";

// Models
import "./lib/models/index.tsp";

using TypeSpec.Http;
using TypeSpec.OpenAPI;
using Kattebak.Mcp;
using Kattebak.Rust;

@doc("IMAP Mailbox Entity Model based on RFC 9051 (IMAP4rev2) and RFC 2822 (Internet Message Format)")
namespace RemitImap;

// ============================================
// API Service Definition
// ============================================

@useAuth(CognitoAuthorizer)
@service(#{ title: "Remit Mail Inspector API" })
@toolOpenWorld(false)
@server("https://api.remit.example.com", "Remit API Server")
namespace RemitApi {
  // ============================================
  // User Self-Service Operations
  // ============================================

  @route("/me")
  namespace MeOperations {
    @doc("Request full erasure of the current user's account and all associated data.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "account")
    @notTool("Deleting yourself proves who you are, so it stays on the screen.")
    @delete
    op deleteMe(@body body: DeleteMeInput):
      | DeleteAccountConfigResponse
      | ValidationError
      | UnauthorizedError;

    @doc("List wellknown senders the user has not yet promoted to VIP. Ranked by `replyCount + inboundCount` desc with `lastInboundAt` desc as the tie-breaker. Capped at 10.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:read")
    @toolDescription("List frequent correspondents that are not yet VIPs.")
    @commandName("senders suggestions")
    @commandColumns("addressId", "normalizedEmail", "displayName")
    @get
    @route("/vip-suggestions")
    op listVipSuggestions(): VipSuggestionsResponse | UnauthorizedError;

    @doc("Request an export of all account data as a ZIP archive of .eml files. Returns immediately with an exportId; check GET /me/export/{exportId} for status and downloadUrl.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "account")
    @toolDescription("Ask for a copy of all mail as a ZIP of .eml files. Returns an exportId; pass it to get_export for the download link.")
    @commandName("export start")
    @toolEffect(ToolEffect.Change)
    @post
    @route("/export")
    op createExport(): CreateExportResponse | UnauthorizedError;

    @doc("Get the status of a previously requested data export. When state is Ready, downloadUrl holds a link to the ZIP archive. Depending on the deployment it expires or needs a signed-in browser; ask again for a current one.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:read")
    @toolDescription("Get the state of a copy of all mail that create_export asked for. When state is Ready, downloadUrl is where this server offers the ZIP. Give it to the user: it holds all of their mail. Depending on the server, the link may stop working after a while or open only where the user is signed in; call again for a current one. While state is Pending or Processing, call again later.")
    @commandName("export status")
    @get
    @route("/export/{exportId}")
    op getExport(
      @doc("The exportId that asking for the export returned.")
      @path
      exportId: string,
    ): AccountExportRequestResponse | NotFoundError | UnauthorizedError;

    @doc("List every message sync could not read, and every warning about sync, over all mail accounts. Backs the quarantine section in settings (issue #72). Unpaginated: the list is small by design, and an entry is a defect waiting to be reported rather than a page of mail.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:read")
    @toolDescription("List messages and warnings the sync path could not process.")
    @commandName("warnings")
    @get
    @route("/quarantine")
    op listQuarantine(): QuarantineListResponse | UnauthorizedError;
  }

  // ============================================
  // Configuration Operations
  // ============================================

  @route("/config")
  namespace ConfigOperations {
    @doc("List the mail accounts of the current user, with the rest of their configuration.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "account")
    @commandName("accounts list")
    @commandColumns("accountId", "email", "connectionState")
    @get
    op getConfig(): ConfigDescriptionResponse | UnauthorizedError;

    @doc("Export every configured setting for the caller as one versioned JSON document. Contains no credentials: no IMAP/SMTP password and no OAuth token, encrypted or otherwise, and the credential fields are structurally absent rather than blank. The document's own shape is not defined here - it is defined by the published JSON Schema for its `schemaVersion` (build/config-schema/reader-config.v<N>.schema.json), so a file keeps validating independent of this API's models.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "account")
    @toolDescription("Export your configuration without credentials.")
    @commandName("config export")
    @get
    @route("/export")
    op exportConfig(): ConfigExportResponse | UnauthorizedError;

    @doc("Validate, or validate and apply, a config document. `mode: validate` (the default) writes nothing and returns the same report an apply would. `onExisting: abort` (the default) refuses with 409 when this configuration already holds accounts, labels, filters or address flags. Nothing is written until the whole document has validated; a write failure after that aborts the remainder and the report names exactly what landed. Imported accounts arrive inactive with `connectionState: credentials_missing` (or `reauth_required` for OAuth) - the credentials the file deliberately omits are re-entered per account afterwards. The same goes for an account that is already here when the file gives it another mail server, or another login for sending or none any more: its mail stays, and it goes on once it has its password. A separate SMTP password stays while the SMTP server and the login there are the same. A sign-in with a provider that is already here stays too, unless the mail of the account gets another way to sign in. An account whose provider nobody can sign in with here is imported all the same, with the warning `sign_in_not_offered`. A file that gives another mail server to an account that signs in with a provider is refused.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "account")
    @toolDescription("Validate or apply an exported configuration document. An imported account stays inactive until its credentials are entered again, because the document has none. An account that is already here waits for its password too when the document gives it another mail server, or another login for sending or none any more.")
    @commandName("config import")
    @toolEffect(ToolEffect.Change)
    @post
    @route("/import")
    op importConfig(@body input: ImportConfigInput):
      | ConfigImportReport
      | ValidationError
      | ConfigImportConflict
      | UnauthorizedError;
  }

  // ============================================
  // Standalone Self-Update Operations (RFC 037)
  // ============================================

  @route("/system/update")
  namespace SystemOperations {
    @doc("Read the self-update resource: the running version, the outcome of the most recent manifest check, and the state of the current or last run. With `refresh=true`, records a check request on the control volume for the updater to pick up and answers with the stored state as it stands; the caller watches `check.lastCheckedAt` for the updater's answer. Owner-only, and absent (404) unless a manifest URL is configured (RFC 037 D7, D8).")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "operator")
    @notTool("Updating restarts the server that answers, so it stays on the screen.")
    @get
    op getSystemUpdate(
      @query(#{ explode: true })
      refresh?: boolean,
    ): SystemUpdateResponse | UnauthorizedError | NotFoundError;

    @doc("Request installation of a specific release. Writes the request to the control seam and returns 202 with the same resource, including a runId. 409 when a run is in flight, 422 when the target is not the manifest's version. Owner-only, and absent (404) unless a manifest URL is configured (RFC 037 D7, D8).")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "operator")
    @notTool("Updating restarts the server that answers, so it stays on the screen.")
    @post
    op applySystemUpdate(@body body: ApplyUpdateInput):
      | SystemUpdateResponse
      | UnauthorizedError
      | NotFoundError
      | ConflictError
      | UnprocessableEntityError;
  }

  // ============================================
  // Operator Deployment Classification Default
  // ============================================

  @route("/system/classification-default")
  @notCommand("Only an operator may do this, and a sign-in approved on a phone must not open other people's accounts.")
  namespace ClassificationDefaultOperations {
    @doc("Read the deployment classification default. Operator-only. The provider key is never returned.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "operator")
    @get
    op getClassificationDefault():
      | ClassificationDefaultResponse
      | UnauthorizedError
      | ForbiddenError;

    @doc("Replace the operator deployment classification default. An empty API key keeps the existing key while the base URL stays the same. Operator-only.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "operator")
    @toolName("set_classification_default")
    @toolEffect(ToolEffect.Change)
    @put
    op putClassificationDefault(@body body: PutClassificationDefaultInput):
      | ClassificationDefaultResponse
      | ValidationError
      | UnauthorizedError
      | ForbiddenError
      | ConflictError;

    @doc("Remove the classification default an operator set, and fall back to the deployment configuration. Operator-only.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "operator")
    @toolName("clear_classification_default")
    @toolEffect(ToolEffect.Destroy)
    @delete
    op deleteClassificationDefault():
      | ClassificationDefaultResponse
      | UnauthorizedError
      | ForbiddenError
      | ConflictError;
  }

  @route("/people/{userId}/settings")
  @notCommand("Only an operator may do this, and a sign-in approved on a phone must not open other people's accounts.")
  namespace PersonSettingsOperations {
    @doc("Read a person's settings. Operator-only. The classification provider key is never returned.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "operator")
    @toolName("get_tenant_settings")
    @get
    op getPersonSettings(@path userId: string):
      | UserSettingsResponse
      | UnauthorizedError
      | ForbiddenError
      | NotFoundError;

    @doc("Change a person's settings. Operator-only. Answers with every setting as it now stands; the classification provider key is never returned.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "operator")
    @toolName("update_tenant_settings")
    @toolEffect(ToolEffect.Change)
    @patch(#{ implicitOptionality: true })
    op updatePersonSettings(
      @path userId: string,
      @body input: UpdateUserSettingsInput,
    ):
      | UserSettingsResponse
      | ValidationError
      | UnauthorizedError
      | ForbiddenError
      | NotFoundError;

    @doc("Delete the person's saved classification provider, its key and every classification setting. Classification is then off. Operator-only. Answers with every setting as it now stands.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "operator")
    @toolName("clear_tenant_classification")
    @toolEffect(ToolEffect.Destroy)
    @delete
    @route("/classification-provider")
    op clearPersonClassificationProvider(@path userId: string):
      | UserSettingsResponse
      | UnauthorizedError
      | ForbiddenError
      | NotFoundError;
  }

  // ============================================
  // Self-host People Operations (#1519)
  // ============================================

  @route("/people")
  @notCommand("Only an operator may do this, and a sign-in approved on a phone must not open other people's accounts.")
  namespace PeopleOperations {
    @doc("List everyone who signs in to this instance, ordered by email. Operator-only on a hosted instance, and absent (404) while self sign-up is open.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "operator")
    @toolDescription("List everyone who signs in to this remit server.")
    @get
    op listPeople():
      | PeopleListResponse
      | UnauthorizedError
      | PeopleForbiddenError
      | NotFoundError;

    @doc("List retained identity audit events, newest first. Operator-only.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "operator")
    @get
    @route("/audit")
    op listAudit():
      | PeopleAuditResponse
      | UnauthorizedError
      | PeopleForbiddenError
      | NotFoundError;

    @doc("Invite an email address to create an account. Operator-only; absent (404) when the host does not support invites.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "operator")
    @toolDescription("Invite an email address to create an account.")
    @toolEffect(ToolEffect.Change)
    @post
    @route("/invites")
    op invitePerson(@body body: InvitePersonInput):
      | PersonInviteResponse
      | UnauthorizedError
      | PeopleForbiddenError
      | NotFoundError
      | ConflictError;

    @doc("Revoke the open invite for an email address. Operator-only; absent (404) when the host does not support invites.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "operator")
    @toolDescription("Revoke the open invite for an email address.")
    @toolEffect(ToolEffect.Destroy)
    @delete
    @route("/invites/{email}")
    op revokeInvite(@path email: string):
      | PersonInviteResponse
      | UnauthorizedError
      | PeopleForbiddenError
      | NotFoundError;

    @doc("Deprecated password-check compatibility endpoint: check the caller's current password. The legacy response is kept for compatibility and ignored by People actions. Five wrong passwords in 15 minutes refuse further password checks with 429. Absent (404) while self sign-up is open, or when the person does not exist.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "operator")
    @notTool("A password check proves who somebody is, so it stays on the screen.")
    @post
    @route("/step-up")
    op createStepUp(@body body: StepUpInput):
      | StepUpResponse
      | UnauthorizedError
      | PeopleForbiddenError
      | NotFoundError
      | StepUpLockedError;

    @doc("Sign the person out of every browser session and MCP connection. A JWT already minted works until it expires, at most 15 minutes.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "operator")
    @toolEffect(ToolEffect.Destroy)
    @post
    @route("/{userId}/sign-out")
    op signOutPerson(@path userId: string):
      | Person
      | UnauthorizedError
      | PeopleForbiddenError
      | NotFoundError;

    @doc("Disable or enable the person. Disabling also revokes their sessions, MCP grants and calendar feeds, and enabling doesn't bring those back. Refused with 409 `cannot_disable_self` when the caller disables themselves.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "operator")
    @toolPreset(
      "disable_person",
      #{ status: "Disabled" },
      "Disable a person. This also signs them out everywhere, disconnects their apps and deletes their calendar feeds, and enable_person doesn't bring those back.",
      ToolEffect.Destroy
    )
    @toolPreset(
      "enable_person",
      #{ status: "Active" },
      "Let a disabled person sign in again."
    )
    @toolEffect(ToolEffect.Change)
    @patch(#{ implicitOptionality: false })
    @route("/{userId}")
    op updatePerson(@path userId: string, @body body: UpdatePersonInput):
      | Person
      | UnauthorizedError
      | PeopleForbiddenError
      | NotFoundError
      | CannotDisableSelfError;

    @doc("Issue a single-use password reset link for the person, valid 24 hours. The person's old password stops working and their sessions are revoked.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "operator")
    @notTool("A reset link proves who somebody is, so it stays on the screen.")
    @post
    @route("/{userId}/password-reset")
    op createPasswordReset(@path userId: string):
      | PasswordResetResponse
      | UnauthorizedError
      | PeopleForbiddenError
      | NotFoundError;

    @doc("Remove every sign-in factor from the person and revoke their sessions. Operator-only; absent (404) when the host does not support factors.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "operator")
    @toolDescription("Remove every sign-in factor from a person and revoke their sessions.")
    @toolEffect(ToolEffect.Destroy)
    @post
    @route("/{userId}/factors/reset")
    op resetPersonFactors(@path userId: string):
      | Person
      | UnauthorizedError
      | PeopleForbiddenError
      | NotFoundError;
  }

  // ============================================
  // Account Mailbox Operations
  // ============================================

  @route("/accounts/{accountId}/mailboxes")
  namespace MailboxOperations {
    @doc("List the folders of an account, each with its number of messages and of unread ones. A folder that is being renamed or deleted stays in the list until the mail server confirms it.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:read")
    @commandName("folders list")
    @commandColumns("mailboxId", "fullPath", "unseenCount", "messageCount")
    @get
    op listMailboxes(
      @path accountId: UUID,

      @query(#{ explode: true })
      @continuationToken
      continuationToken?: string,
    ):
      | MailboxListResponse
      | ValidationError
      | NotFoundError
      | UnauthorizedError;

    @doc("Create a folder. Refused with 400 when the account already has a folder at that path.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:rules")
    @toolName("create_folder")
    @commandName("folders create")
    @toolEffect(ToolEffect.Change)
    @post
    op createMailbox(@path accountId: UUID, @body input: CreateMailboxInput):
      | MailboxResponse
      | ValidationError
      | NotFoundError
      | ForbiddenError
      | UnauthorizedError;
  }

  @route("/accounts/{accountId}/mailboxes/{mailboxId}")
  namespace MailboxDetailOperations {
    @doc("Get one folder, with its number of messages and of unread ones.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:read")
    @extension("x-remit-tool", "list_mailboxes")
    @commandName("folders get")
    @get
    op getMailbox(@path accountId: UUID, @path mailboxId: UUID):
      | MailboxResponse
      | NotFoundError
      | UnauthorizedError;

    @doc("Rename a folder, or dismiss a folder mutation that failed. `fullPath` records the rename target over the folder and everything under it; the folder keeps the path the mail server holds until the rename lands. A `fullPath` equal to the folder's current one is a dismissal: it clears a failed rename or delete and enqueues nothing. Refused with 400 for INBOX at either end, a name reserved for a system folder, and a name another folder already has; with 409 when a mutation is already in flight on the folder or on anything inside it.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:rules")
    @toolName("rename_folder")
    @commandName("folders rename")
    @toolEffect(ToolEffect.Change)
    @patch(#{ implicitOptionality: true })
    op renameMailbox(
      @path accountId: UUID,
      @path mailboxId: UUID,
      @body input: RenameMailboxInput,
    ):
      | MailboxResponse
      | ValidationError
      | ConflictError
      | NotFoundError
      | ForbiddenError
      | UnauthorizedError;

    @doc("Delete a folder, and with `permanent` erase the mail in it for good. The folder stays listed, marked as being deleted, until the mail server confirms it. Without `permanent` the folder is deleted only while the mail server holds no mail in it; otherwise it stays, marked as failed, and says how much mail it holds. Refused with 400 for INBOX, for a folder with folders inside it, and for a folder a filter or a canonical role is bound to — the message names each binding; with 409 when a mutation is already in flight on it.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:actions")
    @toolName("delete_folder")
    @commandName("folders delete")
    @toolEffect(ToolEffect.Destroy)
    @delete
    op deleteMailbox(
      @path accountId: UUID,
      @path mailboxId: UUID,

      @doc("Permanently delete the mail in the folder with it. Default: false")
      @query(#{ explode: true })
      @harmlessWhen(false)
      @needsPerson
      permanent?: boolean = false,

      @doc("The number of messages in the folder, as the user saw it in the question. When the mail server holds another number, the folder stays, marked as failed, and nothing is erased. Without `permanent` only an empty folder goes, so it is 0. A program with a token has to send it, or the answer is 400. `remit` fills it in when it asks a person, and a script gives it itself.")
      @extension("x-remit-token-required", true)
      @minValue(0)
      @query(#{ explode: true })
      confirmation?: int32,
    ):
      | NoContent
      | ValidationError
      | ConflictError
      | NotFoundError
      | ForbiddenError
      | UnauthorizedError;
  }

  // ============================================
  // Folder Role Operations (RFC 032 exclusive-folder-appointment, #976)
  // ============================================

  @route("/accounts/{accountId}/folder-roles/{role}")
  namespace FolderRoleOperations {
    @doc("Choose which folder is Trash, Sent, Junk and so on, or clear the choice. Exclusive by construction: the role always resolves to exactly one mailbox, so appointing a new one silently replaces whichever mailbox previously held it — there is no second place a duplicate appointment could live. Returns the account with its refreshed folderAppointments.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:actions")
    @commandName("folders role")
    @toolEffect(ToolEffect.Change)
    @put
    op appointFolderRole(
      @path accountId: UUID,
      @path role: CanonicalMailboxRole,
      @body input: AppointFolderRoleInput,
    ):
      | AccountResponse
      | AppointFolderRoleConflict
      | MailboxNotSettled
      | NotFoundError
      | ForbiddenError
      | UnauthorizedError;
  }

  // ============================================
  // Filter Operations (RFC 034 smart-organize filters, #1276)
  // ============================================

  @route("/accounts/{accountId}/filters")
  namespace FilterOperations {
    @doc("List the caller's filters, whichever account they act on. Reading the list turns off a temporary filter whose time has passed.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:rules")
    @commandName("filters list")
    @commandColumns("filterId", "name", "state")
    @get
    op listFilters(
      @path accountId: UUID,

      @query(#{ explode: true })
      @continuationToken
      continuationToken?: string,
    ):
      | ResultList<FilterResponse>
      | ValidationError
      | NotFoundError
      | UnauthorizedError;

    @doc("Create a filter for new mail, and run it over the mail that is in the inbox now. `organizeJobId` names the job that does the second part.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:rules")
    @commandName("filters create")
    @toolEffect(ToolEffect.Destroy)
    @post
    op createFilter(@path accountId: UUID, @body input: CreateFilterInput):
      | CreateFilterResponse
      | ValidationError
      | MailboxNotSettled
      | NotFoundError
      | ForbiddenError
      | UnauthorizedError;
  }

  @route("/accounts/{accountId}/filters/{filterId}")
  namespace FilterDetailOperations {
    @doc("Get one filter. Reading it turns off a temporary filter whose time has passed.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:rules")
    @extension("x-remit-tool", "list_filters")
    @commandName("filters get")
    @get
    op getFilter(@path accountId: UUID, @path filterId: UUID):
      | FilterResponse
      | NotFoundError
      | UnauthorizedError;

    @doc("Change a filter, or turn it off or back on. Fields that are left out stay as they are. Mail that is already there stays where it is.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:rules")
    @commandName("filters update")
    @toolEffect(ToolEffect.Change)
    @patch(#{ implicitOptionality: false })
    op updateFilter(
      @path accountId: UUID,
      @path filterId: UUID,
      @body input: UpdateFilterInput,
    ):
      | FilterResponse
      | MailboxNotSettled
      | NotFoundError
      | ForbiddenError
      | UnauthorizedError;

    @doc("Delete a filter. Mail it moved or labelled stays as it is.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:rules")
    @commandName("filters delete")
    @toolEffect(ToolEffect.Destroy)
    @delete
    op deleteFilter(@path accountId: UUID, @path filterId: UUID):
      | NoContent
      | NotFoundError
      | ForbiddenError
      | UnauthorizedError;
  }

  // ============================================
  // Label Operations (RFC 030 labels, #26)
  // ============================================

  @route("/labels")
  namespace UnifiedLabelOperations {
    @doc("List the caller's labels by name, each with its unread conversations and its folder in every account. Every label is in the one answer.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:read")
    @toolName("list_labels")
    @toolDescription("List the user's labels, each with unreadCount, its unread conversations over all accounts; list_threads with that label and unread lists them. Each label lists its folder in every mail account, with state Present, Pending (the mail server has not confirmed it yet) or Missing, and the mailboxId of a folder that is there.")
    @notCommand("The command `labels list` lists them.")
    @get
    op listAllLabels(): LabelOverviewResponse | UnauthorizedError;

    @doc("""
      Create a label and its folder in every account. A label with the same name
      is used again, and only the folders that are missing are made, so a second
      call finishes what the first one left. It answers without waiting for the
      mail servers: a new folder is `Pending` until its server confirms it.
      """)
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:rules")
    @toolName("create_label")
    @toolDescription("Create a label and its folder in every mail account, under the account's remit folder. A label with the same name is reused, and calling again creates only the folders that are missing. Returns each folder's state; a Pending folder settles once the mail server confirms it, which list_labels shows.")
    @toolIdempotent(true)
    @notCommand("The command `labels create` creates one.")
    @toolEffect(ToolEffect.Change)
    @post
    op createLabelWithFolders(@body input: CreateLabelWithFoldersInput):
      | LabelWithFoldersResponse
      | ValidationError
      | UnauthorizedError;
  }

  @route("/accounts/{accountId}/labels")
  namespace LabelOperations {
    @doc("List the caller's labels, each with its folder in every account and the number of filters that use it. Labels belong to all accounts together.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:read")
    @extension("x-remit-tool", "list_labels")
    @toolName("list_account_labels")
    @commandName("labels list")
    @commandColumns("labelId", "name", "color")
    @get
    op listLabels(
      @path accountId: UUID,

      @query(#{ explode: true })
      @continuationToken
      continuationToken?: string,
    ):
      | ResultList<LabelResponse>
      | ValidationError
      | NotFoundError
      | UnauthorizedError;

    @doc("Create a label. It works in every account of the caller, not only in the one in the address.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:rules")
    @extension("x-remit-tool", "create_label")
    @toolName("create_account_label")
    @commandName("labels create")
    @toolEffect(ToolEffect.Change)
    @post
    op createLabel(@path accountId: UUID, @body input: CreateLabelInput):
      | LabelResponse
      | NotFoundError
      | ForbiddenError
      | UnauthorizedError;
  }

  @route("/accounts/{accountId}/labels/{labelId}")
  namespace LabelDetailOperations {
    @doc("Get one label, with its folder in every account and the number of filters that use it.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:read")
    @extension("x-remit-tool", "list_labels")
    @commandName("labels get")
    @get
    op getLabel(@path accountId: UUID, @path labelId: UUID):
      | LabelResponse
      | NotFoundError
      | UnauthorizedError;

    @doc("Change the name or the color of a label.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:actions")
    @toolIdempotent(true)
    @commandName("labels update")
    @toolEffect(ToolEffect.Change)
    @patch(#{ implicitOptionality: true })
    op updateLabel(
      @path accountId: UUID,
      @path labelId: UUID,
      @body input: UpdateLabelInput,
    ): LabelResponse | NotFoundError | ForbiddenError | UnauthorizedError;

    @doc("Delete a label, and every filter that applies it. Cascades in both directions (issue #26): every `MessageLabel` row for it is removed, and every filter whose `actionLabelId` is this label is deleted outright — never left dangling, never blocking the delete. The client is expected to confirm first, naming `LabelResponse.filterCount` as the number of filters that will go with it. The folders of the label stay on the mail server, with the mail in them.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:rules")
    @notCommand("The question has to say how many filters go, so that command is written by hand.")
    @toolEffect(ToolEffect.Destroy)
    @delete
    op deleteLabel(@path accountId: UUID, @path labelId: UUID):
      | NoContent
      | NotFoundError
      | ForbiddenError
      | UnauthorizedError;
  }

  // ============================================
  // Sidebar Operations
  // ============================================

  @route("/sidebar")
  namespace SidebarOperations {
    @doc("List every label and every folder of all accounts, each with its unread count. These are the rows of the sidebar: the labels first, then the folders of each account. Up to 500 rows a page. Pass the returned `continuationToken` to fetch the next page; keep paging until it is absent.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:read")
    @extension("x-remit-tool", "list_labels list_mailboxes")
    @commandName("overview")
    @get
    op listSidebar(
      @query(#{ explode: true })
      @continuationToken
      continuationToken?: string,
    ): ResultList<SidebarRow> | ValidationError | UnauthorizedError;
  }

  // ============================================
  // Smart Organize Back-Apply Operations (RFC 034 "all like these", #1278)
  // ============================================

  @route("/accounts/{accountId}/organize")
  namespace OrganizeOperations {
    @doc("Move or label every message that matches, once, at most 500 in one call. This is the one-time \"all like these\" back-apply. Returns immediately with an organizeJobId; poll GET /accounts/{accountId}/organize/{organizeJobId} for state, counts, remainingCount and the nextPosition that continues the selection. Never creates a Filter row (RFC 034 recap).")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:rules")
    @extension("x-remit-tool", "apply_filter")
    @commandName("organize start")
    @toolEffect(ToolEffect.Destroy)
    @post
    op createOrganizeJob(@path accountId: UUID, @body input: OrganizeInput):
      | CreateOrganizeJobResponse
      | ValidationError
      | NotFoundError
      | ForbiddenError
      | UnauthorizedError;

    @doc("List the messages that a back-apply with the same input would move or label, and change nothing. The previewed set equals the set a job with the same input would apply to.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:read")
    @commandName("organize preview")
    @toolEffect(ToolEffect.Read)
    @post
    @route("/preview")
    op previewOrganize(@path accountId: UUID, @body input: OrganizeInput):
      | OrganizePreviewResponse
      | ValidationError
      | NotFoundError
      | UnauthorizedError;
  }

  @route("/accounts/{accountId}/organize/{organizeJobId}")
  namespace OrganizeJobDetailOperations {
    @doc("Get the status of a back-apply job. It holds the matched, applied and failed counts, how many messages still match after this batch, and the nextPosition that continues the selection. Terminal states are Complete and Failed.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:rules")
    @commandName("organize status")
    @get
    op getOrganizeJob(@path accountId: UUID, @path organizeJobId: UUID):
      | OrganizeJobResponse
      | NotFoundError
      | UnauthorizedError;
  }

  // ============================================
  // Calendar Operations (issue #15, project 0)
  // ============================================

  @route("/calendars")
  namespace CalendarOperations {
    @doc("List the caller's calendar collections. Provisions the account config's default collection when it has none, so a first read never comes back empty and no client has to know how a calendar gets made.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "calendar")
    @toolDescription("List your calendars. One with componentSet VtodoOnly holds tasks, the others hold events.")
    @commandName("calendars list")
    @commandColumns("calendarId", "displayName", "source")
    @get
    op listCalendars(): CalendarListResponse | UnauthorizedError;

    @doc("Create a calendar collection. Refused with 400 when `urlSegment` is empty or already taken in this account config — the segment is the collection's identity, so a second create under the same one would otherwise silently return the collection that already exists. With `subscriptionUrl` the feed is fetched first and a fetch that fails is refused with 400 `subscription_unreachable`, naming why and never the URL. A feed over the host's limit is refused with 400 `subscription_too_large`, with that limit in megabytes in `details.maxMegabytes`.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "calendar")
    @toolDescription("Create a calendar. Refused when another of your calendars has the same urlSegment, or when nothing can be read at subscriptionUrl.")
    @toolOpenWorld(true)
    @commandName("calendars create")
    @toolEffect(ToolEffect.Change)
    @post
    op createCalendar(@body input: CreateCalendarInput):
      | CalendarResponse
      | ValidationError
      | UnauthorizedError;

    @doc("""
      Read the caller's calendars that come from somewhere else again. A client
      asks for this when somebody opens or refreshes the calendar, and again
      while it stays in view. It answers before anything is read, so the stored
      events can show at once. Today it reads every `Subscribed` collection
      whose `subscriptionEnabled` is on.
      """)
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "calendar")
    @toolDescription("Read your subscribed calendars again. Returns before they are read: a calendar in list_calendars has been read once its subscriptionCheckedAt is at or past the requestedAt returned here, and its subscriptionError says what went wrong, if anything.")
    @toolOpenWorld(true)
    @commandName("calendars refresh")
    @toolEffect(ToolEffect.Change)
    @post
    @route("/refresh")
    op refreshCalendars(): RefreshCalendarsResponse | UnauthorizedError;
  }

  @route("/calendars/{calendarId}")
  namespace CalendarDetailOperations {
    @doc("Get one calendar, without its events.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "calendar")
    @commandName("calendars get")
    @get
    op getCalendar(@path calendarId: UUID):
      | CalendarResponse
      | NotFoundError
      | UnauthorizedError;

    @doc("Update a calendar collection. `subscriptionEnabled` is refused with 400 `not_subscribed` on a collection that is neither `Subscribed` nor `Connected`. Turning it off stops the refresh and removes nothing.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "calendar")
    @toolDescription("Change a calendar. A field you leave out stays as it is. subscriptionEnabled is only for a calendar that comes from somewhere else: false stops reading it again and removes nothing.")
    @commandName("calendars update")
    @toolEffect(ToolEffect.Change)
    @patch(#{ implicitOptionality: true })
    op updateCalendar(
      @path calendarId: UUID,
      @body input: UpdateCalendarInput,
    ): CalendarResponse | ValidationError | NotFoundError | UnauthorizedError;

    @doc("Delete a calendar collection and every event in it. Refused with 400 `connected_calendar` for a connected one, which is turned off instead, and with 400 for the account's default collection: it is the one place an accepted invitation or a first event can land, and an account with no calendar has nowhere to put an event.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "calendar")
    @toolDescription("Delete a calendar and every event or task in it. Refused for the default calendar, and for a connected one, which update_calendar can turn off instead.")
    @commandName("calendars delete")
    @toolEffect(ToolEffect.Destroy)
    @delete
    op deleteCalendar(@path calendarId: UUID):
      | CalendarNoContent
      | ValidationError
      | NotFoundError
      | UnauthorizedError;

    @doc("""
      Read whether this calendar has a feed address. Absent (404) until one is
      minted. The token is not here: it is stored as a hash, so the only
      moment it exists in the clear is the answer to the write below.
      """)
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "calendar")
    @toolDescription("Read whether a calendar has a feed address, the secret address other calendar programs subscribe to. Refused as not_found when it has none. Only put_calendar_feed ever returns the token.")
    @commandName("calendars feed get")
    @get
    @route("/feed")
    op getCalendarFeed(@path calendarId: UUID):
      | CalendarFeedStateResponse
      | NotFoundError
      | UnauthorizedError;

    @doc("""
      Make a secret address for a calendar, or replace the one it has, and answer with its token in the clear. Idempotent in address rather than in value:
      one calendar holds one token, so a second call rotates — the previous
      URL stops resolving, which is how a subscription handed to the wrong
      person is taken back.
      
      This is the only response that ever carries the plaintext. A client that
      does not keep it rotates again.
      """)
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "calendar")
    @toolDescription("Make a feed address for a calendar and return its secret token, or replace the one it has: the old address stops working. The token is returned this once.")
    @toolIdempotent(false)
    @commandName("calendars feed create")
    @toolEffect(ToolEffect.Destroy)
    @put
    @route("/feed")
    op putCalendarFeed(@path calendarId: UUID):
      | CalendarFeedResponse
      | NotFoundError
      | UnauthorizedError;

    @doc("Revoke the calendar's feed address. Every subscribed client starts getting 404 on its next poll. Answered 404 when the calendar has no feed, so a revoke is never reported as having taken something away that was not there.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "calendar")
    @toolDescription("Revoke a calendar feed address. Every calendar program that subscribed to it stops getting the calendar.")
    @commandName("calendars feed revoke")
    @toolEffect(ToolEffect.Destroy)
    @delete
    @route("/feed")
    op revokeCalendarFeed(@path calendarId: UUID):
      | CalendarNoContent
      | NotFoundError
      | UnauthorizedError;
  }

  @route("/feeds/calendar")
  namespace CalendarFeedOperations {
    @doc("""
      Serve a calendar as iCalendar text to whoever holds its secret address
      (issue #1067).
      
      Outside the session-auth surface on purpose: Apple Calendar, Google
      Calendar, Outlook and Thunderbird subscribe to a URL and never sign in,
      so the token in the path is the credential and the only one. It is
      compared against the stored hash rather than looked up in the clear, and
      an unknown, revoked or malformed token is the same 404 with the same body
      — a subscriber learns whether it still has access, and nothing else.
      """)
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "calendar")
    @notTool("Calendar programs read it by its secret address, without signing in.")
    @useAuth(NoAuth)
    @get
    @route("/{feedToken}.ics")
    op getCalendarFeedIcal(
      @doc("The calendar's secret token, base64url. Unconstrained on purpose: a length or pattern here answers an oversize or malformed address with a distinguishable 400, and error-logs the path it was refused for. The handler checks the shape itself and answers the same 404 an unknown token gets.")
      @path
      feedToken: string,

      @header("If-None-Match")
      ifNoneMatch?: string,

      @doc("HTTP-date a subscriber last saw the calendar at. Ignored when `If-None-Match` also arrives (RFC 9110 13.2.2), and compared at whole seconds, which is the resolution the `Last-Modified` it came from has.")
      @header("If-Modified-Since")
      ifModifiedSince?: string,
    ):
      | CalendarFeedIcalResponse
      | CalendarFeedNotModified
      | CalendarFeedNotFound;
  }

  @route("/calendar-events")
  namespace CalendarEventOperations {
    @doc("""
      List the events in a window, with every occurrence of a series. The server does the recurrence
      expansion and the client renders instances — no RRULE is ever evaluated
      in a browser, so a week grid and a day strip agree with each other and
      with what a native client will later read over CalDAV.
      
      Occurrences are served from the stored occurrence index. A series whose
      index stops before `to` — an open-ended event older than the expansion
      horizon — is expanded live for this window instead, and nothing
      unbounded is written to serve a read.
      
      Refused with 400 when `from` and `to` are not ISO 8601 date-times, when
      `to` is not after `from`, or when the window is wider than a year.

      Events of a subscribed calendar can be old. `calendars refresh` reads them again.
      """)
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "calendar")
    @toolDescription("List the events in a time window of at most a year, with every occurrence of a repeating event. Each occurrence has the calendarObjectId, calendarId, recurrenceId and etag that the other event tools take. Events of a subscribed calendar can be old. `refresh_calendars` reads them again.")
    @commandName("events list")
    @commandColumns("calendarObjectId", "start", "end", "summary")
    @get
    op listCalendarEvents(
      @doc("Start of the window, an ISO 8601 date-time with zone offset. Inclusive.")
      @query(#{ explode: true })
      from: string,

      @doc("End of the window, an ISO 8601 date-time with zone offset. Exclusive.")
      @query(#{ explode: true })
      to: string,

      @doc("Restrict to these collections, repeated once per calendar. Omitted means every calendar the caller holds.")
      @query(#{ explode: true })
      calendarId?: UUID[],

      @doc("Restrict to the occurrences of this one resource, read from it alone rather than from its collection. A resource none of the listed collections holds lists nothing.")
      @query(#{ explode: true })
      calendarObjectId?: UUID,
    ):
      | CalendarEventListResponse
      | ValidationError
      | NotFoundError
      | UnauthorizedError;

    @doc("Create an event, and mail an invitation to its guests. A program with a token makes the event first, and adds the guests with an update. The server builds the VEVENT and writes it through the single calendar write path — the same one an accepted invitation and a later CalDAV PUT go through — so the object, its expanded occurrences and the collection's sync sequence land together or not at all. Refused with 400 `read_only_calendar` for a `Subscribed` collection, whose events belong to the feed, and for a connected calendar the person can only read or that is turned off.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "calendar")
    @toolDescription("Create an event and mail an invitation to each of its guests. Refused for a calendar you can only read, such as a subscribed one.")
    @toolOpenWorld(true)
    @extension("x-remit-token-refused-with", #{
      attendees: "An event is made without guests first. Add them with an update of the event, which mails the invitations.",
    })
    @commandName("events create")
    @toolEffect(ToolEffect.Destroy)
    @post
    op createCalendarEvent(@body input: CreateCalendarEventInput):
      | CalendarEventResponse
      | ValidationError
      | NotFoundError
      | UnauthorizedError;
  }

  @route("/calendar-events/{calendarObjectId}")
  namespace CalendarEventDetailOperations {
    @doc("Get one stored event, including its canonical iCalendar text and its etag.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "calendar")
    @commandName("events get")
    @get
    op getCalendarEvent(
      @path calendarObjectId: UUID,

      @doc("Collection the resource lives in. A resource is addressed by its collection and its own id, which is what a client holds: every occurrence a listing returns carries both. Omitted, the resource is looked for in every collection the caller holds.")
      @query(#{ explode: true })
      calendarId?: UUID,
    ):
      | CalendarEventResponse
      | ValidationError
      | NotFoundError
      | UnauthorizedError;

    @doc("""
      Update an event, and mail the change to its guests, or an answer to its organizer. `scope` says what the caller meant by editing one
      drawing of a series: `All` rewrites the master, `This` writes a
      RECURRENCE-ID override for the named occurrence, and `Following` splits
      the series — the master's rule is truncated and a second resource carries
      the remainder under a UID of its own.
      
      `recurrenceId` is required for `This` and `Following` and is refused with
      400 otherwise, along with a scope other than `All` on an event that does
      not recur, and a `recurrenceId` naming no occurrence of the series.
      
      `If-Match` makes the write conditional on the etag the caller read. A
      mismatch is 412: somebody replaced the resource in between, and applying
      this patch would discard their change without either of them seeing it.
      A program with a token always gives it.
      
      In a connected calendar the event answers with `change.state` `Pending`
      until the provider has the edit. When the edit can't be put on its way,
      nothing is saved and the answer is 500, so the same request can be sent
      again. That also holds for a new event and for a delete. An edit that has to wait for another open
      change of the event is refused with 409 `change_open`, `Following` with
      400 `scope_not_supported`, and any edit of a calendar the person can only
      read, or that is turned off, with 400 `read_only_calendar`. In an event
      with `organizedElsewhere`, a change of the title, description, place,
      time, repeat rule or guests is refused with 400 `not_organizer`; the
      person's own answer goes through.
      """)
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "calendar")
    @toolDescription("Change an event and mail the change to its guests, or your answer to its organizer. A field you leave out stays as it is. In a repeating event, scope says what changes: All the whole series, This one occurrence, Following that occurrence and every later one. This and Following need the recurrenceId of the occurrence.")
    @toolOpenWorld(true)
    @commandName("events update")
    @toolEffect(ToolEffect.Destroy)
    @patch(#{ implicitOptionality: true })
    op updateCalendarEvent(
      @path calendarObjectId: UUID,

      @doc("Collection the resource lives in")
      @query(#{ explode: true })
      calendarId: UUID,

      @doc("Which occurrences this update applies to. Defaults to `All`.")
      @query(#{ explode: true })
      scope?: RecurrenceScope,

      @doc("RECURRENCE-ID of the occurrence the update is anchored at, as the ISO 8601 UTC instant a listing returned. Required for `This` and `Following`. Optional for `All`, where it names the occurrence the edit was made from: a start or end in the patch is that occurrence's new time, and the whole series moves by as much.")
      @query(#{ explode: true })
      recurrenceId?: string,

      @doc("The `etag` of the event you read. When the event changed since, the call is refused with 412 and changes nothing.")
      @extension("x-remit-token-required", true)
      @toolInputName("ifMatch")
      @header("If-Match")
      ifMatch?: string,

      @body input: UpdateCalendarEventInput,
    ):
      | CalendarEventResponse
      | ValidationError
      | NotFoundError
      | ConflictError
      | PreconditionFailedError
      | UnauthorizedError;

    @doc("""
      Delete an event, and mail its guests that it is cancelled. `All` removes the resource and every occurrence it
      produced; `This` writes an EXDATE for the named occurrence and keeps the
      rest of the series; `Following` truncates the series to end just before
      it.
      
      Same refusals and the same `If-Match` precondition as the update.
      An event in a `Subscribed` collection is refused with 400
      `read_only_calendar`, here and on the update. So is one in a connected
      calendar that the person can only read, or that is turned off. There, one
      that has to wait for another open change of the event is refused with 409
      `change_open`; deleting the whole event never waits.
      
      In an event with `organizedElsewhere`, `Following` is refused with 400
      `not_organizer`: it would change the repeat rule. `This` and `All` go
      through.
      
      Answers 200 with the cancellations it queued: one per guest when the
      reader organizes the event, none otherwise.
      """)
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "calendar")
    @toolDescription("Delete an event and mail its guests that it is cancelled. In a repeating event, scope says what goes: All the whole series, This one occurrence, Following that occurrence and every later one. This and Following need the recurrenceId of the occurrence.")
    @toolOpenWorld(true)
    @commandName("events delete")
    @toolEffect(ToolEffect.Destroy)
    @delete
    op deleteCalendarEvent(
      @path calendarObjectId: UUID,

      @doc("Collection the resource lives in")
      @query(#{ explode: true })
      calendarId: UUID,

      @doc("Which occurrences this delete applies to. Defaults to `All`.")
      @query(#{ explode: true })
      scope?: RecurrenceScope,

      @doc("RECURRENCE-ID of the occurrence the delete is anchored at. Required for `This` and `Following`.")
      @query(#{ explode: true })
      recurrenceId?: string,

      @doc("The `etag` of the event you read. When the event changed since, the call is refused with 412 and changes nothing.")
      @toolInputName("ifMatch")
      @header("If-Match")
      ifMatch?: string,
    ):
      | CalendarEventDeleteResponse
      | ValidationError
      | NotFoundError
      | ConflictError
      | PreconditionFailedError
      | UnauthorizedError;
  }

  @route("/calendar-changes")
  namespace CalendarChangeOperations {
    @doc("List every change in a connected calendar that waits for the person. A change that only waits for the provider is on its event.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "calendar")
    @commandName("events changes list")
    @get
    op listOpenCalendarChanges(): OpenCalendarChangeList | UnauthorizedError;
  }

  @route("/calendar-events/{calendarObjectId}/change")
  namespace CalendarEventChangeOperations {
    @doc("Answer a change that waits for the person. `Mine` sends the person's version again, and `Theirs` drops it. Answers 204 when no event is left, and 409 `change_replaced` when the open change of the event is no longer the one in `changeId`.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "calendar")
    @commandName("events changes resolve")
    @toolEffect(ToolEffect.Destroy)
    @post
    op resolveCalendarChange(
      @path calendarObjectId: UUID,
      @body input: ResolveCalendarChangeInput,
    ):
      | CalendarEventResponse
      | CalendarNoContent
      | ValidationError
      | NotFoundError
      | ConflictError
      | UnauthorizedError;
  }

  @route("/calendar-notifications/{provider}")
  namespace CalendarNotificationOperations {
    // The exact path of a provider goes into `PUBLIC_ROUTES` in
    // packages/apisix/src/route-table.ts, as for the callback of a sign-in.
    @doc("A provider reports that something changed in a connected calendar, and a read of that calendar starts. Unauthenticated on purpose, because a provider has no session here: the text that remit signed when it asked for the reports is the credential. A call without it answers 401. A report about a calendar that is gone or off answers 204 and starts nothing.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "calendar")
    @notTool("The provider of a calendar calls it when something changed. Nobody else can.")
    @useAuth(NoAuth)
    @post
    op receiveCalendarNotification(@path provider: String64):
      | CalendarNoContent
      | NotFoundError
      | UnauthorizedError;
  }

  @route("/calendar-free-busy")
  namespace CalendarFreeBusyOperations {
    @doc("List when the caller is busy in a window, merged across every calendar they hold. Backs the clash check beside a mail invitation and the free-stretch maths in the day strip, neither of which should have to fetch every event and merge them itself. Refused with 400 on the same window rules as the event listing. Events of a subscribed calendar can be old. `calendars refresh` reads them again.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "calendar")
    @toolDescription("List when you are busy in a time window of at most a year, over all your calendars together. Events of a subscribed calendar can be old. `refresh_calendars` reads them again.")
    @commandName("events busy")
    @commandColumns("start", "end")
    @get
    op listCalendarFreeBusy(
      @doc("Start of the window, an ISO 8601 date-time with zone offset. Inclusive.")
      @query(#{ explode: true })
      from: string,

      @doc("End of the window, an ISO 8601 date-time with zone offset. Exclusive.")
      @query(#{ explode: true })
      to: string,
    ): CalendarFreeBusyResponse | ValidationError | UnauthorizedError;
  }

  @route("/settings")
  namespace UserSettingsOperations {
    @doc("Read the caller's settings.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "account")
    @toolDescription("Read your settings, including classification and spam settings.")
    @commandName("settings get")
    @get
    op getUserSettings(): UserSettingsResponse | UnauthorizedError;

    @doc("Change the caller's settings. Answers with every setting as it now stands.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "account")
    @toolDescription("Change your settings and return their current values.")
    @commandName("settings update")
    @toolEffect(ToolEffect.Change)
    @patch(#{ implicitOptionality: true })
    op updateUserSettings(@body input: UpdateUserSettingsInput):
      | UserSettingsResponse
      | ValidationError
      | UnauthorizedError;

    @doc("Clear the chosen default invitation sender. Invitations then go out from the account an event is on. Answers with every setting as it now stands.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "account")
    @extension("x-remit-tool", "update_user_settings")
    @commandName("settings clear-invitation-sender")
    @toolEffect(ToolEffect.Change)
    @delete
    @route("/default-invitation-sender")
    op clearDefaultInvitationSender(): UserSettingsResponse | UnauthorizedError;

    @doc("Delete the saved classification provider, its key and every classification setting. Classification is then off. Answers with every setting as it now stands.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "account")
    @commandName("settings clear-classification")
    @toolEffect(ToolEffect.Destroy)
    @delete
    @route("/classification-provider")
    op clearClassificationProvider(): UserSettingsResponse | UnauthorizedError;

    @doc("Classify one built-in sample message with the form values, saved or not, and answer with the label or the failure. An empty key uses the key saved for the same base URL. Saved settings stay as they were, and the call counts toward no daily limit.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "account")
    @toolOpenWorld(true)
    @commandName("settings test-classification")
    @toolEffect(ToolEffect.Read)
    @post
    @route("/classification-test")
    op testClassificationProvider(@body input: ClassificationTestInput):
      | ClassificationTestResponse
      | ValidationError
      | UnauthorizedError;
  }

  @route("/classification-stats")
  namespace ClassificationStatsOperations {
    @doc("Count what the classifier and the spam service decided for mail that arrived on or after `since`, and how often the reader corrected it. Refused with 400 when `since` is not an ISO 8601 date-time with zone offset.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:read")
    @toolName("classifier_stats")
    @commandName("spam stats")
    @get
    op getClassificationStats(
      @doc("Start of the window, an ISO 8601 date-time with zone offset. Inclusive.")
      @query(#{ explode: true })
      since: string,
    ): ClassifierStats | ValidationError | UnauthorizedError;
  }

  @route("/calendar-tasks")
  namespace CalendarTaskOperations {
    @doc("List the tasks due in a window, across every task collection the caller holds, in due order. Refused with 400 on the same window rules as the event listing.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "calendar")
    @toolDescription("List the tasks due in a time window of at most a year, over all your task calendars, in the order they are due.")
    @commandName("tasks list")
    @commandColumns("calendarTaskId", "due", "summary")
    @get
    op listCalendarTasks(
      @doc("Start of the window, an ISO 8601 date-time with zone offset. Inclusive.")
      @query(#{ explode: true })
      from: string,

      @doc("End of the window, an ISO 8601 date-time with zone offset. Exclusive.")
      @query(#{ explode: true })
      to: string,

      @doc("Restrict to these task collections, repeated once per calendar. Omitted means every one the caller holds.")
      @query(#{ explode: true })
      calendarId?: UUID[],
    ):
      | CalendarTaskListResponse
      | ValidationError
      | NotFoundError
      | UnauthorizedError;

    @doc("Create a task. Refused with 400 `not_a_task_calendar` when `calendarId` names an event collection.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "calendar")
    @commandName("tasks create")
    @toolEffect(ToolEffect.Change)
    @post
    op createCalendarTask(@body input: CreateCalendarTaskInput):
      | CalendarTaskResponse
      | ValidationError
      | NotFoundError
      | UnauthorizedError;
  }

  @route("/calendar-tasks/{calendarTaskId}")
  namespace CalendarTaskDetailOperations {
    @doc("Get one task, with its iCalendar text and its etag.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "calendar")
    @commandName("tasks get")
    @get
    op getCalendarTask(
      @path calendarTaskId: UUID,

      @doc("Collection the task lives in. Omitted, it is looked for in every task collection the caller holds.")
      @query(#{ explode: true })
      calendarId?: UUID,
    ): CalendarTaskResponse | NotFoundError | UnauthorizedError;

    @doc("Update a task. `If-Match` makes the write conditional on the etag the caller read; a mismatch is 412.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "calendar")
    @toolDescription("Change a task. A field you leave out stays as it is.")
    @commandName("tasks update")
    @toolEffect(ToolEffect.Change)
    @patch(#{ implicitOptionality: true })
    op updateCalendarTask(
      @path calendarTaskId: UUID,

      @doc("Collection the task lives in")
      @query(#{ explode: true })
      calendarId: UUID,

      @doc("The `etag` of the task you read. When the task changed since, the call is refused with 412 and changes nothing.")
      @toolInputName("ifMatch")
      @header("If-Match")
      ifMatch?: string,

      @body input: UpdateCalendarTaskInput,
    ):
      | CalendarTaskResponse
      | ValidationError
      | NotFoundError
      | PreconditionFailedError
      | UnauthorizedError;

    @doc("Delete a task. Same `If-Match` precondition as the update.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "calendar")
    @toolDescription("Delete a task.")
    @commandName("tasks delete")
    @toolEffect(ToolEffect.Destroy)
    @delete
    op deleteCalendarTask(
      @path calendarTaskId: UUID,

      @doc("Collection the task lives in")
      @query(#{ explode: true })
      calendarId: UUID,

      @doc("The `etag` of the task you read. When the task changed since, the call is refused with 412 and changes nothing.")
      @toolInputName("ifMatch")
      @header("If-Match")
      ifMatch?: string,
    ):
      | CalendarNoContent
      | NotFoundError
      | PreconditionFailedError
      | UnauthorizedError;
  }

  // ============================================
  // Trash Operations
  // ============================================

  @route("/accounts/{accountId}/trash")
  namespace TrashOperations {
    @doc("Say how many messages emptying Trash would erase now, with the confirmation that stands for exactly those messages. Ask the user with this number, then hand the confirmation to `emptyTrash`. Changes nothing.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:read")
    @extension("x-remit-tool", "empty_trash")
    @commandName("trash get")
    @get
    op getTrash(@path accountId: UUID):
      | TrashResponse
      | FolderRoleConflict
      | NotFoundError
      | UnauthorizedError;

    @doc("Erase the messages in the Trash folder for good. Call `getTrash` first, ask the user with the number it gives, and hand over its `confirmation`: then only those messages are erased, and a message that reaches Trash later stays. Without `confirmation` every message in Trash is erased, also one that arrives before the mail server is asked.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:actions")
    @notCommand("The question has to say how many messages go, so that command is written by hand.")
    @toolEffect(ToolEffect.Destroy)
    @post
    @route("/empty")
    op emptyTrash(
      @path accountId: UUID,

      @doc("The `confirmation` of the `getTrash` answer the user agreed to. When Trash holds other messages by now, nothing is erased and the answer is 409 `trash_changed`. The command line has to send it, or the answer is 400.")
      @extension("x-remit-token-required", true)
      @query(#{ explode: true })
      confirmation?: string,
    ):
      | EmptyTrashResponse
      | EmptyTrashConflict
      | NotFoundError
      | ForbiddenError
      | UnauthorizedError;
  }

  // ============================================
  // Sync Operations
  // ============================================

  @route("/accounts/{accountId}/sync")
  namespace SyncOperations {
    @doc("Fetch new mail for an account now. Answers before the mail is in; the sync status shows the progress.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "account")
    @toolOpenWorld(true)
    @toolDescription("Request an immediate sync for an account.")
    @commandName("sync start")
    @toolEffect(ToolEffect.Change)
    @post
    op triggerSync(@path accountId: UUID):
      | SyncTriggerResponse
      | NotFoundError
      | ForbiddenError
      | UnauthorizedError;

    @doc("Get the sync status of an account, with the progress of each folder. The progress is computed from watermarks. Read-only — does not write or contend with the mailbox sync lock (RFC 023).")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "account")
    @toolDescription("Get account and mailbox sync progress.")
    @commandName("sync status")
    @get
    @route("/status")
    op getSyncStatus(@path accountId: UUID):
      | AccountSyncStatusResponse
      | NotFoundError
      | UnauthorizedError;
  }

  // ============================================
  // Account Management Operations
  // ============================================

  @route("/accounts")
  namespace AccountOperations {
    @doc("Add a mail account. When the person signed in with a provider for this address and it has only their calendar, the mail goes on that account.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "account")
    @toolOpenWorld(true)
    @commandName("accounts create")
    @toolEffect(ToolEffect.Change)
    @post
    op createAccount(@body input: CreateAccountInput):
      | AccountResponse
      | ValidationError
      | ConflictError
      | UnauthorizedError;

    @doc("Test IMAP/SMTP connection without saving.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "account")
    @toolOpenWorld(true)
    @toolDescription("Test an IMAP and optional SMTP connection without saving it. With accountId and no password, it tests what is saved for that account, and of the other arguments it uses only smtpPassword.")
    @commandName("accounts test-connection")
    @toolEffect(ToolEffect.Read)
    @post
    @route("/test-connection")
    op testConnection(@body input: TestConnectionInput):
      | TestConnectionResponse
      | NotFoundError
      | UnauthorizedError;
  }

  // ============================================
  // Microsoft OAuth Operations
  // ============================================

  model SignInStartAgainPage {
    @statusCode statusCode: 400;
    @header contentType: "text/html; charset=utf-8";
    @body page: string;
  }

  model MicrosoftOAuthStartRequest {
    @doc("Optional email hint for the Microsoft login page")
    email?: string;

    @doc("Services to request consent for. The authorization URL asks for the scopes these map to. Defaults to `#[Mail]`; refused when empty. Adding a service to a connected account is this same request carrying the full set the account should sync.")
    @minItems(1)
    services?: AccountService[];
  }

  model MicrosoftOAuthStartResponse {
    @doc("The Microsoft authorization URL to redirect the user to")
    authorizationUrl: string;
  }

  @route("/accounts/oauth/microsoft")
  namespace MicrosoftOAuthOperations {
    @doc("Start Microsoft OAuth2 authorization flow. Its answer sets a cookie that the callback needs, so the app and the API have to be on one address.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "account")
    @notTool("Signing in at Microsoft proves who you are, so it stays on the screen.")
    @post
    @route("/start")
    op microsoftOAuthStart(@body input: MicrosoftOAuthStartRequest):
      | MicrosoftOAuthStartResponse
      | ValidationError
      | UnauthorizedError;

    @doc("Microsoft OAuth2 callback endpoint — receives the authorization code from Microsoft and exchanges it for tokens. This endpoint is intentionally unauthenticated: the browser is redirected here by Microsoft after the user grants consent, before any Cognito session is available. The browser that started the sign-in finishes it, within ten minutes. Any other one gets a page that asks to start again.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "account")
    // A provider adds query parameters of its own, such as `iss`.
    @extension("x-remit-other-query", true)
    @notTool("Microsoft sends the browser here after signing in. Nobody calls it.")
    @useAuth(NoAuth)
    @get
    @route("/callback")
    op microsoftOAuthCallback(
      @query(#{ explode: true })
      code?: string,

      @query(#{ explode: true })
      state?: string,

      @query(#{ explode: true })
      error?: string,
    ):
      | {
          @statusCode statusCode: 302;
          @header Location: string;
        }
      | SignInStartAgainPage;
  }

  // ============================================
  // Sign-in with any provider (issue #1817)
  // ============================================

  model OAuthStartRequest {
    @doc("Address to fill in on the provider's page.")
    email?: string;

    @doc("The full set the account should sync after this. Defaults to `Mail`.")
    @minItems(1)
    services?: AccountService[];

    @doc("The account to add the sign-in to. Another mailbox is refused.")
    accountId?: UUID;
  }

  model OAuthStartResponse {
    @doc("The provider's page to send the browser to.")
    authorizationUrl: string;
  }

  @route("/accounts/oauth/{provider}")
  namespace OAuthOperations {
    @doc("Start a sign-in with a provider: for a new account, for adding a service, or for signing in again. Answers 404 for a provider this instance has no client for, and 400 `service_not_offered` for a service the operator's client doesn't offer. Its answer sets a cookie that the callback needs, so the app and the API have to be on one address.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "account")
    @notTool("Signing in at a provider proves who you are, so it stays on the screen.")
    @post
    @route("/start")
    op oauthStart(@path provider: String64, @body input: OAuthStartRequest):
      | OAuthStartResponse
      | ValidationError
      | NotFoundError
      | UnauthorizedError;

    // The local gateway asks a token on every route that `PUBLIC_ROUTES` in
    // packages/apisix/src/route-table.ts leaves out. The exact callback path of
    // a provider goes into that list together with its handler.
    @doc("Where the provider sends the browser back. It goes on to the account settings with `connected` or `oauthError` in the query. Unauthenticated on purpose: the browser arrives without a session token. The browser that started the sign-in finishes it, within ten minutes. Any other one gets a page that asks to start again.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "account")
    // A provider adds query parameters of its own, such as `iss`.
    @extension("x-remit-other-query", true)
    @notTool("The provider sends the browser here after signing in. Nobody calls it.")
    @useAuth(NoAuth)
    @get
    @route("/callback")
    op oauthCallback(
      @path provider: String64,

      @query(#{ explode: true })
      code?: string,

      @query(#{ explode: true })
      state?: string,

      @query(#{ explode: true })
      error?: string,
    ):
      | {
          @statusCode statusCode: 302;
          @header Location: string;
        }
      | SignInStartAgainPage;
  }

  @route("/accounts/{accountId}/sign-in")
  namespace AccountSignInOperations {
    @doc("Take the sign-in off an account whose mail uses an app password. Its connected calendars go from here, with the changes that have not reached the provider, and nothing changes at the provider. Answers 400 `mail_needs_sign_in` when the mail itself uses the sign-in: then removing the account is the way.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "account")
    @commandName("accounts remove-sign-in")
    @toolEffect(ToolEffect.Destroy)
    @delete
    op disconnectSignIn(
      @path accountId: UUID,

      @doc("The number of changes that may not have reached the provider, `openChanges` in the account's `signIn`, as the user saw it in the question. They are erased for good. With another number nothing is removed and the answer is 400. A program with a token has to send it, or the answer is 400. `remit` fills it in when it asks a person, and a script gives it itself.")
      @extension("x-remit-token-required", true)
      @minValue(0)
      @query(#{ explode: true })
      confirmation?: int32,
    ):
      | AccountResponse
      | ValidationError
      | ConflictError
      | NotFoundError
      | UnauthorizedError;
  }

  @route("/accounts/{accountId}")
  namespace AccountDetailOperations {
    @doc("Update an existing account. Answers 409 and saves nothing when its mail servers, login or password changed at the same moment.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "account")
    @toolOpenWorld(true)
    @toolDescription("Change an email account and return its current configuration.")
    @extension("x-remit-person-only", #{
      outsideClassification: "Only a person can say whether mail may go to the classification service. They do that in the app, in the settings of the account.",
      outsideClassificationBaseUrl: "Only a person can say whether mail may go to the classification service. They do that in the app, in the settings of the account.",
    })
    @commandName("accounts update")
    @toolEffect(ToolEffect.Change)
    @patch(#{ implicitOptionality: true })
    op updateAccount(@path accountId: UUID, @body input: UpdateAccountInput):
      | AccountResponse
      | ValidationError
      | ConflictError
      | NotFoundError
      | ForbiddenError
      | UnauthorizedError;

    @doc("Remove a mail account from remit. Its drafts and the mail that waits to be sent are erased for good. The mail at the provider stays.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "account")
    @commandName("accounts delete")
    @toolEffect(ToolEffect.Destroy)
    @delete
    op deleteAccount(
      @path accountId: UUID,

      @doc("The email address of the account, as the user saw it in the question. With another address nothing is removed and the answer is 400. A program with a token has to send it, or the answer is 400. `remit` fills it in when it asks a person, and a script gives it itself.")
      @extension("x-remit-token-required", true)
      @query(#{ explode: true })
      confirmation?: string,
    ):
      | DeleteAccountResponse
      | ValidationError
      | NotFoundError
      | ForbiddenError
      | UnauthorizedError;
  }

  // ============================================
  // Thread Operations
  // ============================================

  @route("/threads/{threadId}/messages")
  namespace ThreadDetailOperations {
    @doc("""
      List the messages of a conversation, whichever folder they are in. A conversation spans INBOX, Sent, Archive and any folder the user filed a message in, so it is never scoped to one mailbox. Soft-deleted messages (including anything moved to Trash) are excluded.
      
      One entry per piece of mail. A message synced from several folders is stored once, and where a second row exists for the same Message-ID — a copy taken with `copyMessages`, which gives its copy a fresh message id — the oldest is returned and the rest are dropped.
      
      Ordering: oldest first, by the date the message was sent, with `threadMessageId` breaking ties. A conversation is read in the order it happened, so a reply always follows the message it answers. Pass `order=desc` for the reverse.
      """)
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:read")
    @toolName("get_thread")
    @commandName("messages thread")
    @commandColumns("messageId", "sentDate", "fromEmail", "subject")
    @get
    op listThreadMessages(
      @path threadId: UUID,

      @query(#{ explode: true })
      @continuationToken
      continuationToken?: string,

      @query(#{ explode: true })
      order?: SortOrder,
    ): ThreadMessageListResponse | NotFoundError | UnauthorizedError;
  }

  @route("/threads")
  namespace UnifiedThreadOperations {
    @doc("""
      List the inbox of all accounts together, newest first. With `query` or `everywhere` it reaches every folder except Trash. The rows are the threads of all non-muted accounts of the caller, ordered by sentDate desc (search mode ranks sender matches first, see below). Each row carries an attached `accountId` (derived from a mailboxId→accountId map at read time) plus the usual `senderTrust` enrichment; `category` is served from the ThreadMessage row. Served by the `byDate` LSI1 (pk = the caller's account config), so the caller can never see another account config's threads.
      
      INBOX scope: results are filtered to each account's top-level INBOX, matched by exact path `fullPath === "INBOX"` (RFC 6154 defines no Inbox special-use). By design this excludes namespaced sub-paths like `INBOX/Receipts` and non-English server primaries — the unified inbox is each account's primary INBOX, not its sub-folders. Soft-deleted rows are also excluded.
      
      Mute exclusion: muted accounts and muted mailboxes are excluded. The inbox/mute filter set is rebuilt per page from live state, so muting/unmuting a mailbox mid-pagination takes effect on the next page (never retroactively).
      
      Pagination: pass the returned `continuationToken` to fetch the next page; keep paging until it is absent. In the default (INBOX) mode the INBOX/deleted filter is applied after the index read with a bounded read window per request, so a page may return FEWER than `limit` rows while still carrying a `continuationToken` — treat the presence of the token (not a full page) as the "more results" signal. No rows are skipped or duplicated across pages.
      
      Starred mode (`starred=true`): served by the `byStarred` LSI4 instead. A star is a marker on the mail rather than on its placement, so the INBOX scope does not apply and a starred thread in Archive is still returned. Excluded are muted and soft-deleted rows as usual, plus the folders a star never surfaces from: Junk, Trash, and Gmail's All Mail (a second copy of everything, whose rows would otherwise double every starred message). All filtering happens in the query, so a page is short only when the results are exhausted. Rows are per mailbox: the same mail filed in two folders is two rows sharing a `threadId`, and a client rendering one row per conversation collapses by `threadId` across the pages it has accumulated.
      
      Search mode (`query=<text>`): the listing widens past the INBOX scope to every non-muted mailbox of every non-muted account, and returns only rows whose subject, From address or body text matches the text. This is the unscoped search of the daily brief: one query reaching every folder of every account. Whitespace splits the text into terms and every term must match (AND), each against subject OR From OR body. Matching is case-insensitive substring, not tokenized full-text, so it does not stem. Rows come in two tiers: a row whose From matches any term ranks above a row that only mentions the terms in its subject or body text, and each tier runs in date order.
      
      Body text is the stored preview the row carries — the first prose of the message with quoted replies removed, which is the same text the row renders under its subject. A term further into a long message is not reached; a term the reader can see on the row is.
      
      Search scope: every non-muted mailbox EXCEPT Trash. The scope is defined by what it excludes, so anything a server offers that is not on that list is searched — Spam, Drafts and Gmail's virtual folders (All Mail, Starred, Important) included. Spam is deliberately in scope: the point of an unscoped search is that it reaches the folders the user did not think to look in. Combining `query` with `starred=true` searches the starred scope instead.
      
      Duplicates: a virtual folder holds a second copy of mail that also lives in a real folder, so a backend keying a row by its mailbox returns the same message several times — a starred, Important Gmail inbox message four times. The extras are dropped from the response by message identity, keeping the copy in a real folder, so one message is one row. This is done after the read rather than by barring those folders from the scope, because a message whose only stored row sits in one of them would otherwise become unfindable. De-duplication is per page: a duplicate split across a page boundary survives, the same caveat that applies to collapsing by `threadId`. A page may therefore return fewer rows than `limit` while still carrying a `continuationToken`.
      
      Search mode and pagination: `limit` is a page size over MATCHES, capped server-side at 500. A page may be shorter than `limit` for two reasons — the matches ran out, or duplicates were dropped from it — so treat the presence of a `continuationToken` as the "more results" signal rather than a full page. Page until the token is absent.
      
      What a row is in search mode: one per message, not one per mailbox. This differs from the starred mode above, where the same mail filed in two folders is two rows sharing a `threadId`. Collapsing by `threadId` is still a client's job if it renders one row per CONVERSATION, since distinct messages in one thread remain distinct rows here.
      
      Callers that omit `query` are unaffected: the INBOX (and starred) listings behave exactly as before.
      
      Row filters: `category`, `unread` and `attachments` are columns on the ThreadMessage row, so each is a predicate inside the query rather than a pass over what a page returned. They compose with every mode above — INBOX, starred and search alike — and a page therefore comes back full of matches however rare the criterion is. This is what the cross-account collections need: filtering the pages a client happens to have loaded shows an empty list whenever the matching mail sits below the newest page (#308).
      
      Field filters: `from` and `subject` each match one field, which the single `query` cannot express — it matches both at once. They compose with `query` and with each other as further AND terms.
      
      Account scope: `accountId` narrows every mode to the mailboxes of one account. The scope is built from the account's own mailboxes, so the listing, the count and the search all answer over the same set. Without it the listing is the cross-account aggregate.
      
      Folder scope: `mailboxId` narrows the same scope to one folder, and composes with `accountId` as a further AND — a folder of another account leaves the scope empty and matches nothing. It is how a caller asks what one folder holds of a cross-account search, counted in the same conversations the unscoped listing renders. A folder the scope already excludes — Trash, a muted one, one of a muted account — stays excluded. `wholeFolderId` replaces the scope instead: it reads that one folder, whichever it is.
      
      Muted senders: `muted=false` excludes rows whose From address is muted, `muted=true` returns only those, and omitting it filters nothing. Muting is a property of the address rather than a column on the row, so this is the one predicate that reaches outside the ThreadMessage table; it applies to the listing and the `count` alike, which is what lets a caller that hides muted mail state a number that is the size of what it renders.
      
      Counting: `count=true` answers how many CONVERSATIONS match, over the whole scope and independent of `limit`. `results=false` omits the rows, which is how a header total is read without also paying for a page of mail. Conversations rather than rows because that is what this listing renders: a row is per mailbox, so the same mail filed in two folders is two rows sharing a `threadId`, and clients collapse by it. Counting rows would put a third number beside a list that shows a second one.
      """)
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:read")
    @toolName("list_threads")
    @commandName("messages list")
    @commandColumns("threadId", "messageId", "sentDate", "fromEmail", "subject")
    @get
    op listAllThreads(
      @query(#{ explode: true })
      @continuationToken
      continuationToken?: string,

      @query(#{ explode: true })
      order?: SortOrder,

      @query(#{ explode: true })
      limit?: int32,

      @doc("Only starred mail. It can be in any folder, except Trash, Junk and Gmail's All Mail.")
      @query(#{ explode: true })
      starred?: boolean,

      @doc("Words to look for in the subject, the sender and the first text of a mail. Every word has to match. It looks in every folder except Trash.")
      @query(#{ explode: true })
      query?: string,

      @doc("Only mail whose sender has this text in the name or the address.")
      @query(#{ explode: true })
      from?: string,

      @doc("Only mail with this text in the subject.")
      @query(#{ explode: true })
      subject?: string,

      @doc("Only mail of this account. An unknown or muted account has none.")
      @query(#{ explode: true })
      accountId?: UUID,

      @doc("Only what the listing finds in this folder. A folder that the listing doesn't reach has none, such as Trash or a muted one. `wholeFolderId` lists those too.")
      @query(#{ explode: true })
      mailboxId?: UUID,

      @doc("Look in every folder except Trash and muted ones, as with `query`, and not only in the inbox.")
      @query(#{ explode: true })
      everywhere?: boolean,

      @doc("List this one folder by itself, whichever it is, also Trash, Junk or a muted one. The filters still apply.")
      @query(#{ explode: true })
      wholeFolderId?: UUID,

      @doc("Only mail with this label, in any folder except Trash: the mail in the label's own folders, and the mail that the label was put on. An unknown label has none.")
      @query(#{ explode: true })
      labelId?: UUID,

      @doc("Only mail of senders you muted, or with `false` none of it. Without it, muting changes nothing.")
      @query(#{ explode: true })
      muted?: boolean,

      @doc("Only mail in one of these categories. `uncategorized` is the mail that has none yet.")
      @query(#{ explode: true })
      category?: MessageCategory[],

      @doc("Only unread mail, or with `false` only mail that was read.")
      @query(#{ explode: true })
      unread?: boolean,

      @doc("Only mail with an attachment, or with `false` only mail without one.")
      @query(#{ explode: true })
      attachments?: boolean,

      @doc("Only mail dated before this moment, an ISO 8601 date-time with a zone offset.")
      @query(#{ explode: true })
      before?: offsetDateTime,

      @doc("Only mail dated at or after this moment, an ISO 8601 date-time with a zone offset.")
      @query(#{ explode: true })
      after?: offsetDateTime,

      @doc("Also say how many conversations match, over all pages. It reads every match, so ask for it only when somebody wants the number.")
      @query(#{ explode: true })
      count?: boolean,

      @doc("With `false` the answer has no mail, only the count.")
      @query(#{ explode: true })
      results?: boolean,
    ): ThreadSearchResponse | ValidationError | UnauthorizedError;
  }

  @route("/mailboxes/{mailboxId}/threads")
  namespace ThreadOperations {
    @doc("List the messages in one folder, newest first. Pass `order=asc` for the oldest first.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:read")
    @extension("x-remit-tool", "list_threads")
    @toolName("list_folder_threads")
    @commandName("folders messages")
    @commandColumns("threadId", "messageId", "sentDate", "fromEmail", "subject")
    @get
    op listThreads(
      @path mailboxId: UUID,

      @query(#{ explode: true })
      @continuationToken
      continuationToken?: string,

      @query(#{ explode: true })
      order?: SortOrder,
    ): ThreadMessageListResponse | ValidationError | UnauthorizedError;

    @doc("Search the messages in one folder, newest first. Every condition that is given has to match.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:read")
    @commandName("folders search")
    @commandColumns("threadId", "messageId", "sentDate", "fromEmail", "subject")
    @get
    @route("/search")
    op searchThreads(
      @path mailboxId: UUID,

      @query(#{ explode: true })
      @continuationToken
      continuationToken?: string,

      @query(#{ explode: true })
      order?: SortOrder,

      @doc("Free text to match against subject, From address and body text. Whitespace splits it into terms and every term must match, each against any one of the three. Body text is the stored preview the row carries — the first prose of the message with quoted replies removed — so a term further into a long message is not reached; a term the reader can see on the row is. Matching is accent- and case-insensitive substring, not tokenized full-text, so it neither stems nor ranks.")
      @query(#{ explode: true })
      query?: string,

      @doc("Match the subject alone, where `query` matches all three fields at once.")
      @query(#{ explode: true })
      subject?: string,

      @doc("Match the From address or display name alone, where `query` matches all three fields at once.")
      @query(#{ explode: true })
      from?: string,

      @query(#{ explode: true })
      unread?: boolean,

      @query(#{ explode: true })
      starred?: boolean,

      @query(#{ explode: true })
      attachments?: boolean,

      @doc("Filter to messages whose From address has one of these trust levels. Applied as a SQL predicate over the whole mailbox, so a page comes back full of matches.")
      @query(#{ explode: true })
      senderTrust?: SenderTrust[],

      @doc("Filter to messages with one of these header-derived categories. Applied as a SQL predicate over the whole mailbox, so a page comes back full of matches however rare the category is. `uncategorized` is one of them.")
      @query(#{ explode: true })
      category?: MessageCategory[],

      @doc("Filter on the DKIM signal. `false` matches only mail whose checked signature matches the sender. Mail judged before `signerDomain` was written never matches `false`.")
      @query(#{ explode: true })
      dkimMismatch?: boolean,

      @doc("Include how many messages the query matches, exactly, over the whole mailbox. Opt-in because it is a second read over the entire match set rather than a by-product of the page: ask for it on a deliberate act, never on a keystroke.")
      @query(#{ explode: true })
      count?: boolean,

      @doc("Return matching rows. Default true; set false for a count-only response.")
      @query(#{ explode: true })
      results?: boolean,

      @doc("Page size for the rows returned, capped server-side at 500. It bounds this page and nothing else: `count` is over the whole mailbox and does not move when this does.")
      @query(#{ explode: true })
      limit?: int32,
    ): ThreadSearchResponse | ValidationError | UnauthorizedError;
  }

  // ============================================
  // Outbox Operations
  // ============================================

  @route("/outbox")
  namespace OutboxOperations {
    @doc("Write a mail and keep it as a draft, to send by its id. The app can also send it at once with `sendImmediately`, and a program with a token can't. Sending at once is refused with 400 `mail_sync_off` from an account whose syncedServices leave out Mail, and with 400 `forward_original_missing` for a mail with a `missingOriginalId`.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:send")
    @extension("x-remit-token-refused-with", #{
      sendImmediately: "A mail is made as a draft first, and then sent by its id. Leave out sendImmediately.",
    })
    @commandName("drafts create")
    @toolEffect(ToolEffect.Destroy)
    @post
    op createOutboxMessage(@body input: CreateOutboxMessageInput):
      | OutboxMessageResponse
      | ValidationError
      | NotFoundError
      | ForbiddenError
      | UnauthorizedError;

    @doc("List the drafts of all accounts, and the mail that is waiting, sent or failed.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:read")
    @commandName("drafts list")
    @commandColumns("outboxMessageId", "status", "toAddresses", "subject")
    @get
    op listOutboxMessages(
      @query(#{ explode: true })
      @continuationToken
      continuationToken?: string,
    ): OutboxMessageListResponse | ValidationError | UnauthorizedError;
  }

  @route("/outbox/{outboxMessageId}")
  namespace OutboxDetailOperations {
    @doc("Get one draft, or one mail that is waiting, sent or failed.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:read")
    @commandName("drafts get")
    @get
    op getOutboxMessage(@path outboxMessageId: UUID):
      | OutboxMessageResponse
      | NotFoundError
      | UnauthorizedError;

    @doc("Change a draft. A field that is left out stays as it is, and a recipient field or a subject that is given empty is made empty. With `attachmentIds` the files that are not in it are removed; without it every file stays. `If-Match` with the `updatedAt` that the caller read makes the change conditional: when somebody changed the draft since, it is refused with 412 and nothing is saved.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:send")
    @commandName("drafts update")
    @toolEffect(ToolEffect.Change)
    @patch(#{ implicitOptionality: true })
    op updateOutboxMessage(
      @path outboxMessageId: UUID,
      @body input: UpdateOutboxMessageInput,

      @doc("Change a mail that may already have arrived, which is one with the status `unfiled`. It becomes a draft again, so a send can deliver it twice. Without this a program with a token gets 409 for such a mail. The app can leave it out, because it shows the reason beside the button.")
      @extension("x-remit-token-default", false)
      @query(#{ explode: true })
      mayHaveArrived?: boolean,

      @header("If-Match")
      ifMatch?: string,
    ):
      | OutboxMessageResponse
      | UpdateOutboxMessageConflict
      | PreconditionFailedError
      | NotFoundError
      | ForbiddenError
      | UnauthorizedError;

    @doc("Delete a draft or failed outbox message.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:send")
    @commandName("drafts delete")
    @toolEffect(ToolEffect.Destroy)
    @delete
    op deleteOutboxMessage(@path outboxMessageId: UUID):
      | NoContent
      | NotFoundError
      | ForbiddenError
      | UnauthorizedError;

    @doc("Send a draft, or try a failed one again. A draft on an account whose syncedServices leave out Mail is refused with 400 `mail_sync_off`, and one with a `missingOriginalId` with 400 `forward_original_missing` unless `withoutOriginal` is true. A refused draft stays a draft.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:send")
    @commandName("drafts send")
    @toolEffect(ToolEffect.Destroy)
    @post
    @route("/send")
    op sendOutboxMessage(
      @path outboxMessageId: UUID,

      @doc("Send a forward although its original is not in it, or not all of it. Default: false")
      @query(#{ explode: true })
      withoutOriginal?: boolean,

      @doc("Send a mail again that may already have arrived, which is one with the status `unfiled`. Without this a program with a token gets 409 for such a mail. The app can leave it out, because it shows the reason beside the button.")
      @extension("x-remit-token-default", false)
      @query(#{ explode: true })
      mayHaveArrived?: boolean,
    ):
      | OutboxMessageResponse
      | ValidationError
      | ConflictError
      | NotFoundError
      | ForbiddenError
      | UnauthorizedError;

    @doc("Reserve room on a draft for a file, and get somewhere to put it.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:send")
    @commandName("attachments reserve")
    @toolEffect(ToolEffect.Change)
    @post
    @route("/attachments")
    op mintOutboxAttachment(
      @path outboxMessageId: UUID,
      @body input: MintOutboxAttachmentInput,
    ):
      | MintOutboxAttachmentResponse
      | OutboxAttachmentRejected
      | UnauthorizedError;

    @doc("Copy a file of a received mail to a draft. The same request again gives the same file. A part that is the text of the mail is no file, and gives 404.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:read mail:send")
    @extension("x-remit-tool", "create_message_draft")
    @commandName("attachments from-message")
    @toolEffect(ToolEffect.Change)
    @post
    @route("/attachments/from-message")
    op copyOutboxAttachment(
      @path outboxMessageId: UUID,
      @body input: CopyOutboxAttachmentInput,
    ):
      | OutboxAttachmentResponse
      | OutboxAttachmentRejected
      | CopyOutboxAttachmentConflict
      | NotFoundError
      | UnprocessableEntityError
      | ForbiddenError
      | UnauthorizedError;
  }

  @route("/outbox/{outboxMessageId}/attachments/{outboxAttachmentId}")
  namespace OutboxAttachmentOperations {
    @doc("Renew a pending file reservation and upload URL using its stored metadata.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:send")
    @notTool("Only the app in a browser keeps an upload open long enough to renew it.")
    @post
    @route("/renew")
    op renewOutboxAttachment(
      @path outboxMessageId: UUID,
      @path outboxAttachmentId: UUID,
    ):
      | MintOutboxAttachmentResponse
      | OutboxAttachmentRejected
      | ConflictError
      | NotFoundError
      | ForbiddenError
      | UnauthorizedError;

    @doc("Confirm that the file for an attachment is uploaded, by checking what storage holds.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:send")
    @commandName("attachments complete")
    @toolEffect(ToolEffect.Change)
    @post
    @route("/complete")
    op completeOutboxAttachment(
      @path outboxMessageId: UUID,
      @path outboxAttachmentId: UUID,
    ): OutboxAttachmentResponse | OutboxAttachmentRejected | UnauthorizedError;
  }

  // ============================================
  // Address Search Operations
  // ============================================

  @route("/addresses")
  namespace AddressOperations {
    @doc("Search the known senders and recipients by name or address.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:read")
    @commandName("senders search")
    @commandColumns("addressId", "normalizedEmail", "displayName")
    @get
    @route("/search")
    op searchAddresses(
      @query(#{ explode: true }) q: string,
      @query(#{ explode: true }) limit?: int32,

      @doc("Only addresses whose flag of this name is set to `value: true`")
      @query(#{ explode: true })
      flag?: AddressTrustFlag,
    ): ResultList<AddressResponse> | UnauthorizedError;
  }

  @route("/addresses/{addressId}")
  namespace AddressDetailOperations {
    @doc("Choose what happens with a sender, such as VIP, muted, blocked, trusted or another category. Pass `flags` to set flags and `clearFlags: [\"<name>\"]` to remove them. Other flags are untouched.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:actions")
    @commandName("senders update")
    @toolEffect(ToolEffect.Change)
    @patch(#{ implicitOptionality: true })
    op updateAddress(@path addressId: UUID, @body input: UpdateAddressInput):
      | AddressResponse
      | NotFoundError
      | ForbiddenError
      | UnauthorizedError;
  }

  // ============================================
  // Message Operations
  // ============================================

  @route("/messages/{messageId}")
  namespace MessageOperations {
    @doc("Get one message, with its headers, flags, labels, text and the parts it is made of. Marks nothing as read.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:read")
    @toolName("get_message")
    @commandName("messages get")
    @get
    op describeMessage(
      @path messageId: UUID,

      @doc("With `false` the answer has no `body`, and a mail that isn't here in full yet isn't fetched from the mail server. `bodyParts` can be empty then. For who only needs to know what a mail is and where.")
      @query(#{ explode: true })
      body?: boolean,
    ):
      | DescribeMessageResponse
      | MessageNotFoundError
      | MessagePlacementConflict
      | UnprocessableEntityError
      | UnauthorizedError;

    @doc("Get the raw RFC822/MIME source of a message (headers and body) for inspection.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:read")
    @commandName("messages raw")
    @get
    @route("/raw")
    op getRawMessage(@path messageId: UUID):
      | RawMessageResponse
      | MessageNotFoundError
      | MessagePlacementConflict
      | UnauthorizedError;

    @doc("Get the whole text of a message, for reading it outside a browser. A message with only HTML answers with the text made from it. Marks nothing as read. 422 when the text can never be read.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:read")
    @extension("x-remit-tool", "get_message")
    @commandName("messages text")
    @get
    @route("/text")
    op getMessageText(@path messageId: UUID):
      | MessageTextResponse
      | MessageNotFoundError
      | MessageTextConflict
      | UnprocessableEntityError
      | UnauthorizedError;

    @doc("Mark one message read or unread, and star or unstar it.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:actions")
    @commandName("messages mark")
    @toolEffect(ToolEffect.Change)
    @patch(#{ implicitOptionality: true })
    @route("/flags")
    op updateMessageFlags(
      @path messageId: UUID,
      @body input: UpdateFlagsInput,
    ):
      | {
          messageId: UUID;
          isRead: boolean;
          isStarred: boolean;
        }
      | NotFoundError
      | ForbiddenError
      | UnauthorizedError;

    @doc("Make a draft that answers a message or forwards it, with the recipients, subject, thread, signature of the sending account and quoted original filled in. Never sends: send the draft by its id. A forward takes the files and pictures of the original along, and `attachmentsLeftBehind` says what could not come. When a forward fails halfway, its draft stays with a `missingOriginalId`, so it cannot be sent by accident.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:read mail:send")
    @commandName("drafts from-message")
    @toolEffect(ToolEffect.Change)
    @post
    @route("/draft")
    op createMessageDraft(
      @path messageId: UUID,
      @body input: CreateMessageDraftInput,
    ):
      | MessageDraftResponse
      | ValidationError
      | MessageNotFoundError
      | CreateMessageDraftConflict
      | UnprocessableEntityError
      | ForbiddenError
      | UnauthorizedError;
  }

  @route("/accounts/{accountId}/messages")
  namespace AccountMessageOperations {
    @doc("Check up to 10 messages again for spam and for their category, and answer once they are done. The category classifier and the spam service judge them (RFC 041). Sets a category only on mail that is still uncategorized, and never labels a message the owner marked Not spam. Writes verdicts and labels; with `move` it also applies placement. The call succeeds when some messages fail: each lands in `successful` or `failed`.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:rules")
    @commandName("spam check")
    @toolEffect(ToolEffect.Change)
    @post
    @route("/rescan")
    op rescanMessages(@path accountId: UUID, @body input: RescanInput):
      | RescanResult
      | ValidationError
      | NotFoundError
      | ForbiddenError
      | UnauthorizedError;
  }

  @route("/messages")
  namespace MessageBulkOperations {
    @doc("Mark messages read or unread, and star or unstar them.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:actions")
    @commandName("mark")
    @toolEffect(ToolEffect.Change)
    @post
    @route("/flags")
    op updateFlags(@body input: BulkUpdateFlagsInput):
      | MessageBulkOperationResult
      | NotFoundError
      | ForbiddenError
      | UnauthorizedError;

    @doc("Move messages to Trash, or erase them when `permanent` is true.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:actions")
    @extension("x-remit-tool", "trash_messages erase_messages")
    @commandName("messages delete")
    @toolEffect(ToolEffect.Destroy)
    @post
    @route("/delete")
    op deleteMessages(
      @body input: DeleteMessagesInput,

      @doc("The number of messages to erase, as the user saw it in the question. Only read with `permanent`. When the request has another number of messages, nothing is erased and the answer is 400. With it only messages that are in Trash are erased, and the others count in `failureCount`. A program with a token has to send it with `permanent`, or the answer is 400. `remit` fills it in when it asks a person, and a script gives it itself.")
      @extension("x-remit-token-required-with", "permanent")
      @minValue(0)
      @query(#{ explode: true })
      confirmation?: int32,
    ):
      | MessageBulkOperationResult
      | ValidationError
      | DeleteMessagesConflict
      | NotFoundError
      | ForbiddenError
      | UnauthorizedError;

    @doc("Move messages to another folder. Answers once the moves are recorded; the mail server confirms them later.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:rules")
    @extension("x-remit-tool", "move_messages undo_move")
    @commandName("messages move")
    @toolEffect(ToolEffect.Change)
    @post
    @route("/move")
    op moveMessages(@body input: MoveMessagesInput):
      | MessageBulkOperationResult
      | MessagePlacementConflict
      | MailboxNotSettled
      | NotFoundError
      | ForbiddenError
      | UnauthorizedError;

    @doc("Copy messages to a destination mailbox.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:rules")
    @notTool("No screen offers copying mail.")
    @post
    @route("/copy")
    op copyMessages(@body input: CopyMessagesInput):
      | MessageBulkOperationResult
      | MessagePlacementConflict
      | MailboxNotSettled
      | NotFoundError
      | ForbiddenError
      | UnauthorizedError;

    @doc("Put a label on messages, or take it off. This is the manual \"just these\" scope (RFC 034 recap, issue #26). `appliedByFilterId` stays absent on the resulting `MessageLabel` rows; that provenance is reserved for filter/organize applies.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:actions")
    @commandName("label")
    @toolEffect(ToolEffect.Change)
    @post
    @route("/labels")
    op updateMessageLabels(@body input: UpdateMessageLabelsInput):
      | MessageBulkOperationResult
      | NotFoundError
      | ForbiddenError
      | UnauthorizedError;

    @doc("Report messages as spam: block the sender and move each message to the account's Junk folder. The block is `Address.flags.blocked`. Skips the block (but still moves the message) when the sender is the account's own address. One call replaces composing the old separate `Block` and `Mark spam` actions — a single user intent, a single failure story. The sender block is written first and does not wait on the move; a failed move never rolls it back. Idempotent under a repeated call.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:actions")
    @commandName("spam report")
    @toolEffect(ToolEffect.Change)
    @post
    @route("/report-spam")
    op reportSpam(@body input: BulkMessageInput):
      | SpamReportBulkResult
      | NotFoundError
      | ForbiddenError
      | UnauthorizedError;

    @doc("Undo a spam report: unblock the sender and move each message back to the folder it came from. It clears the sender's `blocked` flag (never promotes to trusted/wellknown) and reads the folder from `Message.originalMailboxId`. A message in Junk with no `spamReport` and no `originalMailboxId` is Remit's own Junk verdict: it moves to the Inbox and the sender gets `neverSpam`. A message whose move is still in flight waits for it to settle, then fails with \"has not settled yet\". Idempotent under a repeated call. Each message is processed independently and concurrently, so the request's total wait is bounded by one message's settle timeout rather than accumulating across the batch.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:actions")
    @commandName("spam undo")
    @toolEffect(ToolEffect.Change)
    @post
    @route("/not-spam")
    op notSpam(@body input: BulkMessageInput):
      | SpamReportBulkResult
      | NotFoundError
      | ForbiddenError
      | UnauthorizedError;
  }

  // ============================================
  // Calendar Suggestion Operations (issue #1033 stage 0.3)
  // ============================================

  @route("/calendar-suggestions")
  namespace CalendarSuggestionOperations {
    @doc("List the caller's suggestions in one state, newest first. `Pending` is the set that is waiting on a person and the one a client normally asks for.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "calendar")
    @toolDescription("List the events suggested from your mail in one state, newest first. Pending ones wait for your answer. Pass the returned continuationToken for the next page.")
    @commandName("suggestions list")
    @commandColumns("suggestionId", "dtStart", "summary")
    @get
    op listCalendarSuggestions(
      @query(#{ explode: true }) state: CalendarSuggestionState,

      @query(#{ explode: true })
      @continuationToken
      continuationToken?: string,
    ):
      | ResultList<CalendarSuggestionResponse>
      | ValidationError
      | UnauthorizedError;
  }

  @route("/messages/{messageId}/calendar-suggestions")
  namespace MessageCalendarSuggestionOperations {
    @doc("List every suggestion read out of one message, in whatever state each has reached — a superseded revision included, so the card can say which revision replaced it.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "calendar")
    @toolDescription("List every calendar suggestion found in one message, whatever its state.")
    @commandName("suggestions for-message")
    @commandColumns("suggestionId", "state", "dtStart", "summary")
    @get
    op listMessageCalendarSuggestions(@path messageId: UUID):
      | ResultList<CalendarSuggestionResponse>
      | ValidationError
      | UnauthorizedError;
  }

  @route("/calendar-suggestions/{suggestionId}")
  namespace CalendarSuggestionActionOperations {
    @doc("""
      Add the suggested event to a calendar. One transaction: a VCALENDAR is
      built from the invitation's own bytes, keeping its UID and SEQUENCE and
      marking the user `ATTENDEE;PARTSTAT=ACCEPTED`, and written through the
      same service function every other calendar write goes through — so a web
      edit and a native edit of that event cannot diverge. Accepting a `Cancel`
      suggestion writes `STATUS:CANCELLED` on the resource the same way.
      
      `answer: Tentative` writes the same resource with `PARTSTAT=TENTATIVE`
      and moves the suggestion to `Tentative` instead of `Accepted`.
      
      No reply is sent to the organizer. This endpoint sends no mail at all,
      and the card says so.
      
      Idempotent: accepting an already-accepted suggestion rewrites the same
      resource and returns the same suggestion, because both the resource id
      and the suggestion id are derived rather than minted.
      
      400 when the suggestion is not one that can be accepted — already
      answered otherwise, dismissed or superseded — when a `Cancel` suggestion
      is answered `Tentative`, or when its iCalendar will not parse.
      
      409 `change_open` when the answer has to wait for an open change of the
      event in a connected calendar.
      """)
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "calendar")
    @toolDescription("Accept or tentatively accept a calendar suggestion: it adds the event to a calendar, or marks it cancelled when the suggestion is a cancellation. Sends no mail to the organizer.")
    @commandName("suggestions accept")
    @toolEffect(ToolEffect.Change)
    @post
    @route("/accept")
    op acceptCalendarSuggestion(
      @path suggestionId: UUID,
      @body input: AcceptCalendarSuggestionInput,
    ):
      | CalendarSuggestionResponse
      | ValidationError
      | NotFoundError
      | ConflictError
      | UnauthorizedError;

    @doc("Say no to a suggested event. Writes no calendar object and sends no reply to the organizer. Idempotent; 400 when the suggestion was already accepted, since a resource exists and declining would not remove it, and 409 `change_open` when the answer has to wait for an open change of the event in a connected calendar.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "calendar")
    @toolDescription("Decline a calendar suggestion. Sends no mail to the organizer. Refused once it was accepted; reopen_calendar_suggestion takes that back.")
    @commandName("suggestions decline")
    @toolEffect(ToolEffect.Change)
    @post
    @route("/decline")
    op declineCalendarSuggestion(@path suggestionId: UUID):
      | CalendarSuggestionResponse
      | ValidationError
      | NotFoundError
      | ConflictError
      | UnauthorizedError;

    @doc("Put a suggested event aside without an answer. Writes no calendar object. With `muteSender`, also writes a standing `Filter` rule on the message's sender so their invitations stop being offered. Idempotent; 400 when the suggestion was already accepted.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "calendar")
    @toolDescription("Dismiss a calendar suggestion without an answer, and optionally mute its sender. Refused once it was accepted; reopen_calendar_suggestion takes that back.")
    @commandName("suggestions dismiss")
    @toolEffect(ToolEffect.Change)
    @post
    @route("/dismiss")
    op dismissCalendarSuggestion(
      @path suggestionId: UUID,
      @body input: DismissCalendarSuggestionInput,
    ):
      | CalendarSuggestionResponse
      | ValidationError
      | NotFoundError
      | UnauthorizedError;

    @doc("""
      Take the answer to a suggested event back, and remove the event it added. An accepted, tentative, declined or dismissed
      suggestion returns to `Pending`, so the card asks again. One
      transaction: the suggestion is settled `Pending` with
      `acceptedCalendarObjectId: ""`, and the calendar object an accept or a
      maybe wrote is removed with its occurrences and every remainder a
      this-and-following edit split off it in that calendar, unless another
      suggestion is still answered into that object; then the object stays with
      that answer. A sender rule written by
      `dismiss{muteSender}` stays; it is a rule of its own, edited where rules
      are.
      
      No mail is sent. Idempotent: a `Pending` suggestion is returned as it is.
      
      400 when the suggestion is `Superseded`, which a later revision retired,
      a `Cancel`, whose answer rewrote an event it cannot restore, or its
      `answerOvertakenBy` is `Cancellation`, because a cancellation is terminal.
      
      409 `change_open` when taking the answer back has to wait for an open
      change of the event in a connected calendar.
      """)
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "calendar")
    @toolDescription("Return an answered or dismissed suggestion to pending, deleting the calendar event written by an accept when no other answer still uses it.")
    @commandName("suggestions reopen")
    @toolEffect(ToolEffect.Destroy)
    @post
    @route("/reopen")
    op reopenCalendarSuggestion(@path suggestionId: UUID):
      | CalendarSuggestionResponse
      | ValidationError
      | NotFoundError
      | ConflictError
      | UnauthorizedError;
  }
}
