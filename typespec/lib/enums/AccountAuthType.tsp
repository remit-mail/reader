namespace RemitImap;

@doc("How the mail of an account signs in.")
enum AccountAuthType {
  @doc("With a password, or an app password from the provider")
  Password: "password",

  @doc("With a sign-in at the provider, which you do in the app")
  Oauth: "oauth",

  // Read until the mail release rewrites the last row, and then removed.
  @doc("The older form of `oauth` for a Microsoft account")
  OauthMicrosoft: "oauthMicrosoft",
}
