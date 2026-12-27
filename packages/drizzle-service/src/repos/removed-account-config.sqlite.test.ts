import { openSqliteTestStores } from "../test-stores.js";
import { removedAccountConfigSuite } from "./removed-account-config.suite.js";

removedAccountConfigSuite(openSqliteTestStores);
