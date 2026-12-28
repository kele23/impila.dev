import { describe, expect, it } from "vitest";
import { parseDotenv } from "./dotenv";

describe("parseDotenv", () => {
    it("parses assignments, comments, export and CRLF", () => {
        const env = parseDotenv(
            [
                "# comment",
                "PORT=8080",
                "export HOST=127.0.0.1",
                "EMPTY=",
                "HASH=abc#123",
                "   INDENTED = spaced   ",
                "not a valid line",
                "1BAD=x",
            ].join("\r\n"),
        );
        expect(env).toEqual({
            PORT: "8080",
            HOST: "127.0.0.1",
            EMPTY: "",
            HASH: "abc#123",
            INDENTED: "spaced",
        });
    });

    it("handles quoted values with trailing comments and tabs", () => {
        const env = parseDotenv(
            [
                'export PORT="8080" # inline comment',
                "PLAIN=9090\t# tab comment",
                "SINGLE='a # b' # c",
                'ESCAPED="line\\nnext \\"quote\\" \\\\ slash"',
                'UNCLOSED="value # not a comment',
            ].join("\n"),
        );
        expect(env.PORT).toBe("8080");
        expect(env.PLAIN).toBe("9090");
        expect(env.SINGLE).toBe("a # b");
        expect(env.ESCAPED).toBe('line\nnext "quote" \\ slash');
        expect(env.UNCLOSED).toBe('"value');
    });

    it("returns an empty map for empty text", () => {
        expect(parseDotenv("")).toEqual({});
    });
});
