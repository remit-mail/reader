import { openSqliteTestStores } from "../test-stores.js";
import { removedAccountSuite } from "./removed-account.suite.js";

removedAccountSuite(openSqliteTestStores);
