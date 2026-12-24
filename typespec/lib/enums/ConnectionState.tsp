namespace RemitImap;

@doc("IMAP connection states per RFC 9051 Section 3")
enum ConnectionState {
  @doc("Connection established but not authenticated")
  NotAuthenticated: "not_authenticated",

  @doc("Successfully authenticated")
  Authenticated: "authenticated",

  @doc("Mailbox selected for operations")
  Selected: "selected",

  @doc("Connection being terminated")
  Logout: "logout",

  @doc("OAuth token expired or revoked — user must re-authenticate via the OAuth connect flow")
  ReauthRequired: "reauth_required",

  @doc("The account has no password yet, so it does not sync or send: a configuration file brought it in, or gave it another mail server or another login for sending. Saving the password ends this state. The OAuth counterpart is `reauth_required`.")
  CredentialsMissing: "credentials_missing",
}
