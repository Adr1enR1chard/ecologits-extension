/**
 * Path patterns of a reply endpoint, generalised across the requests the recorder saw: a segment
 * that differs between requests, or that looks like an id, becomes `[^/]+`.
 */

/** A UUID, a long hex or numeric id, or a long token mixing letters and digits. */
function looksLikeId(segment: string): boolean {
    return (
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(segment) ||
        /^[0-9a-f]{12,}$/i.test(segment) ||
        /^\d{4,}$/.test(segment) ||
        (segment.length >= 10 &&
            /\d/.test(segment) &&
            /[a-z]/i.test(segment) &&
            /^[\w-]+$/.test(segment))
    );
}

function escapeRegExp(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Regexes, as source, matching every path, one per number of segments. */
export function generalisePaths(paths: readonly string[]): string[] {
    const byLength = new Map<number, string[][]>();
    for (const path of new Set(paths)) {
        const segments = path.split("/");
        byLength.set(segments.length, [...(byLength.get(segments.length) ?? []), segments]);
    }
    return [...byLength.values()].map((group) => {
        const first = group[0]!;
        const pattern = first.map((segment, i) =>
            group.some((other) => other[i] !== segment) || looksLikeId(segment)
                ? "[^/]+"
                : escapeRegExp(segment),
        );
        return `^${pattern.join("/")}$`;
    });
}
