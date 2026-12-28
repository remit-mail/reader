/**
 * The reporter for a log that everybody can read. It says which tests failed and at
 * which line, and never why: an error message quotes mail, addresses and logins.
 *
 * It writes to file descriptor 3, which `e2e-test.sh` points at the log. Whatever
 * else Playwright, a test or global setup prints goes nowhere.
 */
import { writeSync } from "node:fs";
import { relative } from "node:path";
import type {
	FullResult,
	Location,
	Reporter,
	TestCase,
	TestError,
	TestResult,
} from "@playwright/test/reporter";

const place = (location: Location | undefined): string =>
	location
		? `${relative(process.cwd(), location.file)}:${location.line}`
		: "a line that is not known";

export default class PublicReporter implements Reporter {
	private readonly counts = new Map<string, number>();

	private readonly write: (line: string) => void;

	/** Playwright hands over the options of the reporter, and a test its `write`. */
	constructor({
		write = (line: string): void => {
			writeSync(3, `${line}\n`);
		},
	} = {}) {
		this.write = write;
	}

	onTestEnd(test: TestCase, result: TestResult): void {
		const { status } = result;
		this.counts.set(status, (this.counts.get(status) ?? 0) + 1);
		const title = test.titlePath().slice(2).join(" › ");
		const seconds = Math.round(result.duration / 1000);
		const at =
			status === "passed" || status === "skipped"
				? ""
				: `, at ${place(result.error?.location ?? test.location)}`;
		this.write(`${status} (${seconds} s) ${title}${at}`);
	}

	/** An error outside a test, such as one in global setup. */
	onError(error: TestError): void {
		this.write(`failed outside a test, at ${place(error.location)}`);
	}

	onEnd({ status }: FullResult): void {
		const counts = [...this.counts].map(([name, count]) => `${count} ${name}`);
		this.write([`The run ${status}`, ...counts].join(", "));
	}

	printsToStdio(): boolean {
		return true;
	}
}
