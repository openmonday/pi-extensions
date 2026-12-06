import type { Stats } from "node:fs";
import { lstat, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { createWriteToolDefinition, type WriteOperations } from "@earendil-works/pi-coding-agent";

export const MAX_COMPARABLE_WRITE_BYTES = 512_000;
export const MAX_WRITE_METADATA_ENTRIES = 100;

export type WriteExecutionMeta = {
	fileExistedBeforeWrite: boolean;
	previousContent?: string;
	diffUnavailableReason?: string;
	/** Tool execution duration (ms, including queue wait + disk write); absent means unknown and is not shown. */
	elapsedMs?: number;
	/** Resolved absolute path from official write tool (for undo rollback); absent if not recorded at snapshot time. */
	absolutePath?: string;
	/** Snapshot timestamp; used by undo to identify the "most recent write". */
	capturedAt?: number;
};

export class WriteExecutionMetadataStore {
	readonly entries = new Map<string, WriteExecutionMeta>();

	set(toolCallId: string, metadata: WriteExecutionMeta): void {
		this.entries.delete(toolCallId);
		this.entries.set(toolCallId, metadata);
		while (this.entries.size > MAX_WRITE_METADATA_ENTRIES) {
			const oldest = this.entries.keys().next().value;
			if (oldest === undefined) break;
			this.entries.delete(oldest);
		}
	}

	get(toolCallId: unknown): WriteExecutionMeta | undefined {
		return typeof toolCallId === "string" ? this.entries.get(toolCallId) : undefined;
	}

	delete(toolCallId: string): void {
		this.entries.delete(toolCallId);
	}

	clear(): void {
		this.entries.clear();
	}

	/**
	 * Most recent write with a snapshot (highest `capturedAt` with `absolutePath`).
	 * Used by the undo command to locate the rollback target; returns undefined if none.
	 */
	latestSnapshot(): { toolCallId: string; meta: WriteExecutionMeta } | undefined {
		let latest: { toolCallId: string; meta: WriteExecutionMeta } | undefined;
		for (const [toolCallId, meta] of this.entries) {
			if (typeof meta.absolutePath !== "string" || meta.absolutePath.length === 0) continue;
			if (
				!latest ||
				(meta.capturedAt ?? 0) > (latest.meta.capturedAt ?? 0) ||
				(meta.capturedAt === latest.meta.capturedAt && toolCallId > latest.toolCallId)
			) {
				latest = { toolCallId, meta };
			}
		}
		return latest;
	}

	/**
	 * Roll back the most recent write: restore snapshot content, or unlink if the file
	 * did not exist prior to the write. Returns `{ path, restoredBytes }` for feedback; throws on failure.
	 */
	async undoLatest(): Promise<{ path: string; restoredBytes: number } | undefined> {
		const latest = this.latestSnapshot();
		if (!latest) return undefined;
		const { toolCallId, meta } = latest;
		const path = meta.absolutePath!;
		if (meta.fileExistedBeforeWrite === false) {
			// File did not exist at snapshot time: created by write -> undo deletes it.
			await unlink(path);
			this.entries.delete(toolCallId);
			return { path, restoredBytes: 0 };
		}
		if (typeof meta.previousContent !== "string") {
			// No snapshot content (`diffUnavailableReason` branch): skip rollback to prevent data loss.
			return undefined;
		}
		await writeFile(path, meta.previousContent, "utf8");
		this.entries.delete(toolCallId);
		return { path, restoredBytes: Buffer.byteLength(meta.previousContent, "utf8") };
	}
}

async function capturePreviousContent(absolutePath: string): Promise<WriteExecutionMeta> {
	let info: Stats;
	try {
		info = await lstat(absolutePath);
	} catch (error: any) {
		if (error?.code === "ENOENT") return { fileExistedBeforeWrite: false };
		return {
			fileExistedBeforeWrite: true,
			diffUnavailableReason: "unable to inspect the previous file",
		};
	}

	if (!info.isFile()) {
		return {
			fileExistedBeforeWrite: true,
			diffUnavailableReason: "previous path is not a regular file",
		};
	}
	if (info.size > MAX_COMPARABLE_WRITE_BYTES) {
		return {
			fileExistedBeforeWrite: true,
			diffUnavailableReason: `previous file exceeds ${MAX_COMPARABLE_WRITE_BYTES} bytes`,
		};
	}

	try {
		const bytes = await readFile(absolutePath);
		const previousContent = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
		return { fileExistedBeforeWrite: true, previousContent };
	} catch {
		return {
			fileExistedBeforeWrite: true,
			diffUnavailableReason: "previous file is not comparable UTF-8 text",
		};
	}
}

export async function executeWriteWithMetadata(
	store: WriteExecutionMetadataStore,
	toolCallId: string,
	params: { path: string; content: string },
	signal: AbortSignal | undefined,
	cwd: string,
): Promise<{ content: Array<{ type: "text"; text: string }>; details: undefined }> {
	store.delete(toolCallId);
	// Override only captures pre-write snapshot: path resolution (including Windows `/mnt/<drive>`,
	// `/cygdrive/<drive>` translation), mkdir, mutation queue, and error messages all delegate
	// verbatim to Pi's official write tool.
	const startedAt = performance.now();
	// Record elapsed time after official write completes (for streaming write header; override does not reimplement disk write).
	const noteElapsed = () => {
		const meta = store.get(toolCallId);
		if (meta) meta.elapsedMs = performance.now() - startedAt;
	};
	const definition = createWriteToolDefinition(cwd, {
		operations: writeSnapshotOperations(store, toolCallId, signal),
	}) as any;
	try {
		await definition.execute(toolCallId, params, signal, undefined, { cwd });
		noteElapsed();
		return writeSuccessResult(params);
	} catch (error) {
		// File already hit disk and only the post-write abort check threw: preserve "file modified = success".
		if (store.get(toolCallId) && signal?.aborted) {
			noteElapsed();
			return writeSuccessResult(params);
		}
		store.delete(toolCallId);
		throw error;
	}
}

/** Official write disk operations: receives official resolved absolute path so snapshot matches real disk write. */
function writeSnapshotOperations(
	store: WriteExecutionMetadataStore,
	toolCallId: string,
	signal: AbortSignal | undefined,
): WriteOperations {
	return {
		mkdir: (dir) => mkdir(dir, { recursive: true }).then(() => {}),
		writeFile: async (absolutePath, content) => {
			store.delete(toolCallId);
			const metadata = await capturePreviousContent(absolutePath);
			// Official tool only checks abort before entering operations (synchronously prior to this call);
			// handle aborts during snapshot read here by throwing without writing or storing metadata.
			if (signal?.aborted) throw new Error("Operation aborted");
			await writeFile(absolutePath, content, "utf8");
			// Write succeeded: store snapshot immediately so later aborts cannot mark this write failed.
			// Record absolutePath + capturedAt so undo can roll back the most recent write.
			store.set(toolCallId, {
				...metadata,
				absolutePath,
				capturedAt: Date.now(),
			});
		},
	};
}

function writeSuccessResult(params: { path: string; content: string }): {
	content: Array<{ type: "text"; text: string }>;
	details: undefined;
} {
	return {
		content: [
			{
				type: "text",
				text: `Successfully wrote ${Buffer.byteLength(params.content, "utf8")} bytes to ${params.path}`,
			},
		],
		details: undefined,
	};
}
