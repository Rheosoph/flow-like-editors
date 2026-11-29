import { join } from "node:path";
import {
	editorFingerprint,
	repositoryRoot,
} from "../packages/craft-viewers/fingerprint.mjs";
import { readEditor } from "./cdn.mjs";

const id = process.argv[2];
try {
	if (!id) throw new Error("Pass the editor to verify.");
	const { runtime, files } = readEditor(join(repositoryRoot, "dist", id));
	const expected = editorFingerprint(id);
	if (runtime.fingerprint !== expected)
		throw new Error(
			`dist/${id} was built from inputs ${runtime.fingerprint}, but the checkout's inputs are ${expected}.`,
		);
	const bytes = files.reduce((sum, file) => sum + file.size, 0);
	console.log(
		`dist/${id}: ${runtime.version} ${expected}, ${files.length + 1} files, ${(bytes / 1048576).toFixed(1)} MiB.`,
	);
} catch (error) {
	console.error(`::error::${error.message}`);
	process.exitCode = 1;
}
