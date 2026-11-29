import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { editorIds, repositoryRoot } from "./editors.mjs";
import { hashLicenseInputs } from "./licenses.mjs";

export { editorIds, repositoryRoot };

const WORDCRAFT_INPUTS = [
	"upstream.json",
	"host.rs",
	"../craft-viewers/live-mcp.mjs",
	"../craft-viewers/live-mcp.rs",
	"../craft-viewers/mcp-policy.rs",
	"../craft-viewers/mcp.mjs",
	"host.js",
	"protocol.mjs",
	"index.html",
	"build-web.mjs",
];
const WORDCRAFT_SHARED_INPUTS = [
	"packages/craft-viewers/build-tools.mjs",
	"packages/craft-viewers/build-lock.mjs",
	"packages/craft-viewers/build-cache.mjs",
	"packages/craft-viewers/build-timings.mjs",
	"packages/craft-viewers/wasm-startup.mjs",
	"packages/craft-viewers/inventory-patch.mjs",
	"packages/craft-viewers/codec-policy.mjs",
	"packages/craft-viewers/wasm-linker.mjs",
	"packages/craft-viewers/fingerprint.mjs",
	"rust-toolchain.toml",
];

export function repositoryToolchain(root = repositoryRoot, env = process.env) {
	const toolchain =
		env.RUSTUP_TOOLCHAIN ||
		readFileSync(join(root, "rust-toolchain.toml"), "utf8").match(
			/^channel\s*=\s*"([^"]+)"/m,
		)?.[1];
	if (!toolchain)
		throw new Error("The repository Rust toolchain is not configured.");
	return toolchain;
}

// Tests do not change what a build produces, so they do not change where it is published.
const isBuildInput = (name) => !name.endsWith(".test.mjs");

function craftFingerprint(root, id, toolchain) {
	const suite = join(root, "packages/craft-viewers");
	const hash = createHash("sha256").update(toolchain);
	for (const base of [join(suite, id), suite]) {
		for (const name of readdirSync(base).sort()) {
			const path = join(base, name);
			if (!statSync(path).isFile() || !isBuildInput(name)) continue;
			hash.update(path.slice(root.length)).update(readFileSync(path));
		}
	}
	hash
		.update("rust-toolchain.toml")
		.update(readFileSync(join(root, "rust-toolchain.toml")));
	hashLicenseInputs(hash);
	return hash.digest("hex");
}

function wordcraftFingerprint(root, toolchain) {
	const directory = join(root, "packages/wordcraft");
	const hash = createHash("sha256").update(toolchain);
	for (const name of WORDCRAFT_INPUTS)
		hash.update(name).update(readFileSync(join(directory, name)));
	for (const name of WORDCRAFT_SHARED_INPUTS)
		hash.update(name).update(readFileSync(join(root, name)));
	hashLicenseInputs(hash);
	return hash.digest("hex");
}

/** The build-input hash that names an editor's published directory on the CDN. */
export function editorFingerprint(
	id,
	{ root = repositoryRoot, env = process.env } = {},
) {
	if (!editorIds(root).includes(id)) throw new Error(`Unknown editor ${id}.`);
	const toolchain = repositoryToolchain(root, env);
	return id === "wordcraft"
		? wordcraftFingerprint(root, toolchain)
		: craftFingerprint(root, id, toolchain);
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	const ids = process.argv.slice(2);
	const fingerprints = Object.fromEntries(
		(ids.length ? ids : editorIds()).map((id) => [id, editorFingerprint(id)]),
	);
	console.log(JSON.stringify(fingerprints, null, 2));
}
