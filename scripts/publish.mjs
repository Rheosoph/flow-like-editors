import {
	appendFileSync,
	existsSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
	editorFingerprint,
	editorIds,
} from "../packages/craft-viewers/fingerprint.mjs";
import {
	IMMUTABLE,
	ObjectStore,
	REVALIDATE,
	UPLOAD_CONCURRENCY,
	USER_AGENT,
	eachLimit,
	integrity,
	publicBase,
	readBack,
	readEditor,
	sha256,
} from "./cdn.mjs";

const encodePath = (name) => name.split("/").map(encodeURIComponent).join("/");

/** Built editors in a download of `editor-<id>` artifacts. */
export function builtEditors(artifacts) {
	if (!artifacts || !existsSync(artifacts)) return [];
	return readdirSync(artifacts, { withFileTypes: true })
		.filter((entry) => entry.isDirectory() && entry.name.startsWith("editor-"))
		.map((entry) => ({
			id: entry.name.slice("editor-".length),
			directory: join(artifacts, entry.name),
		}))
		.sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Uploads one editor under its fingerprint. Every file is read back before
 * runtime.json, so a published runtime.json always describes a complete editor.
 */
async function publishEditor({ id, directory }, context) {
	const { store, prefix, base, fingerprint, fetch, wait, log, concurrency } =
		context;
	const { runtime, runtimeBytes, files } = readEditor(directory);
	const expected = fingerprint(id);
	if (runtime.fingerprint !== expected)
		throw new Error(
			`${id} was built from inputs ${runtime.fingerprint}, but this commit's inputs are ${expected}.`,
		);
	const key = `${prefix}/${id}/${expected}`;
	const url = `${base}/${id}/${expected}`;
	if (await store.exists(`${key}/runtime.json`)) {
		// The index describes the published copy, which a rebuild need not match byte for byte.
		log(`${id} ${expected} is already published.`);
		return null;
	}
	await eachLimit(files, concurrency, async (file) => {
		await store.put(`${key}/${file.name}`, file.path, {
			cacheControl: IMMUTABLE,
		});
		await readBack(`${url}/${encodePath(file.name)}`, file, { fetch, wait });
	});
	try {
		await store.put(`${key}/runtime.json`, join(directory, "runtime.json"), {
			cacheControl: IMMUTABLE,
			onlyIfMissing: true,
		});
	} catch (error) {
		if (error.code !== "EEXIST") throw error;
		log(`${id} ${expected} was published concurrently; keeping that copy.`);
		return null;
	}
	await readBack(
		`${url}/runtime.json`,
		{ size: runtimeBytes.byteLength, sha256: sha256(runtimeBytes) },
		{ fetch, wait },
	);
	log(`${id} ${expected} published (${files.length + 1} files).`);
	return runtimeBytes;
}

async function publishedRuntime(url, fetch) {
	const response = await fetch(url, {
		headers: { "User-Agent": USER_AGENT, "Cache-Control": "no-cache" },
		redirect: "error",
	});
	if (response.status === 404) return null;
	if (!response.ok)
		throw new Error(`The CDN answered HTTP ${response.status} for ${url}.`);
	return Buffer.from(await response.arrayBuffer());
}

export async function publish({
	artifacts,
	base,
	prefix,
	store,
	commit,
	repository,
	ids = editorIds(),
	fingerprint = editorFingerprint,
	fetch = globalThis.fetch,
	wait,
	log = console.log,
	concurrency = UPLOAD_CONCURRENCY,
}) {
	const context = {
		store,
		prefix: prefix.replace(/^\/+|\/+$/g, ""),
		base: publicBase(base),
		fingerprint,
		fetch,
		wait,
		log,
		concurrency,
	};
	if (!/^[a-f0-9]{40}$/.test(commit || ""))
		throw new Error("Pass the full commit SHA the editors were built from.");
	const uploaded = new Map();
	for (const editor of builtEditors(artifacts)) {
		if (!ids.includes(editor.id))
			throw new Error(`Artifact for unknown editor ${editor.id}.`);
		uploaded.set(editor.id, await publishEditor(editor, context));
	}

	const editors = {};
	const missing = [];
	for (const id of ids) {
		const current = fingerprint(id);
		const url = `${context.base}/${id}/${current}`;
		const bytes =
			uploaded.get(id) ||
			(await publishedRuntime(`${url}/runtime.json`, fetch));
		if (!bytes) {
			missing.push(id);
			continue;
		}
		const runtime = JSON.parse(bytes);
		if (runtime.fingerprint !== current)
			throw new Error(
				`${url}/runtime.json names fingerprint ${runtime.fingerprint}.`,
			);
		editors[id] = {
			label: runtime.label,
			version: runtime.version,
			repository: runtime.repository,
			revision: runtime.revision,
			fingerprint: current,
			base: `${url}/`,
			runtime: {
				size: bytes.byteLength,
				sha256: sha256(bytes),
				integrity: integrity(bytes),
			},
		};
	}
	if (missing.length)
		throw new Error(
			`Not published at this commit: ${missing.join(", ")}. The index was left unchanged.`,
		);

	const index = {
		schema: 1,
		commit,
		repository,
		generatedAt: new Date().toISOString(),
		editors,
	};
	const scratch = mkdtempSync(join(tmpdir(), "flow-like-editors-index-"));
	try {
		const path = join(scratch, "index.json");
		const bytes = Buffer.from(`${JSON.stringify(index, null, 2)}\n`);
		writeFileSync(path, bytes);
		try {
			await store.put(`${context.prefix}/index/${commit}.json`, path, {
				cacheControl: IMMUTABLE,
				onlyIfMissing: true,
			});
			await readBack(
				`${context.base}/index/${commit}.json`,
				{ size: bytes.byteLength, sha256: sha256(bytes) },
				{ fetch, wait },
			);
		} catch (error) {
			if (error.code !== "EEXIST") throw error;
			log(`The index for ${commit} already exists; keeping it.`);
		}
		// The edge may serve the previous index.json for a while; consumers pin per-commit indexes.
		await store.put(`${context.prefix}/index.json`, path, {
			cacheControl: REVALIDATE,
		});
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
	log(`Index for ${commit}: ${Object.keys(editors).length} editors.`);
	return index;
}

async function main() {
	const { values } = parseArgs({
		options: {
			artifacts: { type: "string" },
			base: { type: "string" },
			bucket: { type: "string" },
			prefix: { type: "string" },
			endpoint: { type: "string" },
			commit: { type: "string" },
			repository: { type: "string" },
		},
	});
	for (const name of ["base", "bucket", "prefix", "commit"])
		if (!values[name]) throw new Error(`Pass --${name}.`);
	const index = await publish({
		artifacts: values.artifacts,
		base: values.base,
		prefix: values.prefix,
		commit: values.commit,
		repository: values.repository,
		store: new ObjectStore({
			bucket: values.bucket,
			endpoint: values.endpoint,
		}),
	});
	if (process.env.GITHUB_STEP_SUMMARY) {
		const rows = Object.entries(index.editors).map(
			([id, editor]) =>
				`| ${id} | ${editor.version} | \`${editor.revision.slice(0, 12)}\` | [${editor.fingerprint.slice(0, 12)}](${editor.base}runtime.json) |`,
		);
		appendFileSync(
			process.env.GITHUB_STEP_SUMMARY,
			`### Editors at ${index.commit.slice(0, 12)}\n\nIndex: ${values.base}/index/${index.commit}.json\n\n| Editor | Version | Upstream | Published |\n| --- | --- | --- | --- |\n${rows.join("\n")}\n`,
		);
	}
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	try {
		await main();
	} catch (error) {
		console.error(`::error::${error.message}`);
		process.exitCode = 1;
	}
}
