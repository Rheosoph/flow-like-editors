import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
	editorFingerprint,
	editorIds,
} from "../packages/craft-viewers/fingerprint.mjs";
import { isPublished, publicBase } from "./cdn.mjs";

/** Editors whose current fingerprint has no published runtime.json yet. */
export async function plan({
	base,
	ids = editorIds(),
	fingerprint = editorFingerprint,
	published = isPublished,
}) {
	const prefix = publicBase(base);
	const fingerprints = {};
	const editors = [];
	for (const id of ids) {
		fingerprints[id] = fingerprint(id);
		if (!(await published(`${prefix}/${id}/${fingerprints[id]}/runtime.json`)))
			editors.push(id);
	}
	return { editors, fingerprints };
}

async function main() {
	const { values } = parseArgs({ options: { base: { type: "string" } } });
	if (!values.base) throw new Error("Pass --base with the public CDN prefix.");
	const result = await plan({ base: values.base });
	for (const [id, fingerprint] of Object.entries(result.fingerprints))
		console.log(
			`${result.editors.includes(id) ? "build    " : "published"} ${id} ${fingerprint}`,
		);
	if (process.env.GITHUB_OUTPUT)
		appendFileSync(
			process.env.GITHUB_OUTPUT,
			`editors=${JSON.stringify(result.editors)}\nany=${result.editors.length > 0}\n`,
		);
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
