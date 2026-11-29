import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { sha256 } from "./cdn.mjs";

/** A built editor directory whose runtime.json lists `files`, for tests. */
export function writeEditor(directory, files, fingerprint = "a".repeat(64)) {
	mkdirSync(directory, { recursive: true });
	const hashes = {};
	for (const [name, contents] of Object.entries(files)) {
		mkdirSync(dirname(join(directory, name)), { recursive: true });
		writeFileSync(join(directory, name), contents);
		hashes[name] = sha256(Buffer.from(contents));
	}
	writeFileSync(
		join(directory, "runtime.json"),
		JSON.stringify({
			fingerprint,
			label: "Test",
			version: "1.0.0",
			repository: "https://example.invalid/editor.git",
			revision: "b".repeat(40),
			files: hashes,
		}),
	);
}

/** An in-memory bucket and the public CDN in front of it, for tests. */
export function fakeCdn({ base, prefix }) {
	const objects = new Map();
	const requests = [];
	const store = {
		objects,
		exists: async (key) => objects.has(key),
		async put(key, path, options = {}) {
			if (options.onlyIfMissing && objects.has(key))
				throw Object.assign(new Error("exists"), { code: "EEXIST" });
			objects.set(key, { bytes: readFileSync(path), ...options });
		},
	};
	const fetch = async (url, options = {}) => {
		requests.push({ url, ...options });
		const path = url
			.slice(base.length)
			.split("/")
			.map(decodeURIComponent)
			.join("/");
		const object = objects.get(`${prefix}${path}`);
		return {
			status: object ? 200 : 404,
			ok: Boolean(object),
			arrayBuffer: async () => object.bytes,
		};
	};
	return { store, fetch, objects, requests };
}
