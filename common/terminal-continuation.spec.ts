import { describe, expect, it } from "vitest";
import { isShellContinuation, isShellInputComplete } from "./terminal-continuation";

describe("shell continuation detection", () => {
    it("treats ordinary commands as complete", () => {
        for (const line of [
            "",
            "dc ps ",
            "echo hi",
            "echo 'hi'",
            'echo "hi"',
            'echo "it\'s ok"',
            "echo $(date)",
            "echo $((1 + 2))",
            "echo a | grep a",
            "echo a && echo b",
            "echo a;",
            "sleep 1 &",
            "echo hi > out",
            "echo hi 2>&1",
            'echo hi # comment with "unclosed',
            "echo 'a\"b'",
            'echo "`date`"',
            "echo hi `date`",
        ]) {
            expect(isShellContinuation(line), JSON.stringify(line)).toBe(false);
            expect(isShellInputComplete(line), JSON.stringify(line)).toBe(true);
        }
    });

    it("detects unclosed quotes and backticks", () => {
        for (const line of ['echo "hi', "echo 'hi", "echo `date", 'echo "a\\"', `echo "unclosed 'still`]) {
            expect(isShellContinuation(line), JSON.stringify(line)).toBe(true);
        }
    });

    it("handles ANSI-C quoted strings with escaped quotes", () => {
        expect(isShellContinuation("echo $'it\\'s ok'")).toBe(false);
        expect(isShellContinuation("echo $'a\"b'")).toBe(false);
        expect(isShellContinuation("echo $'it\\'s")).toBe(true);
        expect(isShellContinuation('echo $"localized"')).toBe(false);
        expect(isShellContinuation("echo $'a\\nb'")).toBe(false);
    });

    it("detects trailing backslashes and unfinished operators", () => {
        for (const line of [
            "echo hi\\",
            "echo hi |",
            "echo hi ||",
            "echo hi &&",
            "echo hi |&",
            "echo hi >",
            "echo hi >>",
            "echo hi <",
            "echo hi <<<",
            "echo hi | # comment",
        ]) {
            expect(isShellContinuation(line), JSON.stringify(line)).toBe(true);
        }
    });

    it("tracks heredoc bodies until the delimiter line", () => {
        expect(isShellContinuation("cat <<EOF")).toBe(true);
        expect(isShellContinuation("cat <<EOF\nhello")).toBe(true);
        expect(isShellContinuation("cat <<EOF\nhello\nEOFX")).toBe(true);
        expect(isShellContinuation("cat <<'EOF'\nhello")).toBe(true);
        expect(isShellContinuation("cat <<EOF\nhello\nEOF")).toBe(false);
        expect(isShellContinuation("cat <<'EOF'\nhello\nEOF")).toBe(false);
        expect(isShellContinuation("cat <<\\EOF\nhello\nEOF")).toBe(false);
        expect(isShellContinuation("cat <<-EOF\n\thello\n\tEOF")).toBe(false);
        expect(isShellContinuation("cat <<-EOF\nhello\n  EOF")).toBe(true);
        expect(isShellContinuation("cat <<EOF\nhello\nEOF")).toBe(false);
        expect(isShellContinuation("cat <<EOF\nhello\nEOF\necho done")).toBe(false);
        expect(isShellContinuation("cat <<")).toBe(true);
    });

    it("detects unclosed subshells and command substitutions", () => {
        for (const line of ["(echo hi", "echo $(date", "echo $((1 + 2)"]) {
            expect(isShellContinuation(line), JSON.stringify(line)).toBe(true);
        }
        expect(isShellContinuation("(echo hi)")).toBe(false);
        expect(isShellContinuation("echo $(date)")).toBe(false);
    });

    it("handles escaped newlines between continuation lines", () => {
        expect(isShellContinuation("echo hi \\\\\n")).toBe(false);
        expect(isShellContinuation("echo hi \\\\\necho again")).toBe(false);
    });
});
