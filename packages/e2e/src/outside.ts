/**
 * The tests that need more than the address of the app and an ordinary mail server.
 * They stay on pull requests, and a run against an outside address (`E2E_ORIGIN`)
 * leaves them out. An entry matches the name of a file or the title of a test.
 *
 * Tests that need the database or the stand-in for Google skip themselves
 * (`stack.ts`).
 */
export const NOT_FROM_OUTSIDE = [
	// The queue, or files of the server.
	/delete-redelivered\.spec/,
	/send-redriven-append\.spec/,
	/sync-burst\.spec/,
	/sync-warnings\.spec/,
	/keeps a folder that got mail while the app had it open/,
	/a message that arrives while the app has the folder open is found/,

	// The containers.
	/mcp-connector\.spec/,
	/metrics-not-public\.spec/,

	// A rename that is still on its way when the next request arrives. From far away
	// it is done by then.
	/refuses a delete while the rename is still in flight/,

	// A second mail server, or a send that gives up after one try.
	/compose-send-refused\.spec/,
	/compose-send-unreachable\.spec/,
	/another mail server or login asks for the password/,
	/an import over what is there lists every account/,
	/Erasing inside a name-matched Trash/,

	// A service worker, which a browser only runs when it trusts the certificate.
	/pwa-offline\.spec/,
	/it opens the app, and never answers for the server/,
	/the app offers to install itself/,

	// The stand-in for Microsoft.
	/microsoft-sign-in\.spec/,
];
