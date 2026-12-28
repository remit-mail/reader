---
title: Search and classification
description: What reads your mail on the box that stores it, and when an outside service does.
---

# Search and classification

Reader classifies and indexes your mail on the machine it runs on. No third party reads your message content, unless somebody sets a classification service or an rspamd server.

## Classification

Every synced message gets a category: `personal`, `newsletter`, `marketing`, `automated`, `transactional`, `social`, or `uncategorized` when nothing matches. The unified inbox and each folder filter on these.

The classifier is a set of header heuristics. It reads list headers, sender patterns and the provider's own spam verdict. A list of common transactional and social domains rounds it out. It runs during body sync, on the box. Each message records whether the classifier reached it.

A person can connect a classification service in **Settings** > **Mail classification**, and it sorts that person's mail instead. [Security](../../security/) says what such a service gets of each mail, and when it needs a yes from the person.

The same pass reads the DKIM, SPF and DMARC results. They come from the `Authentication-Results` header. A result that helps the sender counts only when your own mail provider wrote it, which Reader knows for Gmail, iCloud, Yahoo, AOL, Fastmail and one.com. Microsoft writes its header without a name, so Reader can't tell it from one a sender wrote, and a pass there does not count. It then compares the domain of a DKIM signature that passed with the From domain. Without such a signature there is no signal.

## Full-text search

Text search is FTS5, SQLite's own full-text engine, over subjects and senders. It needs no configuration and no extra service.

## The contract underneath

Search sits on the storage contract like everything else. The portable floor is verbatim substring matching. Case and diacritic folding are each adapter's own behaviour. The conformance suite asserts the floor and nothing more. `docs/architecture/backend-adapters.md` explains the choice: a stricter floor fails adapters the contract intends to admit.
