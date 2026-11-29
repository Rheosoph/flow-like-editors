import { existsSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const repositoryRoot = resolve(
	dirname(fileURLToPath(import.meta.url)),
	"../..",
);

/** WordCraft and every Craft runtime with an upstream pin. */
export function editorIds(root = repositoryRoot) {
	const suite = join(root, "packages/craft-viewers");
	return [
		"wordcraft",
		...readdirSync(suite)
			.sort()
			.filter((id) => existsSync(join(suite, id, "upstream.json"))),
	];
}
