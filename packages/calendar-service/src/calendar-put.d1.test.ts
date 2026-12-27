import { openD1TestStores } from "@remit/drizzle-service/test-d1";
import { calendarPutSuite } from "./calendar-put.suite.js";

calendarPutSuite(openD1TestStores);
