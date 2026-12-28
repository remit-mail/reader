// Writes made-up mails straight into a mailbox of the test server, one file per
// mail in Dovecot's maildir. Sending them one by one would take an hour.
//
//   node fill-mailbox.mjs <username> <number of mails>
//
// docker-compose.test-servers.yml runs it as the `fill` service. A second run
// adds more mails.
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";

const [username, count] = process.argv.slice(2);
if (!username || !(Number(count) > 0)) {
	throw new Error("usage: fill-mailbox.mjs <username> <number of mails>");
}

const PEOPLE = [
	"Ada",
	"Bram",
	"Chidi",
	"Dina",
	"Emre",
	"Fleur",
	"Goran",
	"Hana",
];
const TOPICS = [
	"The boat trip in spring",
	"Minutes of the garden club",
	"Your order of blue paint",
	"A question about the invoice",
	"Choir practice moves to Thursday",
	"Photos of the old lighthouse",
	"New hours of the library",
];
const LINES = [
	"Thanks for thinking along about this.",
	"I put the list next to the kettle, so that everybody can add to it.",
	"The weather looks good, but take a coat with you.",
	"Could you let me know before Friday whether that suits you?",
	"Last year it took us two afternoons, and nobody minded.",
];
const TWENTY_MINUTES = 20 * 60;
const MAILS_IN_A_CONVERSATION = 3;

const pick = (list, number) => list[number % list.length];

const now = Math.floor(Date.now() / 1000);
const run = `${now}.${process.pid}`;
const messageId = (number) => `<${run}.${number}@example.com>`;

const mailOf = (number, seconds) => {
	const conversation = Math.floor(number / MAILS_IN_A_CONVERSATION);
	const place = number % MAILS_IN_A_CONVERSATION;
	const first = messageId(conversation * MAILS_IN_A_CONVERSATION);
	const sender = pick(PEOPLE, conversation + place);
	return [
		`From: ${sender} <${sender.toLowerCase()}@example.com>`,
		`To: <${username}>`,
		`Subject: ${place > 0 ? "Re: " : ""}${pick(TOPICS, conversation)} (${conversation + 1})`,
		`Date: ${new Date(seconds * 1000).toUTCString().replace("GMT", "+0000")}`,
		`Message-ID: ${messageId(number)}`,
		...(place > 0 ? [`In-Reply-To: ${first}`, `References: ${first}`] : []),
		"MIME-Version: 1.0",
		"Content-Type: text/plain; charset=utf-8",
		"",
		"Hello,",
		"",
		...Array.from({ length: 12 }, (_, line) => pick(LINES, number + line)),
		"",
		sender,
		"",
	].join("\r\n");
};

const folder = `/srv/mail/${username}/Maildir`;
for (const part of ["cur", "new", "tmp"]) {
	mkdirSync(`${folder}/${part}`, { recursive: true });
}

for (let number = 0; number < Number(count); number += 1) {
	const seconds = now - (Number(count) - number) * TWENTY_MINUTES;
	const isUnread = number % 25 === 0;
	const file = `${folder}/cur/${seconds}.${run}_${number}.fill:2,${isUnread ? "" : "S"}`;
	writeFileSync(file, mailOf(number, seconds));
	// Dovecot takes the moment of arrival from the file.
	utimesSync(file, seconds, seconds);
}
console.log(`${count} mails are in the inbox of ${username}`);
