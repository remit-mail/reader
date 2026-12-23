import { openD1TestStores } from "../test-d1.js";
import { calendarStoreSuite } from "./calendar-store.suite.js";

calendarStoreSuite(openD1TestStores);
