import { openD1TestStore } from "../test-d1.js";
import { outboxDraftKeySuite } from "./outbox-draft-key.suite.js";

outboxDraftKeySuite(() => openD1TestStore("app", "mail"));
