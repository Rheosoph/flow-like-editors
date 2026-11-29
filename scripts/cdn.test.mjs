import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	ObjectStore,
	USER_AGENT,
	contentType,
	eachLimit,
	integrity,
	isPublished,
	publicBase,
	readBack,
	readEditor,
	sha256,
} from "./cdn.mjs";
import { writeEditor } from "./fake-cdn.mjs";

test("content types let browsers import glue modules and leave WASM chunks opaque", () => {
	assert.equal(contentType("craft.js"), "text/javascript; charset=utf-8");
	assert.equal(
		contentType("snippets/x/inline0.js"),
		"text/javascript; charset=utf-8",
	);
	assert.equal(contentType("runtime.json"), "application/json");
	assert.equal(contentType("index.html"), "text/html; charset=utf-8");
	assert.equal(contentType("craft.wasm.gz.003"), "application/octet-stream");
	assert.equal(
		contentType("licenses/sources/krilla.tar.gz.part001"),
		"application/octet-stream",
	);
	assert.equal(
		contentType("licenses/LICENSE-APACHE"),
		"text/plain; charset=utf-8",
	);
	assert.equal(contentType("licenses/NOTICE"), "text/plain; charset=utf-8");
});

test("integrity values match fetch()'s Subresource Integrity format", () => {
	assert.equal(
		integrity(Buffer.from("abc")),
		"sha256-ungWv48Bz+pBQUDeXa4iI7ADYaOWF3qctBD/YfIAFa0=",
	);
});

test("the public base must be a plain HTTPS prefix", () => {
	assert.equal(
		publicBase("https://cdn.example/editors"),
		"https://cdn.example/editors",
	);
	for (const value of [
		"http://cdn.example/editors",
		"https://cdn.example/editors/",
		"https://cdn.example/editors?x=1",
	])
		assert.throws(() => publicBase(value), /plain HTTPS prefix/);
});

test("a built editor must match its runtime.json exactly", () => {
	const root = mkdtempSync(join(tmpdir(), "editors-cdn-"));
	try {
		const directory = join(root, "pdfcraft");
		writeEditor(directory, { "craft.js": "glue", "licenses/NOTICE": "notice" });
		const editor = readEditor(directory);
		assert.deepEqual(
			editor.files.map((file) => file.name),
			["craft.js", "licenses/NOTICE"],
		);
		writeFileSync(join(directory, "extra.txt"), "unlisted");
		assert.throws(() => readEditor(directory), /unlisted: extra.txt/);
		rmSync(join(directory, "extra.txt"));
		writeFileSync(join(directory, "craft.js"), "changed glue");
		assert.throws(() => readEditor(directory), /craft.js differs/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("the store reports missing objects, refused conditional writes, and hides provider errors", async () => {
	const calls = [];
	const failing = (stderr) => () => {
		throw Object.assign(new Error("failed"), { stderr });
	};
	const store = new ObjectStore({
		bucket: "flow-like-cdn",
		endpoint: "https://r2.example",
		run: (...args) => {
			calls.push(args);
			return "{}";
		},
	});
	await store.put("editors/pdfcraft/f/craft.js", "/tmp/craft.js", {
		onlyIfMissing: true,
	});
	const args = calls[0][1];
	assert.deepEqual(args.slice(0, 5), [
		"--no-cli-pager",
		"--output",
		"json",
		"--endpoint-url",
		"https://r2.example",
	]);
	assert.ok(args.includes("--if-none-match"));
	assert.equal(
		args[args.indexOf("--content-type") + 1],
		"text/javascript; charset=utf-8",
	);
	assert.equal(
		await new ObjectStore({
			bucket: "b-1",
			run: failing("An error occurred (404) when calling HeadObject"),
		}).exists("k"),
		false,
	);
	await assert.rejects(
		new ObjectStore({
			bucket: "b-1",
			run: failing("(PreconditionFailed)"),
		}).put("k", "/p", { onlyIfMissing: true }),
		{ code: "EEXIST" },
	);
	await assert.rejects(
		new ObjectStore({
			bucket: "b-1",
			run: failing("secret-endpoint-token"),
		}).put("k", "/p"),
		(error) => !error.message.includes("secret"),
	);
	assert.throws(
		() => new ObjectStore({ bucket: "Bad_Bucket" }),
		/Invalid bucket/,
	);
});

test("read-back waits out a cached 404 and rejects different bytes", async () => {
	const bytes = Buffer.from("payload");
	const expected = { size: bytes.byteLength, sha256: sha256(bytes) };
	const responses = [
		{ status: 404, ok: false },
		{ status: 200, ok: true, arrayBuffer: async () => bytes },
	];
	const seen = [];
	const fetch = async (url, options) => {
		seen.push(options.headers["User-Agent"]);
		return responses.shift();
	};
	let waited = 0;
	assert.deepEqual(
		await readBack("https://cdn.example/x", expected, {
			fetch,
			wait: async () => waited++,
		}),
		bytes,
	);
	assert.equal(waited, 1);
	assert.deepEqual(seen, [USER_AGENT, USER_AGENT]);
	const tampered = async () => ({
		status: 200,
		ok: true,
		arrayBuffer: async () => Buffer.from("tampered"),
	});
	await assert.rejects(
		readBack("https://cdn.example/x", expected, { fetch: tampered }),
		/different bytes/,
	);
	const forbidden = async () => ({ status: 403, ok: false });
	await assert.rejects(
		readBack("https://cdn.example/x", expected, { fetch: forbidden }),
		/HTTP 403/,
	);
});

test("publication checks distinguish missing from failing CDN answers", async () => {
	assert.equal(
		await isPublished("https://cdn.example/x", {
			fetch: async () => ({ status: 200, ok: true }),
		}),
		true,
	);
	assert.equal(
		await isPublished("https://cdn.example/x", {
			fetch: async () => ({ status: 404, ok: false }),
		}),
		false,
	);
	await assert.rejects(
		isPublished("https://cdn.example/x", {
			fetch: async () => ({ status: 500, ok: false }),
		}),
		/HTTP 500/,
	);
});

test("eachLimit keeps at most `limit` tasks in flight and stops starting after a failure", async () => {
	let inFlight = 0;
	let peak = 0;
	const done = [];
	await eachLimit([1, 2, 3, 4, 5, 6, 7], 3, async (item) => {
		inFlight++;
		peak = Math.max(peak, inFlight);
		await new Promise((resolve) => setTimeout(resolve, 8 - item));
		inFlight--;
		done.push(item);
	});
	assert.equal(peak, 3);
	assert.deepEqual(done.sort(), [1, 2, 3, 4, 5, 6, 7]);

	const started = [];
	await assert.rejects(
		eachLimit([1, 2, 3, 4, 5, 6], 2, async (item) => {
			started.push(item);
			await new Promise((resolve) => setTimeout(resolve, 1));
			if (item === 2) throw new Error("upload failed");
		}),
		/upload failed/,
	);
	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.ok(started.length < 6, `started ${started.join(", ")}`);
});
