---
title: Changes on the mail server
description: The mail server wins, and Reader shows what it has.
---

# Mutation rules

Reader shows the mail that a mail server holds. The server has the truth, and Reader has a copy of it. Other mail programs change the same mail, and they don't know what Reader is doing.

Three rules hold for every change that Reader makes there:

1. **Whatever the server does wins.** That includes what other programs do there.
2. **Fail fast: a failed action ends with one message, and nothing is kept to try it later.** Reader shows what the server has, so you see what is true and can try again.
3. **A crossing that nobody has met gets no code.** There are two exceptions: a crossing that loses mail for good, and a security hole.

What you change stands next to what the server has, and only an answer of the server changes the second. So Reader knows where a mail really is, also after a change that failed.

The whole text is `docs/architecture/imap-mutations.md` in the repository. It also has the rules for moving, erasing and sending mail, and for folders.
