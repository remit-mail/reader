import { openD1TestStores } from "@remit/drizzle-service/test-d1";
import { calendarDefaultSuite } from "./calendar-default.suite.js";

calendarDefaultSuite(openD1TestStores);
