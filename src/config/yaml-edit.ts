/**
 * Small in-place YAML scalar editor.
 *
 * The config files under `eval/config` are handwritten and carry the reasoning for each knob
 * next to it. A parse-and-stringify round trip would delete every one of those comments, so the
 * console edits the exact lines it owns instead: only the value after `key:` changes, everything
 * else in the file stays byte-identical.
 *
 * Scope is deliberately narrow — one level deep, scalar values only. Anything more creative
 * (lists, nested maps, anchors) should be edited by hand, and the caller re-validates by parsing
 * the result, so a mistake here surfaces as a schema error rather than a silently mangled file.
 */

export interface SectionEditResult {
    text: string;
    /** Keys whose existing line was rewritten. */
    changed: string[];
    /** Keys that were not present and were appended to the section. */
    added: string[];
}

function formatScalar(value: string | number | boolean): string {
    if (typeof value === "boolean") return value ? "true" : "false";
    if (typeof value === "number") {
        if (!Number.isFinite(value)) throw new Error(`不能写入非有限数值：${value}`);
        return String(value);
    }
    // A bare string that would be re-read as something else (or breaks the line) gets quoted.
    const needsQuote = value === "" || /^[\s]|[\s]$|^[-?:,[\]{}#&*!|>'"%@`]|: |\s#|[\n\r]/.test(value);
    return needsQuote ? JSON.stringify(value) : value;
}

/** Splits `  key: 1.0  # 说明` into the part before the value and the trailing comment. */
function splitTrailingComment(value: string): { value: string; comment: string } {
    const match = /^(\s*)(.*?)(\s+#.*)$/.exec(value);
    if (!match) return { value, comment: "" };
    // A `#` inside a quoted string is data, not a comment.
    const body = match[2] ?? "";
    const quotes = (body.match(/"/g) ?? []).length + (body.match(/'/g) ?? []).length;
    if (quotes % 2 === 1) return { value, comment: "" };
    return { value: match[1] ?? "", comment: match[3] ?? "" };
}

/**
 * Rewrites (or appends) scalar keys directly under the top-level `section:` key.
 *
 * @param indent how many spaces the section's children use in this file (2 for our configs).
 */
export function setSectionScalars(
    text: string,
    section: string,
    values: Record<string, string | number | boolean>,
    indent = 2,
): SectionEditResult {
    const lines = text.split(/\r?\n/);
    const headerPattern = new RegExp(`^${section}:\\s*(#.*)?$`);
    const start = lines.findIndex((line) => headerPattern.test(line));
    if (start < 0) throw new Error(`配置里找不到顶层键 ${section}:`);

    // The block ends at the next line that starts in column 0 and is neither blank nor a comment.
    let end = lines.length;
    for (let index = start + 1; index < lines.length; index += 1) {
        const line = lines[index] ?? "";
        if (!line.trim()) continue;
        if (/^\s/.test(line)) continue;
        if (/^#/.test(line)) continue;
        end = index;
        break;
    }

    const changed: string[] = [];
    const added: string[] = [];
    const childPattern = new RegExp(`^(\\s{${indent}})([A-Za-z0-9_]+):(.*)$`);

    const pending = new Map(Object.entries(values));
    let lastChild = start;
    for (let index = start + 1; index < end; index += 1) {
        const line = lines[index] ?? "";
        const match = childPattern.exec(line);
        if (match) lastChild = index;
        if (!match) continue;
        const key = match[2]!;
        const current = pending.get(key);
        if (current === undefined) continue;
        const prefix = `${match[1]}${key}:`;
        const { comment } = splitTrailingComment(match[3] ?? "");
        lines[index] = `${prefix} ${formatScalar(current)}${comment}`;
        changed.push(key);
        pending.delete(key);
    }

    for (const [key, value] of pending) {
        const line = `${" ".repeat(indent)}${key}: ${formatScalar(value)}`;
        lastChild += 1;
        lines.splice(lastChild, 0, line);
        added.push(key);
    }

    return { text: lines.join("\n"), changed, added };
}
