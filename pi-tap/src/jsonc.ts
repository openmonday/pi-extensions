// JSONC helpers: parse with comments, and edit a value in place so comments and
// untouched formatting survive. Inserted values are printed compactly
// (short primitive arrays and tiny objects stay on one line, like hand-written config).
import { applyEdits, findNodeAtLocation, getNodePath, getNodeValue, modify, type Node, parse, parseTree, printParseErrorCode, type JSONPath, type ParseError } from "jsonc-parser";

export type { JSONPath };

export function parseJsonc<T = unknown>(text: string, source = "JSON"): T {
  const errors: ParseError[] = [];
  const data = parse(text, errors, { allowTrailingComma: true, disallowComments: false });
  if (errors.length) {
    const e = errors[0];
    const line = text.slice(0, e.offset).split("\n").length;
    throw new Error(`${source}: ${printParseErrorCode(e.error)} at line ${line}`);
  }
  return data as T;
}

export function detectIndent(text: string): string {
  const m = /^([ \t]+)\S/m.exec(text);
  return m ? m[1] : "  ";
}

const isPrimitive = (v: unknown) => v === null || typeof v !== "object";

export function stringifyCompact(value: unknown, indent = "", step = "  ", eol = "\n", maxWidth = 100): string {
  const render = (v: unknown, ind: string): string => {
    if (isPrimitive(v)) return JSON.stringify(v) ?? "null";
    if (Array.isArray(v)) {
      if (!v.length) return "[]";
      if (v.every(isPrimitive)) {
        const inline = `[${v.map((x) => JSON.stringify(x)).join(", ")}]`;
        if (ind.length + inline.length <= maxWidth) return inline;
      }
      return `[${eol}${v.map((x) => ind + step + render(x, ind + step)).join(`,${eol}`)}${eol}${ind}]`;
    }
    const entries = Object.entries(v as Record<string, unknown>).filter(([, x]) => x !== undefined);
    if (!entries.length) return "{}";
    if (entries.length <= 2 && entries.every(([, x]) => isPrimitive(x))) {
      const inline = `{ ${entries.map(([k, x]) => `${JSON.stringify(k)}: ${JSON.stringify(x)}`).join(", ")} }`;
      if (inline.length <= 60) return inline;
    }
    return `{${eol}${entries.map(([k, x]) => `${ind + step}${JSON.stringify(k)}: ${render(x, ind + step)}`).join(`,${eol}`)}${eol}${ind}}`;
  };
  return render(value, indent);
}

function lineIndent(text: string, offset: number): string {
  const lineStart = text.lastIndexOf("\n", offset - 1) + 1;
  return /^[ \t]*/.exec(text.slice(lineStart))![0];
}

/** Offset used for indentation: a property's key when the node is a property value. */
const anchor = (node: Node) => (node.parent?.type === "property" ? node.parent.offset : node.offset);

/**
 * Set (or remove, with `undefined`) the value at `path`. Only the touched value is
 * re-printed; comments and formatting elsewhere survive. Missing parents are created.
 */
export function setJsonValue(text: string, path: JSONPath, value: unknown): string {
  const step = detectIndent(text);
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const render = (v: unknown, indent: string) => stringifyCompact(v, indent, step, eol);
  const root = parseTree(text);
  if (!path.length || !root) return value === undefined ? text : `${render(value, "")}${eol}`;
  if (value === undefined) return findNodeAtLocation(root, path) ? applyEdits(text, modify(text, path, undefined, {})) : text;

  const node = findNodeAtLocation(root, path);
  if (node) return text.slice(0, node.offset) + render(value, lineIndent(text, anchor(node))) + text.slice(node.offset + node.length);

  const parentPath = path.slice(0, -1);
  const key = path[path.length - 1];
  const parent = parentPath.length ? findNodeAtLocation(root, parentPath) : root;
  if (!parent) return setJsonValue(text, parentPath, typeof key === "number" ? [value] : { [key]: value });
  if (parent.type !== "object" || typeof key !== "string") return applyEdits(text, modify(text, path, value, {}));

  const parentIndent = lineIndent(text, anchor(parent));
  const children = parent.children ?? [];
  const last = children[children.length - 1];
  if (!last) {
    const inner = parentIndent + step;
    return text.slice(0, parent.offset) + `{${eol}${inner}${JSON.stringify(key)}: ${render(value, inner)}${eol}${parentIndent}}` + text.slice(parent.offset + parent.length);
  }
  if (!text.slice(parent.offset, last.offset).includes("\n")) {
    // Inline object: re-print the outermost single-line container around it.
    let target = parent;
    for (;;) {
      const container = target.parent?.type === "property" ? target.parent.parent : target.parent;
      if (!container || container === root || text.slice(container.offset, container.offset + container.length).includes("\n")) break;
      target = container;
    }
    const targetPath = getNodePath(target);
    const raw = applyEdits(text, modify(text, path, value, {}));
    const node = findNodeAtLocation(parseTree(raw)!, targetPath)!;
    return raw.slice(0, node.offset) + render(getNodeValue(node), lineIndent(raw, anchor(node))) + raw.slice(node.offset + node.length);
  }
  const indent = lineIndent(text, last.offset);
  const end = last.offset + last.length;
  return `${text.slice(0, end)},${eol}${indent}${JSON.stringify(key)}: ${render(value, indent)}${text.slice(end)}`;
}

export function applyJsonEdits(text: string, edits: Array<[JSONPath, unknown]>): string {
  return edits.reduce((acc, [path, value]) => setJsonValue(acc, path, value), text);
}
