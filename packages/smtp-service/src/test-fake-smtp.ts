import net from "node:net";

export interface FakeSmtpOptions {
	authResponse?: string;
	rcptResponse?: string | ((line: string) => string);
	/** Takes several commands at once. */
	pipelining?: boolean;
	dataFinalResponse?: string;
	dropBeforeGreeting?: boolean;
	dropAfterData?: boolean;
	/** Sees each command first. The server says nothing itself when it returns true. */
	onCommand?: (line: string, socket: net.Socket) => boolean;
	/** Runs once a whole mail is in, before the server answers. */
	beforeFinalResponse?: () => Promise<void>;
}

const LOGIN_ANSWERS = [
	"235 2.7.0 Accepted\r\n",
	"334 e30=\r\n",
	"421 4.7.0 Not now\r\n",
	"454 4.7.0 Not now\r\n",
	"535 5.7.8 Refused\r\n",
	"",
];

export interface BrokenLogin {
	/** The server says no to the login itself. */
	refused: boolean;
	options: FakeSmtpOptions;
}

/**
 * Servers that hang up during a login, after every combination of two answers of
 * which the first doesn't accept it.
 */
export const loginsThatBreakOff = (): BrokenLogin[] =>
	LOGIN_ANSWERS.slice(1).flatMap((first) =>
		LOGIN_ANSWERS.map((second) => {
			let started = false;
			return {
				refused: /^([45]|334.*\r\n5)/.test(first + second),
				options: {
					onCommand: (line, socket) => {
						if (started) {
							if (!socket.writableEnded) socket.end(second);
							return true;
						}
						started = line.startsWith("AUTH");
						if (started) first ? socket.write(first) : socket.end();
						return started;
					},
				},
			};
		}),
	);

export interface FakeSmtp {
	port: number;
	authCommands: string[];
	received: string[];
	/** The mails that came in whole. */
	mails: string[];
	close: () => void;
}

export const startFakeSmtp = (opts: FakeSmtpOptions = {}): Promise<FakeSmtp> =>
	new Promise((resolve) => {
		const authCommands: string[] = [];
		const received: string[] = [];
		const mails: string[] = [];
		const sockets = new Set<net.Socket>();
		const server = net.createServer((socket) => {
			sockets.add(socket);
			socket.on("close", () => sockets.delete(socket));
			if (opts.dropBeforeGreeting) {
				socket.destroy();
				return;
			}
			socket.write("220 fake ESMTP\r\n");
			let inData = false;
			let mail = "";
			const handle = async (line: string) => {
				if (inData) {
					received.push(line);
					mail += line;
					// The end can come in two pieces.
					if (mail.endsWith("\r\n.\r\n")) {
						mails.push(mail.slice(0, -5));
						mail = "";
						inData = false;
						await opts.beforeFinalResponse?.();
						if (opts.dropAfterData) {
							socket.destroy();
							return;
						}
						socket.write(opts.dataFinalResponse ?? "250 2.0.0 Ok\r\n");
					}
					return;
				}
				if (opts.onCommand?.(line, socket)) return;
				const command = line.slice(0, 4).toUpperCase();
				if (command.startsWith("EHLO") || command.startsWith("HELO")) {
					socket.write(
						`250-fake\r\n${opts.pipelining ? "250-PIPELINING\r\n" : ""}250 AUTH PLAIN LOGIN XOAUTH2\r\n`,
					);
					return;
				}
				if (command.startsWith("STAR")) {
					socket.write("502 5.5.1 Error: command not implemented\r\n");
					return;
				}
				if (command.startsWith("AUTH")) {
					authCommands.push(line.trim());
					socket.write(opts.authResponse ?? "235 2.7.0 Accepted\r\n");
					return;
				}
				if (command.startsWith("MAIL")) {
					socket.write("250 2.1.0 Ok\r\n");
					return;
				}
				if (command.startsWith("RCPT")) {
					const { rcptResponse = "250 2.1.0 Ok\r\n" } = opts;
					socket.write(
						typeof rcptResponse === "string"
							? rcptResponse
							: rcptResponse(line),
					);
					return;
				}
				if (command.startsWith("DATA")) {
					socket.write("354 End data\r\n");
					inData = true;
					return;
				}
				if (command.startsWith("QUIT")) {
					socket.write("221 Bye\r\n");
					socket.end();
					return;
				}
				socket.write("250 Ok\r\n");
			};
			socket.on("data", async (buffer) => {
				const text = buffer.toString();
				if (inData) return handle(text);
				for (const line of text.split(/(?<=\r\n)/)) await handle(line);
			});
		});
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			const port = typeof address === "object" && address ? address.port : 0;
			resolve({
				port,
				authCommands,
				received,
				mails,
				close: () => {
					server.close();
					for (const socket of sockets) socket.destroy();
				},
			});
		});
	});
