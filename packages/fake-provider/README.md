# What the stand-ins for providers share

`@remit/fake-google` and `@remit/fake-microsoft` are servers that tests run against,
in the place of a provider. This package holds what is the same for both:

- **`StandIn` and `serve`**: the HTTP server, and the controls beside it. A test can
  make a request fail, lose its answer, hold it, or move the clock.
- **`connectStandIn`**, in `./client`: drives a stand-in by its address. It needs only
  `fetch`.
- **`SignIn`**: who has an account, who signs in, and which tokens are out. The rules
  for a code, a permission and a refresh token differ, so each stand-in has its own.
- **`Mail`**: an IMAP and an SMTP server that take a token. `MailDialect` says what
  differs: the words of a refusal, the name of Sent, and how the filed copy looks.
- **`optionsFromEnv`**: the settings of a stand-in that runs as a process of its own.

The two stand-ins test it. It knows no provider, and nothing in it is a guess about
one.
