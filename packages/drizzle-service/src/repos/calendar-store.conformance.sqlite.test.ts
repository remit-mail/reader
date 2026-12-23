import { openSqliteTestStores } from "../test-stores.js";
import { calendarStoreSuite } from "./calendar-store.suite.js";

calendarStoreSuite(openSqliteTestStores);
