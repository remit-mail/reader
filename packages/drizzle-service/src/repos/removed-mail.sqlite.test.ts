import { openSqliteTestStores } from "../test-stores.js";
import { removedMailSuite } from "./removed-mail.suite.js";

removedMailSuite(openSqliteTestStores);
