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
    @doc("Request full erasure of the current user's account and all associated data. Calendar changes that have not reached the provider are erased with it, and nothing changes at the provider. Asking again while the erasure runs is fine.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "account")
    @notTool("Deleting yourself proves who you are, so it stays on the screen.")
    @delete
    op deleteMe(
      @doc("The `confirmation` of the `listMyOpenChanges` answer the user agreed to. It stands for exactly those calendar changes, which are erased for good. While any mail account of the user has open changes, a request without it, or with one for other changes, removes nothing and gets 409 `open_changes`. Without open changes it can be left out.")
      @query(#{ explode: true })
      changesConfirmation?: string,

      @body body: DeleteMeInput,
    ):
      | DeleteAccountConfigResponse
      | ValidationError
      | OpenChangesConflict
      | UnauthorizedError;

    @doc("List the calendar changes of all mail accounts of the current user that may not have reached the provider, also those in a calendar that is turned off. They are erased for good when the user deletes themselves. Ask the user with this list, then hand its `confirmation` to `deleteMe`. Changes nothing.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "calendar")
    @notTool("It belongs to deleting yourself, which stays on the screen.")
    @get
    @route("/open-changes")
    op listMyOpenChanges(): AccountOpenChangesResponse | UnauthorizedError;

    @doc("List senders you often have mail with who aren't VIP yet, at most 10. The ones with the most mail and answers come first (`replyCount` + `inboundCount`), and then the ones who wrote last (`lastInboundAt`).")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:read")
    @toolDescription("List frequent correspondents that are not yet VIPs.")
    @commandName("senders suggestions")
    @commandColumns("addressId", "normalizedEmail", "displayName")
    @get
    @route("/vip-suggestions")
    op listVipSuggestions(): VipSuggestionsResponse | UnauthorizedError;

    @doc("Ask the server for a copy of all your mail, as a ZIP file with an .eml file for each mail. It answers at once with an `exportId`, and makes the copy after that. The status of the export (`getExport`) says when it is ready and where to download it.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "account")
    @toolDescription("Ask for a copy of all mail as a ZIP of .eml files. Returns an exportId; pass it to get_export for the download link.")
    @commandName("export start")
    @toolEffect(ToolEffect.Change)
    @post
    @route("/export")
    op createExport(): CreateExportResponse | UnauthorizedError;

    @doc("Show whether a copy of all your mail is ready, and where to download it. When `state` is `Ready`, `downloadUrl` is the address of the ZIP file, and `missingMailCount` says how many mails aren't in it. On some servers that address stops working after a while or opens only where you are signed in; ask again for a current one.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:read")
    @toolDescription("Get the state of a copy of all mail that create_export asked for. When state is Ready, downloadUrl is where this server offers the ZIP. Give it to the user, and tell them when missingMailCount is above 0: that many mails are not in the ZIP, and about-this-copy.txt in it lists them. Depending on the server, the link may stop working after a while or open only where the user is signed in; call again for a current one. While state is Pending or Processing, call again later.")
    @commandName("export status")
    @get
    @route("/export/{exportId}")
    op getExport(
      @doc("The exportId that asking for the export returned.")
      @path
      exportId: string,
    ): AccountExportRequestResponse | NotFoundError | UnauthorizedError;

    @doc("List the mail that could not be read from the mail server, and the warnings about fetching mail, for all accounts together. The whole list comes at once.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:read")
    @toolDescription("List messages and warnings the sync path could not process.")
    @commandName("warnings")
    @get
    @route("/quarantine")
    op listQuarantine(): QuarantineListResponse | UnauthorizedError;
  }

  // ============================================
  // Connected App Operations
  // ============================================

  @route("/connected-apps")
  namespace ConnectedAppOperations {
    @doc("List the apps connected to your mail, with what each may do. 404 on a server that has no connector.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "account")
    @notTool("One connected app must not see the others, so the list stays on the screen.")
    @get
    op listConnectedApps():
      | ConnectedAppListResponse
      | NotFoundError
      | UnauthorizedError;

    @doc("Disconnect an app from your mail. Its next call is refused. An app that is already gone counts as disconnected. 404 only on a server that has no connector.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "account")
    @notTool("One connected app must not sign out the others, so it stays on the screen.")
    @delete
    @route("/{clientId}")
    op disconnectApp(
      @doc("The `clientId` of the app in the list.")
      @path
      clientId: string,
    ): NoContent | NotFoundError | UnauthorizedError;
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

    @doc("Export your settings as one JSON document, to keep or to load into another remit. It has no passwords and no sign-ins: the fields for those are not there at all. `schemaVersion` says which version of the published JSON Schema describes the document (`reader-config.v<N>.schema.json`).")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "account")
    @toolDescription("Export your configuration without credentials.")
    @commandName("config export")
    @get
    @route("/export")
    op exportConfig(): ConfigExportResponse | UnauthorizedError;

    @doc("""
      Load exported settings, or only check them. With `mode` `validate`, the default, nothing is written and you get the same report as from loading them. With `apply` they are written, once the whole document is found good. When a write fails after that, the rest is left out, and the report says exactly what was written.

      When there are already accounts, labels, filters or choices about senders, the document is refused (409 `config_not_empty`), unless `onExisting` is `merge`.

      The document has no passwords and no sign-ins. So a new account starts inactive, until you give its password (`connectionState` is `credentials_missing`) or sign in again (`reauth_required`). An account that is already here waits for its password too when the document gives it another mail server, or another login for sending or none any more. Its mail stays. A separate password for sending stays while the server and the login for sending are the same. A sign-in with a provider that is already here stays too, unless the mail of the account gets another way to sign in. An app password that is here stays when the document has a sign-in that nobody can do here.

      An account of a provider that nobody can sign in with here is loaded all the same, with the warning `sign_in_not_offered`. A document that gives another mail server to an account that signs in with a provider is refused.
      """)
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

    @doc("""
      Rename a folder, or clear a rename or delete of it that failed. `fullPath` is the new path of the folder, and the folders inside it move along. The folder keeps its old path until the mail server confirms the new one. With the path it already has nothing is renamed, and a rename or delete that failed is cleared. Without `fullPath` you can mute the folder or change the name that remit shows for it, and the mail server is left alone.

      Refused (400) to and from INBOX, for a name that is kept for a system folder, and for a name that another folder already has. Refused (409) while the folder or one inside it is still being changed.
      """)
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

    @doc("""
      Delete a folder, and with `permanent` erase the mail in it for good. The folder stays in the list, marked as being deleted, until the mail server confirms it. Without `permanent` the folder is deleted only while the mail server holds no mail in it. Otherwise it stays, marked as failed, and says how much mail it holds.

      Refused (400) for INBOX, for a folder with folders inside it, and for a folder that a filter uses or that has a role, such as Sent or Trash. The message says which. Refused (409) while the folder is still being changed.
      """)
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
      permanent?: boolean = false,

      @doc("The number of messages in the folder, as the user saw it in the question. When the mail server holds another number, the folder stays, marked as failed, and nothing is erased. Without `permanent` only an empty folder goes, so it is 0. A program with a token has to send it, or the answer is 400. `remit` fills it in itself.")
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
    @doc("Choose which folder is Trash, Sent, Junk and so on, or clear the choice. A role has one folder, so a new choice replaces the one before it. Answers with the account and its `folderAppointments`.")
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
    @doc("List your filters, whichever account they act on. Reading the list turns off a temporary filter whose time has passed.")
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
    @doc("List your labels, each with its folder in every account and the number of filters that use it. Labels belong to all accounts together.")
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

    @doc("Create a label. It works in all your accounts, not only in the one that you give here.")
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
    @doc("Move or label every message that matches, once, at most 500 in one call. It makes no filter, so new mail is left alone. It answers at once with an `organizeJobId`, and does the work after that. The status of the job (`getOrganizeJob`) gives its `state` and its counts, how many messages are left in `remainingCount`, and the `nextPosition` to go on from in a next call.")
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

    @doc("List the messages that the same input would move or label, and change nothing. It lists at most 500, and always starts at the first match, also with a `startPosition`. A saved filter can't be previewed: with a `filterId` it is refused (400).")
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
    @doc("Show how far a job that moves or labels mail is. It says how many messages matched, how many were changed and how many failed, how many still match after these, and the `nextPosition` to go on from. The job is done when `state` is `Complete` or `Failed`.")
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
    @doc("List your calendars. When you have none yet a first one is made, so the list is never empty.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "calendar")
    @toolDescription("List your calendars. One with componentSet VtodoOnly holds tasks, the others hold events.")
    @commandName("calendars list")
    @commandColumns("calendarId", "displayName", "source")
    @get
    op listCalendars(): CalendarListResponse | UnauthorizedError;

    @doc("Create a calendar, or subscribe to one with `subscriptionUrl`. Refused (400) when `urlSegment` is empty or another of your calendars has it. A calendar to subscribe to is read first. It is refused when that fails (400 `subscription_unreachable`, with the reason in `details.reason` and without the address), and when it is larger than this server takes (400 `subscription_too_large`, with the most it takes in `details.maxMegabytes`).")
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

    @doc("Read your subscribed calendars again, to get what changed in them. It answers before they are read, so the events that are here can show at once. A calendar with `subscriptionEnabled` off is not read.")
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

    @doc("Change a calendar. `subscriptionEnabled` is only for a calendar that you subscribed to or that is connected to a provider, and is refused for any other (400 `not_subscribed`). Turning it off removes nothing: the calendar is just not read again. A connected calendar keeps the time zone of its provider, so another `timezone` is refused for it (400 `connected_calendar`).")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "calendar")
    @toolDescription("Change a calendar. A field you leave out stays as it is. subscriptionEnabled is only for a calendar that comes from somewhere else: false stops reading it again and removes nothing. A connected calendar keeps the timezone it has, and another one is refused.")
    @commandName("calendars update")
    @toolEffect(ToolEffect.Change)
    @patch(#{ implicitOptionality: true })
    op updateCalendar(
      @path calendarId: UUID,
      @body input: UpdateCalendarInput,
    ): CalendarResponse | ValidationError | NotFoundError | UnauthorizedError;

    @doc("Delete a calendar and every event or task in it. Refused for your default calendar (400), and for a connected one (400 `connected_calendar`), which you can turn off instead.")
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

    @doc("Show whether a calendar has a secret address, which other calendar programs can subscribe to. 404 when it has none. The address itself is not in the answer: only making it gives it.")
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
      Make a secret address for a calendar, or replace the one it has. Other calendar programs can subscribe to it. The answer has the token of the address, `/feeds/calendar/{feedToken}.ics`, and no other answer gives it again, so keep it.

      A calendar has one secret address. Making another one stops the old one, so a program that subscribed to that one no longer gets the calendar.

      Refused for a connected calendar (400 `connected_calendar`).
      """)
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "calendar")
    @toolDescription("Make a feed address for a calendar and return its secret token, or replace the one it has: the old address stops working. The token is returned this once. Refused for a connected calendar.")
    @toolIdempotent(false)
    @commandName("calendars feed create")
    @toolEffect(ToolEffect.Destroy)
    @put
    @route("/feed")
    op putCalendarFeed(@path calendarId: UUID):
      | CalendarFeedResponse
      | ValidationError
      | NotFoundError
      | UnauthorizedError;

    @doc("Take back the secret address of a calendar. Every calendar program that subscribed to it stops getting the calendar. 404 when the calendar has no such address.")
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
      List the events between two moments, with every occurrence of a repeating event. Each occurrence has the ids that changing or deleting it needs. Refused (400) when `from` or `to` is not an ISO 8601 date-time with a zone offset, when `to` is not after `from`, or when they are more than a year apart.

      Events of a subscribed calendar can be old. `calendars refresh` reads them again.
      """)
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "calendar")
    @toolDescription("List the events in a time window of at most a year, with every occurrence of a repeating event. Each occurrence has the calendarObjectId, calendarId, recurrenceId and etag that the other event tools take. Events of a subscribed calendar can be old. `refresh_calendars` reads them again.")
    @commandName("events list")
    @commandColumns("calendarObjectId", "start", "end", "summary")
    @get
    op listCalendarEvents(
      @doc("List from this moment on, an ISO 8601 date-time with a zone offset such as `2026-12-24T00:00:00+01:00`.")
      @query(#{ explode: true })
      from: string,

      @doc("List up to this moment, which is itself not in the list. In the same form as `from`.")
      @query(#{ explode: true })
      to: string,

      @doc("Only events of this calendar. Give it once for each calendar. Without it, those of all your calendars.")
      @query(#{ explode: true })
      calendarId?: UUID[],

      @doc("Only this event, with each of its occurrences. The list is empty when none of the calendars you ask for has it.")
      @query(#{ explode: true })
      calendarObjectId?: UUID,
    ):
      | CalendarEventListResponse
      | ValidationError
      | NotFoundError
      | UnauthorizedError;

    @doc("Create an event, and mail an invitation to its guests. A program with a token makes the event first, and adds the guests with an update. Refused (400 `read_only_calendar`) for a calendar you can only read, such as a subscribed one, and for a connected calendar that is turned off. Refused (400 `series_has_changed_dates`) when you save again with the same `eventId` after a change with the `scope` `Following`. Change the event with `updateCalendarEvent` then.")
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
      | ConflictError
      | UnauthorizedError;
  }

  @route("/calendar-events/{calendarObjectId}")
  namespace CalendarEventDetailOperations {
    @doc("Show one event, with its guests, its iCalendar text and its `etag`, which a change of the event takes.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "calendar")
    @commandName("events get")
    @get
    op getCalendarEvent(
      @path calendarObjectId: UUID,

      @doc("The calendar that the event is in. Without it the event is looked for in all your calendars.")
      @query(#{ explode: true })
      calendarId?: UUID,
    ):
      | CalendarEventResponse
      | ValidationError
      | NotFoundError
      | UnauthorizedError;

    @doc("""
      Change an event, and mail the change to its guests, or your answer to its organizer. In a repeating event, `scope` says what changes: `All` the whole series, `This` one occurrence, and `Following` that occurrence and every later one, which then become an event of their own.

      `This` and `Following` need the `recurrenceId` of the occurrence. Refused (400) for a `recurrenceId` that the series doesn't have, and for `This` or `Following` in an event that doesn't repeat.

      `If-Match` takes the `etag` of the event you read. When somebody changed the event since, nothing is saved (412). A program with a token always gives it.

      A change that says what the event has already mails no guest again. It only queues the mails about the event that were never sent.

      In a connected calendar `change.state` is `Pending` until the provider has the change. When the change can't be put on its way, nothing is saved and the answer is 500, so you can send the same request again. That also holds for a new event and for a delete. A change that has to wait for another open change of the event is refused (409 `change_open`), and so is `Following` (400 `scope_not_supported`), and any change in a calendar that you can only read or that is turned off (400 `read_only_calendar`).

      In an event with `organizedElsewhere`, a change of the title, description, place, time, repeat rule or guests is refused (400 `not_organizer`). Your own answer goes through.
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

      @doc("The calendar that the event is in")
      @query(#{ explode: true })
      calendarId: UUID,

      @doc("What changes in a repeating event. Defaults to `All`.")
      @query(#{ explode: true })
      scope?: RecurrenceScope,

      @doc("The occurrence to change in a repeating event: the `recurrenceId` that the list of events gives, an ISO 8601 date-time in UTC. Needed for `This` and `Following`. With `All` you can leave it out. Give it when a new start or end is that of this occurrence: the whole series then moves by as much.")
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
      Delete an event, and mail its guests that it is cancelled. In a repeating event, `scope` says what goes: `All` the whole series, `This` one occurrence, and `Following` that occurrence and every later one.

      `This` and `Following` need the `recurrenceId` of an occurrence that the series has, and are refused (400) for an event that doesn't repeat. `If-Match` takes the `etag` of the event you read, and when somebody changed the event since, nothing is deleted (412).

      Refused (400 `read_only_calendar`) for a calendar you can only read, such as a subscribed one, and for a connected calendar that is turned off. In a connected calendar a delete that has to wait for another open change of the event is refused (409 `change_open`). Deleting the whole event never waits.

      In an event with `organizedElsewhere`, `Following` is refused (400 `not_organizer`). `This` and `All` go through.

      Answers with the cancellations that go out, in `sends`: one for each guest when you organize the event, and none otherwise.

      When the event is gone already and some of its cancellations were never sent, those go out now, and `sends` has them. Otherwise the answer is 404.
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

      @doc("The calendar that the event is in")
      @query(#{ explode: true })
      calendarId: UUID,

      @doc("What to delete of a repeating event. Defaults to `All`.")
      @query(#{ explode: true })
      scope?: RecurrenceScope,

      @doc("The occurrence to delete from, in a repeating event: the `recurrenceId` that the list of events gives. Needed for `This` and `Following`.")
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
    @doc("List every change in a connected calendar that waits for your answer. A change that only waits for the provider is on its event.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "calendar")
    @commandName("events changes list")
    @get
    op listOpenCalendarChanges(): OpenCalendarChangeList | UnauthorizedError;
  }

  @route("/calendar-events/{calendarObjectId}/change")
  namespace CalendarEventChangeOperations {
    @doc("Answer a change in a connected calendar that waits for you. `Mine` sends your version again, and `Theirs` drops it for the one of the provider. The answer is empty (204) when no event is left. Refused (409 `change_replaced`) when the open change of the event is no longer the one in `changeId`. `Mine` is refused (400 `series_has_changed_dates`) for a deleted series with dates that were changed on their own. The change then keeps waiting.")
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
    @doc("List when you are busy between two moments, over all your calendars together. The moments have the same limits as for the list of events (400). Events of a subscribed calendar can be old. `calendars refresh` reads them again.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "calendar")
    @extension("x-remit-app-only", #["events"])
    @toolDescription("List when you are busy in a time window of at most a year, over all your calendars together. Events of a subscribed calendar can be old. `refresh_calendars` reads them again.")
    @commandName("events busy")
    @commandColumns("start", "end")
    @get
    op listCalendarFreeBusy(
      @doc("List from this moment on, an ISO 8601 date-time with a zone offset such as `2026-12-24T00:00:00+01:00`.")
      @query(#{ explode: true })
      from: string,

      @doc("List up to this moment, which is itself not in the list. In the same form as `from`.")
      @query(#{ explode: true })
      to: string,
    ): CalendarFreeBusyResponse | ValidationError | UnauthorizedError;
  }

  @route("/settings")
  namespace UserSettingsOperations {
    @doc("Show your settings, with those for classification and spam.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "account")
    @toolDescription("Read your settings, including classification and spam settings.")
    @commandName("settings get")
    @get
    op getUserSettings():
      | UserSettingsResponse
      | NotFoundError
      | UnauthorizedError;

    @doc("Change your settings. Answers with every setting as it now stands.")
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

    @doc("Delete the saved classification provider, the service that sorts your mail into categories, with its key and all its settings. Classification is then off. Answers with every setting as it now stands.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "account")
    @commandName("settings clear-classification")
    @toolEffect(ToolEffect.Destroy)
    @delete
    @route("/classification-provider")
    op clearClassificationProvider(): UserSettingsResponse | UnauthorizedError;

    @doc("Connect OpenRouter as your classification provider, with the code of a sign-in there. Turns classification on. Answers with every setting as it now stands. Refused with 400 `open_router_refused` when OpenRouter doesn't accept the code, and with 400 `open_router_unreachable` when it gives no key. After a refusal nothing has changed.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "account")
    @notTool("Signing in at OpenRouter proves who you are, so it stays on the screen.")
    @post
    @route("/classification-provider/openrouter")
    op connectOpenRouter(@body input: ConnectOpenRouterInput):
      | UserSettingsResponse
      | ValidationError
      | UnauthorizedError;

    @doc("Try a classification provider on one built-in sample message, and show the label it gives or what went wrong. The provider doesn't have to be saved. An empty key uses the key saved for the same base URL. Nothing is saved, and the try doesn't count toward a daily limit.")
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
    @doc("Count what the classifier and the spam service decided about your mail since a moment, and how often you corrected them. Refused (400) when `since` is not an ISO 8601 date-time with a zone offset.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:read")
    @toolName("classifier_stats")
    @commandName("spam stats")
    @get
    op getClassificationStats(
      @doc("Count mail that arrived from this moment on, an ISO 8601 date-time with a zone offset such as `2026-12-24T00:00:00+01:00`.")
      @query(#{ explode: true })
      since: string,
    ): ClassifierStats | ValidationError | UnauthorizedError;
  }

  @route("/calendar-tasks")
  namespace CalendarTaskOperations {
    @doc("List the tasks that are due between two moments, over all your task calendars, in the order they are due. The moments have the same limits as for the list of events (400).")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "calendar")
    @toolDescription("List the tasks due in a time window of at most a year, over all your task calendars, in the order they are due.")
    @commandName("tasks list")
    @commandColumns("calendarTaskId", "due", "summary")
    @get
    op listCalendarTasks(
      @doc("List from this moment on, an ISO 8601 date-time with a zone offset such as `2026-12-24T00:00:00+01:00`.")
      @query(#{ explode: true })
      from: string,

      @doc("List up to this moment, which is itself not in the list. In the same form as `from`.")
      @query(#{ explode: true })
      to: string,

      @doc("Only tasks of this calendar. Give it once for each calendar. Without it, those of all your task calendars.")
      @query(#{ explode: true })
      calendarId?: UUID[],
    ):
      | CalendarTaskListResponse
      | ValidationError
      | NotFoundError
      | UnauthorizedError;

    @doc("Create a task. Refused (400 `not_a_task_calendar`) when `calendarId` is a calendar for events.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "calendar")
    @commandName("tasks create")
    @toolEffect(ToolEffect.Change)
    @post
    op createCalendarTask(@body input: CreateCalendarTaskInput):
      | CalendarTaskResponse
      | ValidationError
      | NotFoundError
      | ConflictError
      | UnauthorizedError;
  }

  @route("/calendar-tasks/{calendarTaskId}")
  namespace CalendarTaskDetailOperations {
    @doc("Show one task, with its iCalendar text and its `etag`, which a change of the task takes.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "calendar")
    @commandName("tasks get")
    @get
    op getCalendarTask(
      @path calendarTaskId: UUID,

      @doc("The calendar that the task is in. Without it the task is looked for in all your task calendars.")
      @query(#{ explode: true })
      calendarId?: UUID,
    ): CalendarTaskResponse | NotFoundError | UnauthorizedError;

    @doc("Change a task. `If-Match` takes the `etag` of the task you read, and when the task changed since, nothing is saved (412). When other changes of the task land at the same moment, nothing is saved either (409), and you can send the same change again.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "calendar")
    @toolDescription("Change a task. A field you leave out stays as it is.")
    @commandName("tasks update")
    @toolEffect(ToolEffect.Change)
    @patch(#{ implicitOptionality: true })
    op updateCalendarTask(
      @path calendarTaskId: UUID,

      @doc("The calendar that the task is in")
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
      | ConflictError
      | PreconditionFailedError
      | UnauthorizedError;

    @doc("Delete a task. `If-Match` takes the `etag` of the task you read, and when the task changed since, nothing is deleted (412). When other changes of the task land at the same moment, nothing is deleted either (409), and you can send the same delete again.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "calendar")
    @toolDescription("Delete a task.")
    @commandName("tasks delete")
    @toolEffect(ToolEffect.Destroy)
    @delete
    op deleteCalendarTask(
      @path calendarTaskId: UUID,

      @doc("The calendar that the task is in")
      @query(#{ explode: true })
      calendarId: UUID,

      @doc("The `etag` of the task you read. When the task changed since, the call is refused with 412 and changes nothing.")
      @toolInputName("ifMatch")
      @header("If-Match")
      ifMatch?: string,
    ):
      | CalendarNoContent
      | NotFoundError
      | ConflictError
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

    @doc("Show how far fetching the mail of an account is, with the progress of each folder, and when a read or star change, a move or a delete was last undone. The number of messages fetched so far is an estimate. Changes nothing.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "account")
    @toolDescription("Get account and mailbox sync progress. lastChangeUndoneAt is when a read, unread or star change, a move or a delete was last undone, because the mail server refused it, it came too late, or another program had taken the message; it doesn't say which message. When it is later than a change you made, read that message again and tell the user if the change is gone or the message is in another folder.")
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
    @doc("Where the provider sends the browser back. It goes on to the account settings with `connected` or `oauthError` in the query. Next to `connected`, `missingServices` lists what the person picked and then did not give at the provider. Mail with an app password goes over to the sign-in only after a login at both mail servers; otherwise nothing changes and `oauthError` is `mail_login_failed`. Unauthenticated on purpose: the browser arrives without a session token. The browser that started the sign-in finishes it, within ten minutes. Any other one gets a page that asks to start again.")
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

  @route("/accounts/{accountId}/open-changes")
  namespace AccountOpenChangeOperations {
    @doc("List the calendar changes of an account that may not have reached the provider, also those in a calendar that is turned off. They are erased for good when the account goes, or its sign-in. Ask the user with this list, then hand its `confirmation` to `disconnectSignIn` or `deleteAccount`. Changes nothing.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "calendar")
    @extension("x-remit-tool", "delete_account disconnect_sign_in")
    @commandName("accounts open-changes")
    @get
    op listAccountOpenChanges(@path accountId: UUID):
      | AccountOpenChangesResponse
      | NotFoundError
      | UnauthorizedError;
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

      @doc("The `confirmation` of the `listAccountOpenChanges` answer the user agreed to. It stands for exactly those changes, which are erased for good. While the account has open changes, a request without it, or with one for other changes, removes nothing and gets 409 `open_changes`. Without open changes it can be anything. A program with a token always has to send it, or the answer is 400. `remit` fills it in itself.")
      @extension("x-remit-token-required", true)
      @query(#{ explode: true })
      confirmation?: string,
    ):
      | AccountResponse
      | ValidationError
      | OpenChangesConflict
      | NotFoundError
      | UnauthorizedError;
  }

  @route("/accounts/{accountId}")
  namespace AccountDetailOperations {
    @doc("Change a mail account. When its mail servers, login or password changed at the same moment, nothing is saved (409).")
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

    @doc("Remove a mail account from remit. Its drafts, the mail that waits to be sent and the calendar changes that have not reached the provider are erased for good. The mail and the calendars at the provider stay.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "account")
    @commandName("accounts delete")
    @toolEffect(ToolEffect.Destroy)
    @delete
    op deleteAccount(
      @path accountId: UUID,

      @doc("The email address of the account, as the user saw it in the question. With another address nothing is removed and the answer is 400. A program with a token has to send it, or the answer is 400. `remit` fills it in itself.")
      @extension("x-remit-token-required", true)
      @query(#{ explode: true })
      confirmation?: string,

      @doc("The `confirmation` of the `listAccountOpenChanges` answer the user agreed to. It stands for exactly those calendar changes, which are erased for good. While the account has open changes, a request without it, or with one for other changes, removes nothing and gets 409 `open_changes`. Without open changes it can be left out. `remit` fills it in itself.")
      @query(#{ explode: true })
      changesConfirmation?: string,
    ):
      | DeleteAccountResponse
      | ValidationError
      | OpenChangesConflict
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
      List the messages of a conversation, whichever folders they are in. Messages that were deleted or that are in Trash are left out.

      A mail that is in more than one folder is in the list once. When there are copies of a mail, the oldest one is listed.

      The oldest message comes first, by the date it was sent. `order=desc` turns that around.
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
      List the inbox of all accounts together, newest first. With `query` or `everywhere` it reaches every folder except Trash. Muted accounts, muted folders and deleted mail are left out. The inbox is the folder INBOX alone, without the folders inside it, such as `INBOX/Receipts`.

      With `starred` it lists your starred mail in every folder except Junk, Trash and Gmail's All Mail. A mail that is in two folders is then in the list twice, with the same `threadId`.

      With `query` it lists mail that has every word you give in its subject, its sender or its text. A word also finds longer words that start with it, and capitals and accents make no difference. Quoted replies in the text are not searched. Mail whose sender has one of the words comes first, then the rest, and each of the two is in the order of the dates. Spam, Drafts and Gmail's own folders, such as Important, are searched too. With `starred` as well, it searches your starred mail. A mail that is in more than one folder is once on a page.

      `from`, `subject`, `category`, `unread`, `attachments`, `muted`, `before` and `after` each narrow the list further, over all of the mail and not only over one page. `accountId` narrows it to one account and `mailboxId` to one folder. A folder that the list doesn't reach, such as Trash or a muted one, then gives nothing. `wholeFolderId` lists one folder by itself, whichever it is.

      With `count` it also says how many conversations match, over all pages. A search for text stops counting at a thousand, and then `hasMoreThanCount` is true. With `results=false` only the count comes back.

      `limit` is the size of a page, and at most 500 when you search. A page can have fewer rows than that while there are more, so pass the returned `continuationToken` to fetch the next page, and keep paging until it is absent. A row is one message, not one conversation: rows with the same `threadId` belong together. When a folder is muted or unmuted in between, that counts from the next page.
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

      @doc("Words to look for in the subject, the sender and the text of a mail. Every word has to match. It looks in every folder except Trash.")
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

      @doc("Words to look for in the subject, the sender and the text of a mail. Every word has to match, each in any of the three. A word also finds longer words that start with it, and capitals and accents make no difference. Quoted replies in the text are not searched.")
      @query(#{ explode: true })
      query?: string,

      @doc("Only mail with this text in the subject.")
      @query(#{ explode: true })
      subject?: string,

      @doc("Only mail whose sender has this text in the name or the address.")
      @query(#{ explode: true })
      from?: string,

      @query(#{ explode: true })
      unread?: boolean,

      @query(#{ explode: true })
      starred?: boolean,

      @query(#{ explode: true })
      attachments?: boolean,

      @doc("Only mail of senders that you know this well. Give it once for each level.")
      @query(#{ explode: true })
      senderTrust?: SenderTrust[],

      @doc("Only mail in one of these categories. `uncategorized` is the mail that has none.")
      @query(#{ explode: true })
      category?: MessageCategory[],

      @doc("Only mail whose DKIM signature doesn't match its sender, or with `false` only mail whose checked signature does. With `false`, older mail that was judged without keeping who signed it (`signerDomain`) is left out.")
      @query(#{ explode: true })
      dkimMismatch?: boolean,

      @doc("Also say how many messages match, in the whole folder. It reads every match, so ask for it only when somebody wants the number. A search for text stops counting at a thousand, and then `hasMoreThanCount` is true.")
      @query(#{ explode: true })
      count?: boolean,

      @doc("With `false` the answer has no mail, only the count. Default: true")
      @query(#{ explode: true })
      results?: boolean,

      @doc("How many messages come at once, at most 500. The count is over the whole folder, whatever this is.")
      @query(#{ explode: true })
      limit?: int32,
    ): ThreadSearchResponse | ValidationError | UnauthorizedError;
  }

  // ============================================
  // Outbox Operations
  // ============================================

  @route("/outbox")
  namespace OutboxOperations {
    @doc("Write a mail and keep it as a draft, to send by its id. The app can also send it at once with `sendImmediately`, and a program with a token can't. Sending at once is refused from an account with Mail turned off (400 `mail_sync_off`), and for a forward that doesn't have its whole original yet (400 `forward_original_missing`).")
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
      | CreateOutboxMessageConflict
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

      @doc("Only mail with this status. Give it once for each status, and give the same ones for every page. A mail whose status changes while you read can be missing from a list of one status, so ask for both the old and the new one in one list when it may not be missed.")
      @query(#{ explode: true })
      status?: OutboxMessageStatus[],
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

    @doc("Change a draft. A field that is left out stays as it is, and a recipient field or a subject that is given empty is made empty. With `attachmentIds` the files that are not in it are removed; without it every file stays. `If-Match` takes the `updatedAt` of the draft you read, and when somebody changed the draft since, nothing is saved (412).")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:send")
    @commandName("drafts update")
    @toolEffect(ToolEffect.Change)
    @patch(#{ implicitOptionality: true })
    op updateOutboxMessage(
      @path outboxMessageId: UUID,
      @body input: UpdateOutboxMessageInput,

      @doc("Change a mail that may already have arrived, which is one whose own `mayHaveArrived` is true. It becomes a draft again, so a send can deliver it twice. Without this a program with a token gets 409 for such a mail. The app can leave it out, because it shows the reason beside the button.")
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

    @doc("Delete a draft, or a mail that could not be sent.")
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

    @doc("Send a draft, or try a failed one again. Refused from an account with Mail turned off (400 `mail_sync_off`), and for a forward that doesn't have its whole original (400 `forward_original_missing`), unless `withoutOriginal` is true. A refused draft stays a draft.")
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

      @doc("Send a mail again that may already have arrived, which is one whose own `mayHaveArrived` is true. Without this a program with a token gets 409 for such a mail. The app can leave it out, because it shows the reason beside the button.")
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

      @doc("Attach a file to a mail that may already have arrived, which is one whose own `mayHaveArrived` is true. Without this a program with a token gets 409 for such a mail. The app can leave it out, because it shows the reason beside the button.")
      @extension("x-remit-token-default", false)
      @query(#{ explode: true })
      mayHaveArrived?: boolean,
    ):
      | MintOutboxAttachmentResponse
      | OutboxAttachmentRejected
      | ConflictError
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

      @doc("Attach a file to a mail that may already have arrived, which is one whose own `mayHaveArrived` is true. Without this a program with a token gets 409 for such a mail. The app can leave it out, because it shows the reason beside the button.")
      @extension("x-remit-token-default", false)
      @query(#{ explode: true })
      mayHaveArrived?: boolean,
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

    @doc("Say that the file for an attachment is uploaded, so that it goes along with the draft. The server checks that it has the file.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:send")
    @commandName("attachments complete")
    @toolEffect(ToolEffect.Change)
    @post
    @route("/complete")
    op completeOutboxAttachment(
      @path outboxMessageId: UUID,
      @path outboxAttachmentId: UUID,

      @doc("Attach a file to a mail that may already have arrived, which is one whose own `mayHaveArrived` is true. Without this a program with a token gets 409 for such a mail. The app can leave it out, because it shows the reason beside the button.")
      @extension("x-remit-token-default", false)
      @query(#{ explode: true })
      mayHaveArrived?: boolean,
    ):
      | OutboxAttachmentResponse
      | OutboxAttachmentRejected
      | ConflictError
      | UnauthorizedError;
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

      @doc("Only senders with this mark")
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

    @doc("Show a message exactly as the mail server has it, with all its headers. That is its RFC 822 (MIME) source.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "mail:read")
    @commandName("messages raw")
    @get
    @route("/raw")
    op getRawMessage(@path messageId: UUID):
      | RawMessageResponse
      | MessageNotFoundError
      | MessagePlacementConflict
      | UnprocessableEntityError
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
    @doc("Check up to 10 messages again for spam and for their category, and answer once they are done. Only a message without a category gets one, and a message that you marked as not spam gets no label. With `move` it also moves spam to Junk. When some messages can't be checked, the others still are: each one is in `successful` or in `failed`.")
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

      @doc("The number of messages to erase, as the user saw it in the question. Only read with `permanent`. When the request has another number of messages, nothing is erased and the answer is 400. With it only messages that are in Trash are erased, and the others count in `failureCount`. A program with a token has to send it with `permanent`, or the answer is 400. `remit` fills it in itself, unless the body comes from standard input.")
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

    @doc("Put a label on messages, or take it off. A label that a filter put on has that filter in `appliedByFilterId`, and one that you put on here has not.")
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

    @doc("Report messages as spam: block the sender and move each message to the account's Junk folder. The sender gets the mark `blocked`. A message from the address of the account itself is moved too, and that address is not blocked. The sender is blocked first, and stays blocked when the move fails. Reporting a message again does no harm.")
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

    @doc("Undo a spam report: unblock the sender and move each message back to the folder it came from. The sender is no longer `blocked`, and doesn't become trusted by it. A message that remit itself put in Junk goes to the inbox, and its sender gets the mark `neverSpam`. A message that is still being moved is waited for, and fails with \"has not settled yet\" when that takes too long. The other messages go on meanwhile. Undoing it again does no harm.")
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
    @doc("List the events suggested from your mail in one state, newest first. The ones that are `Pending` wait for your answer.")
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
    @doc("List every event suggested from one message, whatever its state. One that a newer message replaced is in it too, and says which.")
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
      Add the suggested event to a calendar. With `answer` `Tentative` it is added as a maybe, and the suggestion becomes `Tentative` instead of `Accepted`. When the suggestion is a cancellation (`Cancel`), the event in the calendar is marked as cancelled. When it cancels one date of a series, only that date is taken out. The organizer gets no mail.

      When the suggestion has `answersIn`, the answer goes to the provider of that connected calendar instead, and the provider tells the organizer. Until the provider has it, `change` says how that stands. The provider can hide an invitation until it is answered. The event is then in the calendar with your answer, and Remit looks it up at the provider. When the provider doesn't have it, or Remit can't pass the answer on, `change` is `Refused` with the reason and `answersIn` is absent. Accept it again to put it in another calendar.

      Accepting a suggestion again gives the same event, not a second one.

      Refused (400) when the suggestion already has another answer, was put aside or was replaced by a newer one, when a cancellation is answered with `Tentative`, when the calendar is a subscribed one, and when the invitation can't be read. Also refused (400) with `answer_in_connected_calendar` for another calendar than `answersIn`, with `not_organizer` when `event` corrects an event that `answersIn` takes the answer for, and with `connected_calendar` for a connected calendar that doesn't take the answer. Refused (409 `change_open`) when the answer has to wait for another open change of the event in a connected calendar.
      """)
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "calendar")
    @toolDescription("Accept or tentatively accept a calendar suggestion: it adds the event to a calendar, or marks it cancelled when the suggestion is a cancellation. A cancellation of one date takes only that date out. Accept into the calendar in `answersIn` when it is there: its provider then tells the organizer. Otherwise the organizer gets no mail.")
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

    @doc("Say no to a suggested event. Nothing changes in a calendar, and the organizer gets no mail. When the suggestion has `answersIn`, the answer goes to the provider of that calendar as `accept` describes, and the provider tells the organizer. Saying no again does no harm. Refused (400) when the suggestion already has another answer, was put aside or was replaced by a newer one. Reopening it takes an answer back. Refused (409 `change_open`) when the answer has to wait for another open change of the event in a connected calendar.")
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "calendar")
    @toolDescription("Decline a calendar suggestion. With `answersIn` the provider of that calendar tells the organizer. Otherwise the organizer gets no mail. Refused once it was accepted; reopen_calendar_suggestion takes that back.")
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

    @doc("Put a suggested event aside without an answer. Nothing changes in a calendar. With `muteSender` the events in mail of its sender are no longer suggested either, by a filter that is made for it. Doing it again does no harm. Refused (400) when the suggestion already has an answer or was replaced by a newer one. Reopening it takes an answer back.")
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
      Take the answer to a suggested event back, and remove the event it added. The suggestion is `Pending` again, also when you had declined it or put it aside. When you had changed the event from one occurrence on, the later part is removed too. The event stays when the answer to another suggestion still uses it. A filter that `muteSender` made stays, and you can delete it with your other filters. No mail is sent. A suggestion that is `Pending` already stays as it is.

      An event in a connected calendar is never removed. Only your answer on it is taken back, as a `change` that goes to the provider, and the provider can tell the organizer. An answer that hadn't reached the provider yet is simply gone.

      Refused (400) for a suggestion that a newer one replaced (`Superseded`), for a cancellation (`Cancel`), and when the event was cancelled since (`answerOvertakenBy` is `Cancellation`). Refused (409 `change_open`) when taking the answer back has to wait for another open change of the event in a connected calendar.
      """)
    @extension("x-amazon-apigateway-integration", APIGatewayIntegration)
    @extension("x-remit-scope", "calendar")
    @toolDescription("Return an answered or dismissed suggestion to pending, deleting the calendar event written by an accept when no other answer still uses it. An event in a connected calendar stays, and only the answer on it is taken back.")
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
