namespace RemitImap;

@doc("How the mail of an account signs in.")
enum AccountAuthType {
  @doc("Traditional password-based authentication (IMAP LOGIN / AUTH PLAIN)")
  Password: "password",

  @doc("Sign-in with the provider in `Account.provider`, over XOAUTH2. The token is managed via the OAuth connect flow.")
  Oauth: "oauth",

  @doc("Old form of `Oauth` with provider `microsoft`. Read until the mail release rewrites the last row, and then removed.")
  OauthMicrosoft: "oauthMicrosoft",
}
