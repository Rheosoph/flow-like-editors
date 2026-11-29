import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { IMMUTABLE, REVALIDATE, integrity, sha256 } from "./cdn.mjs";
import { fakeCdn, writeEditor } from "./fake-cdn.mjs";
import { plan } from "./plan.mjs";
import { publish } from "./publish.mjs";

const BASE = "https://cdn.example/editors";
const PREFIX = "editors";
const COMMIT = "c".repeat(40);
const FINGERPRINTS = { pdfcraft: "1".repeat(64), wordcraft: "2".repeat(64) };
const ids = Object.keys(FINGERPRINTS);
const fingerprint = (id) => FINGERPRINTS[id];
const quiet = () => {};

function withArtifacts(run) {
	return async () => {
		const root = mkdtempSync(join(tmpdir(), "editors-publish-"));
		try {
			await run(root);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	};
}

const options = (cdn, artifacts) => ({
	artifacts,
	base: BASE,
	prefix: PREFIX,
	store: cdn.store,
	fetch: cdn.fetch,
	wait: async () => {},
	commit: COMMIT,
	repository: "https://github.com/example/flow-like-editors",
	ids,
	fingerprint,
	log: quiet,
});

test(
	"publishes complete editors under their fingerprint and indexes every editor",
	withArtifacts(async (root) => {
		const cdn = fakeCdn({ base: BASE, prefix: PREFIX });
		writeEditor(
			join(root, "editor-pdfcraft"),
			{
				"craft.js": "glue",
				"licenses/sources/krilla 0.8.tar.gz.part001": "source",
			},
			FINGERPRINTS.pdfcraft,
		);
		writeEditor(
			join(root, "editor-wordcraft"),
			{ "wordcraft.js": "glue" },
			FINGERPRINTS.wordcraft,
		);
		const index = await publish(options(cdn, root));

		const pdf = `${PREFIX}/pdfcraft/${FINGERPRINTS.pdfcraft}`;
		assert.deepEqual(
			[...cdn.objects.keys()].filter((key) => key.startsWith(pdf)).sort(),
			[
				`${pdf}/craft.js`,
				`${pdf}/licenses/sources/krilla 0.8.tar.gz.part001`,
				`${pdf}/runtime.json`,
			],
		);
		assert.equal(
			cdn.objects.get(`${pdf}/runtime.json`).cacheControl,
			IMMUTABLE,
		);
		assert.ok(
			cdn.requests.some((request) =>
				request.url.endsWith("krilla%200.8.tar.gz.part001"),
			),
		);
		const runtime = cdn.objects.get(`${pdf}/runtime.json`).bytes;
		assert.deepEqual(index.editors.pdfcraft, {
			label: "Test",
			version: "1.0.0",
			repository: "https://example.invalid/editor.git",
			revision: "b".repeat(40),
			fingerprint: FINGERPRINTS.pdfcraft,
			base: `${BASE}/pdfcraft/${FINGERPRINTS.pdfcraft}/`,
			runtime: {
				size: runtime.byteLength,
				sha256: sha256(runtime),
				integrity: integrity(runtime),
			},
		});
		assert.equal(index.commit, COMMIT);
		assert.equal(
			cdn.objects.get(`${PREFIX}/index.json`).cacheControl,
			REVALIDATE,
		);
		assert.deepEqual(
			cdn.objects.get(`${PREFIX}/index/${COMMIT}.json`).bytes,
			cdn.objects.get(`${PREFIX}/index.json`).bytes,
		);
	}),
);

test(
	"runtime.json is uploaded last, after every file read back",
	withArtifacts(async (root) => {
		const cdn = fakeCdn({ base: BASE, prefix: PREFIX });
		const order = [];
		const put = cdn.store.put;
		cdn.store.put = (key, ...rest) => {
			order.push(key.split("/").pop());
			return put(key, ...rest);
		};
		writeEditor(
			join(root, "editor-pdfcraft"),
			{ "a.js": "a", "b.js": "b" },
			FINGERPRINTS.pdfcraft,
		);
		writeEditor(
			join(root, "editor-wordcraft"),
			{ "w.js": "w" },
			FINGERPRINTS.wordcraft,
		);
		await publish(options(cdn, root));
		assert.deepEqual(order.slice(0, 3), ["a.js", "b.js", "runtime.json"]);
	}),
);

test(
	"files upload in parallel and runtime.json waits for every read-back",
	withArtifacts(async (root) => {
		const cdn = fakeCdn({ base: BASE, prefix: PREFIX });
		const files = Object.fromEntries(
			Array.from({ length: 12 }, (_, i) => [`chunk${i}.wasm`, `c${i}`]),
		);
		writeEditor(join(root, "editor-pdfcraft"), files, FINGERPRINTS.pdfcraft);
		writeEditor(
			join(root, "editor-wordcraft"),
			{ "w.js": "w" },
			FINGERPRINTS.wordcraft,
		);
		let inFlight = 0;
		let peak = 0;
		let readBacks = 0;
		let readBacksBeforeRuntime = null;
		const put = cdn.store.put;
		cdn.store.put = async (key, ...rest) => {
			if (key.endsWith(`${FINGERPRINTS.pdfcraft}/runtime.json`))
				readBacksBeforeRuntime = readBacks;
			inFlight++;
			peak = Math.max(peak, inFlight);
			await new Promise((resolve) => setTimeout(resolve, 2));
			inFlight--;
			return put(key, ...rest);
		};
		const fetch = async (url, init) => {
			const response = await cdn.fetch(url, init);
			if (url.includes("/pdfcraft/") && url.endsWith(".wasm")) readBacks++;
			return response;
		};
		await publish({ ...options(cdn, root), fetch, concurrency: 4 });
		assert.equal(peak, 4);
		assert.equal(readBacksBeforeRuntime, 12);
	}),
);

test(
	"a failed upload leaves runtime.json unpublished",
	withArtifacts(async (root) => {
		const cdn = fakeCdn({ base: BASE, prefix: PREFIX });
		writeEditor(
			join(root, "editor-pdfcraft"),
			{ "a.js": "a", "b.js": "b", "c.js": "c" },
			FINGERPRINTS.pdfcraft,
		);
		const put = cdn.store.put;
		cdn.store.put = async (key, ...rest) => {
			if (key.endsWith("/b.js")) throw new Error("S3 put-object failed");
			return put(key, ...rest);
		};
		await assert.rejects(publish(options(cdn, root)), /put-object failed/);
		assert.ok(
			!cdn.objects.has(
				`${PREFIX}/pdfcraft/${FINGERPRINTS.pdfcraft}/runtime.json`,
			),
		);
	}),
);

test(
	"already published editors are kept and indexed from the CDN copy",
	withArtifacts(async (root) => {
		const cdn = fakeCdn({ base: BASE, prefix: PREFIX });
		writeEditor(
			join(root, "first", "editor-pdfcraft"),
			{ "craft.js": "first build" },
			FINGERPRINTS.pdfcraft,
		);
		writeEditor(
			join(root, "first", "editor-wordcraft"),
			{ "w.js": "w" },
			FINGERPRINTS.wordcraft,
		);
		await publish(options(cdn, join(root, "first")));
		const published = cdn.objects.get(
			`${PREFIX}/pdfcraft/${FINGERPRINTS.pdfcraft}/runtime.json`,
		).bytes;

		writeEditor(
			join(root, "second", "editor-pdfcraft"),
			{ "craft.js": "rebuilt differently" },
			FINGERPRINTS.pdfcraft,
		);
		const index = await publish({
			...options(cdn, join(root, "second")),
			commit: "d".repeat(40),
		});
		assert.equal(
			cdn.objects
				.get(`${PREFIX}/pdfcraft/${FINGERPRINTS.pdfcraft}/craft.js`)
				.bytes.toString(),
			"first build",
		);
		assert.equal(index.editors.pdfcraft.runtime.sha256, sha256(published));
	}),
);

test(
	"an artifact built from other inputs is refused",
	withArtifacts(async (root) => {
		const cdn = fakeCdn({ base: BASE, prefix: PREFIX });
		writeEditor(
			join(root, "editor-pdfcraft"),
			{ "craft.js": "glue" },
			"9".repeat(64),
		);
		await assert.rejects(
			publish(options(cdn, root)),
			/built from inputs 9{64}/,
		);
		assert.equal(cdn.objects.size, 0);
	}),
);

test(
	"the index stays unchanged while an editor is missing, but finished editors stay published",
	withArtifacts(async (root) => {
		const cdn = fakeCdn({ base: BASE, prefix: PREFIX });
		writeEditor(
			join(root, "editor-pdfcraft"),
			{ "craft.js": "glue" },
			FINGERPRINTS.pdfcraft,
		);
		await assert.rejects(
			publish(options(cdn, root)),
			/Not published at this commit: wordcraft/,
		);
		assert.ok(
			cdn.objects.has(
				`${PREFIX}/pdfcraft/${FINGERPRINTS.pdfcraft}/runtime.json`,
			),
		);
		assert.ok(!cdn.objects.has(`${PREFIX}/index.json`));
	}),
);

test("the commit must be a full SHA", async () => {
	const cdn = fakeCdn({ base: BASE, prefix: PREFIX });
	await assert.rejects(
		publish({ ...options(cdn), commit: "main" }),
		/full commit SHA/,
	);
});

test(
	"planning builds exactly the editors without a published runtime.json",
	withArtifacts(async (root) => {
		const cdn = fakeCdn({ base: BASE, prefix: PREFIX });
		writeEditor(
			join(root, "editor-pdfcraft"),
			{ "craft.js": "glue" },
			FINGERPRINTS.pdfcraft,
		);
		writeEditor(
			join(root, "editor-wordcraft"),
			{ "w.js": "w" },
			FINGERPRINTS.wordcraft,
		);
		const published = async (url) =>
			(await cdn.fetch(url, { method: "HEAD" })).ok;
		assert.deepEqual(
			(await plan({ base: BASE, ids, fingerprint, published })).editors,
			ids,
		);
		await publish(options(cdn, root));
		assert.deepEqual(await plan({ base: BASE, ids, fingerprint, published }), {
			editors: [],
			fingerprints: FINGERPRINTS,
		});
		const changed = (id) =>
			id === "wordcraft" ? "3".repeat(64) : FINGERPRINTS[id];
		assert.deepEqual(
			(await plan({ base: BASE, ids, fingerprint: changed, published }))
				.editors,
			["wordcraft"],
		);
	}),
);
