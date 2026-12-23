// The install script of the remit command line, run for real. A copy of bash stands in for
// the program: it starts, it knows --version, and a byte added to it makes another one.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { arch, platform, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const INSTALL = readFileSync(join(ROOT, "packages/remit-cli/install.sh"));
const IS_ROOT = process.getuid() === 0;
const MACHINES = { x64: "x86_64", arm64: "aarch64" };
const SYSTEM =
	platform() === "darwin" ? `Darwin-${arch()}` : `Linux-${MACHINES[arch()]}`;

const box = realpathSync(mkdtempSync(join(tmpdir(), "cli-install-")));
const newest = readFileSync("/bin/bash");
const older = Buffer.concat([newest, Buffer.from("older")]);
const sum = createHash("sha256").update(newest).digest("hex");
const file = `remit-${SYSTEM}-${sum}`;
const script = (programs) =>
	String(INSTALL).replace("@PROGRAMS@", programs.join(" "));

// Each folder of the address answers in its own way.
const answers = {
	good: (response) => response.end(newest),
	damaged: (response) => response.end(older),
	broken: (response) => {
		response.writeHead(200, { "content-length": newest.length });
		response.write(newest.subarray(0, 1000), () => response.destroy());
	},
	stuck: (response) => {
		response.writeHead(200, { "content-length": newest.length });
		response.write(newest.subarray(0, 1000));
	},
};
const server = createServer((request, response) => {
	const [, folder, name] = request.url.split("/");
	assert.equal(name, file);
	answers[folder](response);
});

before(() => new Promise((ready) => server.listen(0, "127.0.0.1", ready)));
after(() => {
	server.closeAllConnections();
	server.close();
	rmSync(box, { recursive: true });
});

const start = (
	release,
	args,
	{ home, text, shell = "/bin/bash", path = [] },
) => {
	const child = spawn("sh", ["-s", "--", ...args], {
		detached: true,
		env: {
			HOME: home,
			PATH: [...path, "/usr/bin", "/bin"].join(":"),
			REMIT_RELEASE: `http://127.0.0.1:${server.address().port}/${release}`,
			SHELL: shell,
		},
	});
	child.stdin.end(text ?? script([`remit-Other-cpu-${"0".repeat(64)}`, file]));
	const outcome = { stdout: "", stderr: "" };
	child.stdout.on("data", (data) => {
		outcome.stdout += data;
	});
	child.stderr.on("data", (data) => {
		outcome.stderr += data;
	});
	const ended = new Promise((resolve) => {
		child.on("close", (code) => resolve({ ...outcome, code }));
	});
	return { child, ended };
};

const install = (...args) => start(...args).ended;

const folder = (name) => {
	const home = join(box, name);
	mkdirSync(join(home, "bin"), { recursive: true });
	return { home, target: join(home, "bin", "remit") };
};

const withOlder = (name) => {
	const place = folder(name);
	writeFileSync(place.target, older, { mode: 0o755 });
	return place;
};

const isWhole = ({ home, target }, content) => {
	assert.ok(readFileSync(target).equals(content));
	assert.deepEqual(readdirSync(join(home, "bin")), ["remit"]);
};

describe("the install script of the command line", {
	concurrency: true,
}, () => {
	it("puts the program where a person asks, and says how to go on", async () => {
		const place = folder("asked");
		const { code, stdout, stderr } = await install(
			"good",
			[place.target],
			place,
		);
		assert.equal(code, 0, stderr);
		assert.match(stdout, /Sign in with: remit login/);
		isWhole(place, newest);
	});

	it("takes the place of an older one, and leaves the newest alone", async () => {
		const place = withOlder("older");
		const { code, stderr } = await install("good", [place.target], place);
		assert.equal(code, 0, stderr);
		isWhole(place, newest);
		const again = await install("broken", [place.target], place);
		assert.equal(again.code, 0, again.stderr);
		assert.match(again.stdout, /newest one already/);
	});

	for (const [release, reason] of [
		["damaged", /isn't the one that was released/],
		["broken", /download didn't finish/],
	]) {
		it(`leaves the old one whole when the download is ${release}`, async () => {
			const place = withOlder(release);
			const { code, stderr } = await install(release, [place.target], place);
			assert.equal(code, 1);
			assert.match(stderr, reason);
			isWhole(place, older);
		});
	}

	it("leaves the old one whole when somebody stops it halfway", async () => {
		const place = withOlder("stopped");
		const { child, ended } = start("stuck", [place.target], place);
		const isHalfway = () => readdirSync(join(place.home, "bin")).length === 2;
		while (!isHalfway()) await new Promise((next) => setTimeout(next, 20));
		process.kill(-child.pid, "SIGINT");
		assert.notEqual((await ended).code, 0);
		isWhole(place, older);
	});

	it("leaves the old one whole when the newest doesn't start here", async () => {
		const place = withOlder("other");
		const wrong = Buffer.from("not a program");
		const name = createHash("sha256").update(wrong).digest("hex");
		const release = join(place.home, "release");
		mkdirSync(release);
		writeFileSync(join(release, `remit-${SYSTEM}-${name}`), wrong);
		const text = script([`remit-${SYSTEM}-${name}`]).replace(
			/^RELEASE=.*$/m,
			`RELEASE="file://${release}"`,
		);
		const { code, stderr } = await install("", [place.target], {
			...place,
			text,
		});
		assert.equal(code, 1);
		assert.match(stderr, /doesn't start on this computer/);
		isWhole(place, older);
	});

	it("does nothing when the script itself arrives in part", async () => {
		const place = withOlder("part");
		const whole = script([file]).trimEnd();
		const text = whole.slice(0, whole.lastIndexOf("\n"));
		await install("good", [place.target], { ...place, text });
		isWhole(place, older);
	});

	it("never replaces the command that manages a server", async () => {
		const place = folder("server");
		const wrapper = '#!/bin/sh\nexec "/opt/remit/remit" "$@"\n';
		writeFileSync(place.target, wrapper, { mode: 0o755 });
		const path = [dirname(place.target)];
		for (const args of [[place.target], [dirname(place.target)], []]) {
			const { code, stderr } = await install("good", args, { ...place, path });
			assert.equal(code, 1);
			assert.match(stderr, /manages your remit server/);
			assert.match(stderr, /bin\/remit-mail\n$/);
		}
		isWhole(place, Buffer.from(wrapper));
		assert.equal(existsSync(join(place.home, ".local")), false);
	});

	it("points to the one that is there already", async () => {
		const place = withOlder("already");
		const path = [dirname(place.target)];
		const { code, stderr } = await install("good", [], { ...place, path });
		assert.equal(code, 1);
		assert.match(stderr, /remit upgrade/);
		isWhole(place, older);
	});

	it("says so when there is no program for this computer", async () => {
		const place = folder("unknown");
		const text = script(["remit-Other-cpu-0"]);
		const { code, stderr } = await install("good", [], { ...place, text });
		assert.equal(code, 1);
		assert.match(stderr, /no remit command line for this kind of computer/);
	});

	// Root has it in /usr/local/bin, and a test leaves that alone.
	it("lets a new terminal find it", { skip: IS_ROOT }, async () => {
		for (const [shell, profile] of [
			["/bin/zsh", ".zshrc"],
			["/usr/bin/fish", ".config/fish/config.fish"],
			["/bin/sh", ".profile"],
		]) {
			const place = folder(`path${shell}`);
			const first = await install("good", [], { ...place, shell });
			assert.equal(first.code, 0, first.stderr);
			assert.match(first.stdout, /Open a new terminal/);
			copyFileSync(join(place.home, profile), join(place.home, "once"));
			assert.equal((await install("good", [], { ...place, shell })).code, 0);
			const bin = join(place.home, ".local/bin");
			assert.equal(
				readFileSync(join(place.home, "once"), "utf8"),
				`\nexport PATH="${bin}:$PATH"\n`,
			);
			assert.deepEqual(
				readFileSync(join(place.home, profile)),
				readFileSync(join(place.home, "once")),
			);
			const path = [bin];
			rmSync(join(place.home, profile));
			const found = await install("good", [], { ...place, shell, path });
			assert.equal(found.code, 0, found.stderr);
			assert.equal(existsSync(join(place.home, profile)), false);
		}
	});
});
