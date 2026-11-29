import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { promisify } from "node:util";

// Cloudflare's browser integrity check rejects clients without a User-Agent.
export const USER_AGENT = "flow-like-editors-publisher/1";
export const IMMUTABLE = "public, max-age=31536000, immutable";
export const REVALIDATE = "no-cache, max-age=0, must-revalidate";
// The edge can keep a 404 it served before an upload for a few minutes.
export const NOT_FOUND_ATTEMPTS = 9;
export const NOT_FOUND_RETRY_MS = 30_000;
// Uploads in flight at once. Each one is an aws CLI process plus a read-back.
export const UPLOAD_CONCURRENCY = 16;

const TEXT = "charset=utf-8";
const TYPES = [
	[/\.m?js$/, `text/javascript; ${TEXT}`],
	[/\.json$/, "application/json"],
	[/\.html?$/, `text/html; ${TEXT}`],
	[/\.css$/, `text/css; ${TEXT}`],
	[/\.wasm$/, "application/wasm"],
	[/\.svg$/, "image/svg+xml"],
	[/\.png$/, "image/png"],
	[/\.woff2$/, "font/woff2"],
	[/\.(ttf|otf)$/, "font/ttf"],
	[/\.(txt|md|toml|ts|rs)$/, `text/plain; ${TEXT}`],
	[
		/(^|\/)(LICENSE|NOTICE|COPYING|COPYRIGHT|AUTHORS|PATENTS)[^/.]*$/i,
		`text/plain; ${TEXT}`,
	],
];

/** Chunked WASM and source archives are opaque bytes the loaders decode themselves. */
export function contentType(path) {
	return (
		TYPES.find(([pattern]) => pattern.test(path))?.[1] ||
		"application/octet-stream"
	);
}

export function sha256(bytes) {
	return createHash("sha256").update(bytes).digest("hex");
}

/** Subresource Integrity value for `fetch(url, { integrity })`. */
export function integrity(bytes) {
	return `sha256-${createHash("sha256").update(bytes).digest("base64")}`;
}

export function publicBase(value) {
	const url = new URL(value);
	if (
		url.protocol !== "https:" ||
		url.username ||
		url.password ||
		url.search ||
		url.hash ||
		value.endsWith("/")
	)
		throw new Error(
			`The public base must be a plain HTTPS prefix without a trailing slash: ${value}`,
		);
	return value;
}

export function filesBelow(directory) {
	return readdirSync(directory, { recursive: true })
		.map((name) => join(directory, name))
		.filter((path) => statSync(path).isFile())
		.map((path) => relative(directory, path).split(sep).join("/"))
		.sort();
}

/** The checked contents of one built editor: its runtime.json lists every other file. */
export function readEditor(directory) {
	const runtimeBytes = readFileSync(join(directory, "runtime.json"));
	const runtime = JSON.parse(runtimeBytes);
	if (!/^[a-f0-9]{64}$/.test(runtime.fingerprint || ""))
		throw new Error(`${directory}/runtime.json has no build fingerprint.`);
	const listed = Object.keys(runtime.files || {}).sort();
	const present = filesBelow(directory).filter(
		(name) => name !== "runtime.json",
	);
	const unlisted = present.filter((name) => !(name in runtime.files));
	const missing = listed.filter((name) => !present.includes(name));
	if (unlisted.length || missing.length)
		throw new Error(
			`${directory} does not match its runtime.json (unlisted: ${unlisted.join(", ") || "none"}; missing: ${missing.join(", ") || "none"}).`,
		);
	const files = listed.map((name) => {
		const bytes = readFileSync(join(directory, name));
		if (sha256(bytes) !== runtime.files[name])
			throw new Error(
				`${directory}/${name} differs from its runtime.json hash.`,
			);
		return {
			name,
			path: join(directory, name),
			size: bytes.byteLength,
			sha256: runtime.files[name],
		};
	});
	return { runtime, runtimeBytes, files };
}

const execFileAsync = promisify(execFile);
const runAsync = async (file, args, options) =>
	(await execFileAsync(file, args, options)).stdout;

/** An S3-compatible bucket reached through the aws CLI (Cloudflare R2 in production). */
export class ObjectStore {
	constructor({ bucket, endpoint, run = runAsync }) {
		if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket || ""))
			throw new Error(`Invalid bucket name: ${bucket}`);
		this.bucket = bucket;
		this.endpoint = endpoint || undefined;
		this.run = run;
	}

	async command(operation, args) {
		const command = [
			"--no-cli-pager",
			"--output",
			"json",
			...(this.endpoint ? ["--endpoint-url", this.endpoint] : []),
			"s3api",
			operation,
			"--bucket",
			this.bucket,
			...args,
		];
		try {
			const output = await this.run("aws", command, {
				encoding: "utf8",
				maxBuffer: 16 * 1024 * 1024,
			});
			return JSON.parse(output || "{}");
		} catch (error) {
			const stderr = String(error.stderr || "");
			if (/\(404\)|Not Found|NoSuchKey/.test(stderr)) return null;
			if (/\(412\)|PreconditionFailed/.test(stderr))
				throw Object.assign(new Error("The object already exists."), {
					code: "EEXIST",
				});
			// Provider errors can echo endpoint credentials; report only the operation.
			throw new Error(
				`S3 ${operation} failed for ${args[args.indexOf("--key") + 1] || this.bucket}; check the publisher credentials and bucket.`,
			);
		}
	}

	async exists(key) {
		return (await this.command("head-object", ["--key", key])) !== null;
	}

	async put(
		key,
		path,
		{ cacheControl = IMMUTABLE, onlyIfMissing = false } = {},
	) {
		await this.command("put-object", [
			"--key",
			key,
			"--body",
			path,
			"--content-type",
			contentType(key),
			"--cache-control",
			cacheControl,
			...(onlyIfMissing ? ["--if-none-match", "*"] : []),
		]);
	}
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs `task` for every item with at most `limit` in flight. After the first
 * failure no new items start, and the returned promise rejects with that error.
 */
export async function eachLimit(items, limit, task) {
	let next = 0;
	let failed = false;
	const worker = async () => {
		while (!failed && next < items.length) {
			const item = items[next++];
			try {
				await task(item);
			} catch (error) {
				failed = true;
				throw error;
			}
		}
	};
	const workers = Math.max(1, Math.min(limit, items.length));
	await Promise.all(Array.from({ length: workers }, worker));
}

/** Downloads a published object anonymously and checks it is exactly `expected`. */
export async function readBack(
	url,
	expected,
	{
		fetch = globalThis.fetch,
		wait = sleep,
		attempts = NOT_FOUND_ATTEMPTS,
	} = {},
) {
	for (let attempt = 1; ; attempt++) {
		const response = await fetch(url, {
			headers: { "User-Agent": USER_AGENT, "Cache-Control": "no-cache" },
			redirect: "error",
		});
		if (response.status === 404 && attempt < attempts) {
			await wait(NOT_FOUND_RETRY_MS);
			continue;
		}
		if (!response.ok)
			throw new Error(`The CDN answered HTTP ${response.status} for ${url}.`);
		const bytes = Buffer.from(await response.arrayBuffer());
		if (bytes.byteLength !== expected.size || sha256(bytes) !== expected.sha256)
			throw new Error(
				`The CDN serves different bytes for ${url} (${bytes.byteLength} of ${expected.size} bytes).`,
			);
		return bytes;
	}
}

/** Whether an editor build is already published, by the presence of its runtime.json. */
export async function isPublished(url, { fetch = globalThis.fetch } = {}) {
	const response = await fetch(url, {
		method: "HEAD",
		headers: { "User-Agent": USER_AGENT, "Cache-Control": "no-cache" },
		redirect: "error",
	});
	if (response.status === 404) return false;
	if (response.ok) return true;
	throw new Error(`The CDN answered HTTP ${response.status} for ${url}.`);
}
