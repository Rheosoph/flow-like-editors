import assert from "node:assert/strict";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	editorFingerprint,
	editorIds,
	repositoryRoot,
	repositoryToolchain,
} from "./fingerprint.mjs";

function copyRepository() {
	const root = mkdtempSync(join(tmpdir(), "editors-fingerprint-"));
	for (const path of [
		"packages/craft-viewers",
		"packages/wordcraft",
		"rust-toolchain.toml",
	])
		cpSync(join(repositoryRoot, path), join(root, path), {
			recursive: true,
			filter: (source) => !source.includes("node_modules"),
		});
	return root;
}

test("every pinned Craft runtime and WordCraft is an editor", () => {
	const ids = editorIds();
	assert.equal(ids[0], "wordcraft");
	assert.ok(ids.includes("pdfcraft") && ids.includes("vectorcraft"));
	assert.ok(!ids.includes("license-data"));
});

test("fingerprints follow build inputs, not tests", () => {
	const root = copyRepository();
	try {
		const before = {
			pdfcraft: editorFingerprint("pdfcraft", { root }),
			wordcraft: editorFingerprint("wordcraft", { root }),
		};
		writeFileSync(
			join(root, "packages/craft-viewers/host.test.mjs"),
			"// changed test",
		);
		assert.equal(editorFingerprint("pdfcraft", { root }), before.pdfcraft);

		writeFileSync(
			join(root, "packages/craft-viewers/pdfcraft/upstream.json"),
			"{}",
		);
		assert.notEqual(editorFingerprint("pdfcraft", { root }), before.pdfcraft);
		assert.equal(editorFingerprint("wordcraft", { root }), before.wordcraft);

		writeFileSync(
			join(root, "packages/craft-viewers/wasm-linker.mjs"),
			"// changed linker",
		);
		assert.notEqual(editorFingerprint("wordcraft", { root }), before.wordcraft);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("the toolchain comes from rust-toolchain.toml unless RUSTUP_TOOLCHAIN overrides it", () => {
	assert.match(
		repositoryToolchain(repositoryRoot, {}),
		/^(stable|beta|nightly|\d)/,
	);
	assert.equal(
		repositoryToolchain(repositoryRoot, { RUSTUP_TOOLCHAIN: "stable" }),
		"stable",
	);
	assert.notEqual(
		editorFingerprint("gridcraft", { env: { RUSTUP_TOOLCHAIN: "stable" } }),
		editorFingerprint("gridcraft", { env: { RUSTUP_TOOLCHAIN: "nightly" } }),
	);
});

test("unknown editors are rejected", () => {
	assert.throws(() => editorFingerprint("notacraft"), /Unknown editor/);
});
