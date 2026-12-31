/**
 * Conservative shell input-continuation detection shared by the terminal
 * frontend (multi-line command state) and the backend (defensive fallback).
 *
 * Returns true when pressing Enter on the given text would leave the shell
 * waiting for more input (PS2 / heredoc body): unclosed quotes or command
 * substitution, an unescaped trailing backslash, an unfinished redirection or
 * control operator, or a heredoc whose delimiter has not been read yet.
 * False positives only disable completion until the next fresh prompt; false
 * negatives are avoided for the constructs handled here.
 *
 * Known limit: compound-command continuation keywords (`if ...; then`,
 * `for ...; do`, `case ... in`, `{`, `[[`) are not tracked; callers treat
 * such multi-line buffers conservatively after the first continuation line or
 * rely on the native shell Tab.
 */

interface PendingHeredoc {
    delimiter: string;
    stripTabs: boolean;
}

const WORD_BOUNDARY_PATTERN = /[\s;|&()<>]/;

function isCommentStart(line: string, index: number): boolean {
    if (line.charAt(index) !== "#") {
        return false;
    }
    return index === 0 || WORD_BOUNDARY_PATTERN.test(line.charAt(index - 1));
}

/** Read a heredoc delimiter word starting at index, returning its unquoted value and end offset. */
function readHeredocDelimiter(line: string, start: number): { delimiter: string; next: number } {
    let delimiter = "";
    let index = start;
    while (index < line.length) {
        const ch = line.charAt(index);
        if (/\s/.test(ch) || ";|&<>()".includes(ch)) {
            break;
        }
        if (ch === "'" || ch === '"') {
            const quote = ch;
            index += 1;
            while (index < line.length && line.charAt(index) !== quote) {
                if (quote === '"' && line.charAt(index) === "\\" && index + 1 < line.length) {
                    delimiter += line.charAt(index + 1);
                    index += 2;
                } else {
                    delimiter += line.charAt(index);
                    index += 1;
                }
            }
            if (index < line.length) {
                index += 1;
            }
            continue;
        }
        if (ch === "\\" && index + 1 < line.length) {
            delimiter += line.charAt(index + 1);
            index += 2;
            continue;
        }
        delimiter += ch;
        index += 1;
    }
    return { delimiter, next: index };
}

export function isShellContinuation(text: string): boolean {
    if (text.length === 0) {
        return false;
    }
    const quotes: Array<"'" | '"' | "`" | "ansi"> = [];
    const heredocs: PendingHeredoc[] = [];
    let parenDepth = 0;
    let pendingOperator = false;
    let continuationPending = false;
    let escaped = false;
    const lines = text.split("\n");

    for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
        const line = lines[lineIndex];
        const isLastLine = lineIndex === lines.length - 1;

        if (heredocs.length > 0) {
            const top = heredocs[0];
            const candidate = top.stripTabs ? line.replace(/^\t+/, "") : line;
            if (candidate === top.delimiter) {
                heredocs.shift();
            }
            continue;
        }

        let index = 0;
        while (index < line.length) {
            const ch = line.charAt(index);
            const quote = quotes[quotes.length - 1];

            if (quote === "'") {
                if (ch === "'") {
                    quotes.pop();
                }
                index += 1;
                continue;
            }

            if (quote === "ansi") {
                if (ch === "\\") {
                    index += 2;
                    continue;
                }
                if (ch === "'") {
                    quotes.pop();
                }
                index += 1;
                continue;
            }

            if (escaped) {
                escaped = false;
                index += 1;
                continue;
            }

            if (ch === "\\") {
                if (quote === '"') {
                    const next = line.charAt(index + 1);
                    if (next === "") {
                        escaped = true;
                        index += 1;
                        continue;
                    }
                    if (next === '"' || next === "\\" || next === "$" || next === "`") {
                        index += 2;
                        continue;
                    }
                    index += 1;
                    continue;
                }
                if (index + 1 >= line.length) {
                    escaped = true;
                    index += 1;
                    continue;
                }
                index += 2;
                continue;
            }

            if (quote === "`") {
                if (ch === "`") {
                    quotes.pop();
                } else if (ch === "'") {
                    quotes.push("'");
                } else if (ch === '"') {
                    quotes.push('"');
                }
                index += 1;
                continue;
            }

            if (quote === '"') {
                if (ch === '"') {
                    quotes.pop();
                } else if (ch === "`") {
                    quotes.push("`");
                }
                index += 1;
                continue;
            }

            if (isCommentStart(line, index)) {
                break;
            }
            if (ch === "$" && line.charAt(index + 1) === "'") {
                quotes.push("ansi");
                pendingOperator = false;
                index += 2;
                continue;
            }
            if (ch === "$" && line.charAt(index + 1) === '"') {
                quotes.push('"');
                pendingOperator = false;
                index += 2;
                continue;
            }
            if (ch === "'") {
                quotes.push("'");
                pendingOperator = false;
                index += 1;
                continue;
            }
            if (ch === '"') {
                quotes.push('"');
                pendingOperator = false;
                index += 1;
                continue;
            }
            if (ch === "`") {
                quotes.push("`");
                pendingOperator = false;
                index += 1;
                continue;
            }
            if (ch === "$" && line.charAt(index + 1) === "(") {
                parenDepth += 1;
                pendingOperator = false;
                index += 2;
                continue;
            }
            if (ch === "(") {
                parenDepth += 1;
                pendingOperator = false;
                index += 1;
                continue;
            }
            if (ch === ")") {
                if (parenDepth > 0) {
                    parenDepth -= 1;
                }
                pendingOperator = false;
                index += 1;
                continue;
            }
            if (ch === "<" && line.charAt(index + 1) === "<" && line.charAt(index + 2) !== "<") {
                let cursor = index + 2;
                let stripTabs = false;
                if (line.charAt(cursor) === "-") {
                    stripTabs = true;
                    cursor += 1;
                }
                while (cursor < line.length && /\s/.test(line.charAt(cursor))) {
                    cursor += 1;
                }
                const { delimiter, next } = readHeredocDelimiter(line, cursor);
                if (delimiter.length === 0) {
                    pendingOperator = true;
                } else {
                    heredocs.push({ delimiter, stripTabs });
                    pendingOperator = false;
                }
                index = next;
                continue;
            }
            if (ch === "|" && line.charAt(index + 1) === "|") {
                pendingOperator = true;
                index += 2;
                continue;
            }
            if (ch === "|" && line.charAt(index + 1) === "&") {
                pendingOperator = true;
                index += 2;
                continue;
            }
            if (ch === "|") {
                pendingOperator = true;
                index += 1;
                continue;
            }
            if (ch === "&" && line.charAt(index + 1) === "&") {
                pendingOperator = true;
                index += 2;
                continue;
            }
            if (ch === "&" && line.charAt(index + 1) === ">") {
                pendingOperator = true;
                index += 2;
                continue;
            }
            if (ch === "&") {
                pendingOperator = false;
                index += 1;
                continue;
            }
            if (ch === ";") {
                pendingOperator = false;
                index += 1;
                continue;
            }
            if (ch === "<" || ch === ">") {
                if (ch === "<" && line.charAt(index + 1) === "<" && line.charAt(index + 2) === "<") {
                    pendingOperator = true;
                    index += 3;
                    continue;
                }
                if (ch === ">" && line.charAt(index + 1) === ">") {
                    pendingOperator = true;
                    index += 2;
                    continue;
                }
                pendingOperator = true;
                index += 1;
                continue;
            }
            if (/\s/.test(ch)) {
                index += 1;
                continue;
            }
            pendingOperator = false;
            index += 1;
        }

        if (escaped) {
            if (isLastLine) {
                continuationPending = true;
            } else {
                escaped = false;
            }
        }
    }

    return quotes.length > 0 || heredocs.length > 0 || parenDepth > 0 || pendingOperator || continuationPending;
}

/** True when the text is a complete shell command (Enter returns to a fresh prompt). */
export function isShellInputComplete(text: string): boolean {
    return !isShellContinuation(text);
}
