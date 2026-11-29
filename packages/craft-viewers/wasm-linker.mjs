import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	existsSync,
	linkSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

function rustOutput(command, args, env) {
	return execFileSync(command, args, {
		cwd: resolve(dirname(fileURLToPath(import.meta.url)), "../.."),
		encoding: "utf8",
		env,
		stdio: ["ignore", "pipe", "inherit"],
	}).trim();
}

// Some macOS Rust toolchains omit sysroot/lib from rust-lld's runtime search path.
export function rustLibraryEnvironment({
	env = process.env,
	platform = process.platform,
	probe = (command, args) => rustOutput(command, args, env),
	exists = existsSync,
} = {}) {
	if (platform !== "darwin") return {};
	const lib = join(probe(env.RUSTC || "rustc", ["--print", "sysroot"]), "lib");
	if (!exists(join(lib, "libLLVM.dylib"))) return {};
	const fallback =
		env.DYLD_FALLBACK_LIBRARY_PATH ??
		[join(env.HOME || homedir(), "lib"), "/usr/local/lib", "/usr/lib"].join(
			":",
		);
	return {
		DYLD_FALLBACK_LIBRARY_PATH: [
			...new Set([lib, ...fallback.split(":")]),
		].join(":"),
	};
}

export function wasmLinkerEnvironment({
	directory,
	contentAddressed = false,
	env = process.env,
	platform = process.platform,
	probe = (command, args) => rustOutput(command, args, env),
	exists = existsSync,
}) {
	if (env.CARGO_TARGET_WASM32_UNKNOWN_UNKNOWN_LINKER) return {};
	const libraries = rustLibraryEnvironment({ env, platform, probe, exists });
	if (!libraries.DYLD_FALLBACK_LIBRARY_PATH) return {};
	const targetLib = probe(env.RUSTC || "rustc", ["--print", "target-libdir"]);
	const linker = join(dirname(targetLib), "bin", "rust-lld");
	const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
	// macOS strips DYLD_* when a shell-based RUSTC_WRAPPER starts. Set the path
	// in the linker launcher so it reaches rust-lld even through those wrappers.
	const contents = `#!/bin/sh\nexport DYLD_FALLBACK_LIBRARY_PATH=${quote(libraries.DYLD_FALLBACK_LIBRARY_PATH)}\nexec ${quote(linker)} "$@"\n`;
	const wrapperDirectory = contentAddressed
		? resolve(directory, createHash("sha256").update(contents).digest("hex"))
		: directory;
	const wrapper = resolve(wrapperDirectory, "rust-lld");
	mkdirSync(wrapperDirectory, { recursive: true });
	if (contentAddressed) {
		if (!existsSync(wrapper)) {
			const temporary = `${wrapper}.${process.pid}.${randomUUID()}.tmp`;
			try {
				writeFileSync(temporary, contents, { mode: 0o755, flag: "wx" });
				try {
					// Publish the complete executable without replacing another builder's copy.
					linkSync(temporary, wrapper);
				} catch (error) {
					if (error.code !== "EEXIST") throw error;
				}
			} finally {
				rmSync(temporary, { force: true });
			}
		}
		if (readFileSync(wrapper, "utf8") !== contents)
			throw new Error(
				`The shared WebAssembly linker launcher was modified: ${wrapper}`,
			);
	} else {
		writeFileSync(wrapper, contents, { mode: 0o755 });
	}
	return { CARGO_TARGET_WASM32_UNKNOWN_UNKNOWN_LINKER: wrapper };
}
