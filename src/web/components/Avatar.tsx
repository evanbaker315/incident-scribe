/**
 * Initials in a tinted circle. The tint comes from a hash of the name, so the
 * same speaker keeps the same color in the header, transcript and chat.
 */
export function Avatar({ name, size = "md" }: { name: string; size?: "sm" | "md" }) {
    return (
        <span className={`avatar avatar-${size} avatar-tone-${toneFor(name)}`} aria-hidden="true">
            {initials(name)}
        </span>
    );
}

export function initials(name: string): string {
    const words = name
        .replace(/\(.*?\)/g, "")
        .split(/\s+/)
        .filter((word) => /[\p{L}\p{N}]/u.test(word));
    if (words.length === 0) return "?";
    const first = words[0][0] ?? "";
    const last = words.length > 1 ? (words[words.length - 1][0] ?? "") : (words[0][1] ?? "");
    return (first + last).toUpperCase();
}

function toneFor(name: string): number {
    let hash = 0;
    for (const char of name) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
    return (hash % 5) + 1;
}
