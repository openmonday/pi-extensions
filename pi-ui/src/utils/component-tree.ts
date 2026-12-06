/**
 * Shared recursive component tree traversal.
 *
 * Consolidates the identical "children + getMountedRoots + seen cycle guard"
 * traversal previously duplicated across renderer modules (compact-mode,
 * message-display, transcript-refresh, grouping, and mouse/packets).
 *
 * `visitor` is invoked once per non-array object node; returning `false` stops
 * descending into that node's children and mounted roots (matching prior early-return semantics).
 */
export function walkComponentTree(root: any, visitor: (value: any) => unknown): void {
	const seen = new Set<any>();
	const visit = (value: any): void => {
		if (!value || typeof value !== "object" || seen.has(value)) return;
		seen.add(value);
		if (Array.isArray(value)) {
			for (const child of value) visit(child);
			return;
		}
		if (visitor(value) === false) return;
		const children = value.children;
		if (Array.isArray(children)) {
			for (const child of children) visit(child);
		}
		try {
			const mounted = value.getMountedRoots?.();
			if (Array.isArray(mounted)) {
				for (const root of mounted) visit(root);
			}
		} catch {
			// Lazy Proxy during renderer switches may temporarily lack mounted roots.
		}
	};
	visit(root);
}
