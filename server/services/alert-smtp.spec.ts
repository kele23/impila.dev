import { describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import type { Socket } from "node:net";
import { isValidOpsEmailAddress, OPS_EMAIL_MAX_BODY_BYTES, parseOpsEmailRecipients } from "../../common/ops-alerts";
import {
    buildEmailMessage,
    encodeEmailSubject,
    sanitizeEmailHeaderText,
    sendEmailAlert,
    SMTP_MAX_RESPONSE_BYTES,
    SMTP_MAX_RESPONSE_LINES,
    SMTP_MAX_RESPONSE_LINE_BYTES,
    SocketSmtpSession,
    type SmtpDialer,
    type SmtpResponse,
    type SmtpSession,
} from "./alert-smtp";
import type { AlertMessageContent } from "./alert-telegram";
import type { OpsEmailConfig } from "./ops-types";

function makeConfig(overrides: Partial<OpsEmailConfig> = {}): OpsEmailConfig {
    return {
        enabled: true,
        host: "smtp.example.com",
        port: 587,
        security: "starttls",
        username: "alerts@example.com",
        password: "smtp-super-secret-password",
        from: "impila@example.com",
        recipients: ["ops@example.com", "admin@example.com"],
        timeoutSeconds: 5,
        tlsVerify: true,
        ...overrides,
    };
}

function makeContent(overrides: Partial<AlertMessageContent> = {}): AlertMessageContent {
    return {
        kind: "backup-failed",
        subject: "demo",
        message: "Backup failed for stack demo",
        timestamp: "2026-01-01T00:00:00.000Z",
        ...overrides,
    };
}

function response(code: number, lines: string[], text = "OK"): SmtpResponse {
    return { code, lines, text };
}

function ehlo(capabilities: string[]): SmtpResponse {
    const lines = ["250-impila.local", ...capabilities.map((entry) => "250-" + entry)];
    lines[lines.length - 1] = lines[lines.length - 1].replace("250-", "250 ");
    return response(250, lines, "impila.local");
}

class ScriptedSession implements SmtpSession {
    writes: string[] = [];
    upgrades: Array<{ servername: string; rejectUnauthorized: boolean }> = [];
    closed = false;
    upgradeError?: Error;

    constructor(private responses: Array<SmtpResponse | Error>) {}

    async read(): Promise<SmtpResponse> {
        const next = this.responses.shift();
        if (!next) {
            throw new Error("unexpected SMTP read");
        }
        if (next instanceof Error) {
            throw next;
        }
        return next;
    }

    async write(line: string): Promise<void> {
        this.writes.push(line);
    }

    async upgradeTls(options: { servername: string; rejectUnauthorized: boolean }): Promise<void> {
        this.upgrades.push(options);
        if (this.upgradeError) {
            throw this.upgradeError;
        }
    }

    close(): void {
        this.closed = true;
    }
}

function makeDialer(session: SmtpSession) {
    const connect = vi.fn(async () => session);
    const dialer: SmtpDialer = { connect };
    return { dialer, connect };
}

const SUCCESS_RESPONSES = () => [
    response(220, ["220 smtp.example.com ESMTP"]),
    ehlo(["STARTTLS", "AUTH PLAIN LOGIN"]),
    response(220, ["220 Ready to start TLS"]),
    ehlo(["AUTH PLAIN LOGIN"]),
    response(235, ["235 Authentication successful"]),
    response(250, ["250 Sender accepted"]),
    response(250, ["250 Recipient accepted"]),
    response(251, ["251 Recipient forwarded"]),
    response(354, ["354 End data with <CR><LF>.<CR><LF>"]),
    response(250, ["250 Queued"]),
    response(221, ["221 Bye"]),
];

describe("email message builder and address validation", () => {
    it("validates addresses and parses deduplicated recipient lists", () => {
        expect(isValidOpsEmailAddress("ops@example.com")).toBe(true);
        expect(isValidOpsEmailAddress("root@localhost")).toBe(true);
        expect(isValidOpsEmailAddress("bad\r\nBcc: evil@example.com")).toBe(false);
        expect(isValidOpsEmailAddress("no-at-sign")).toBe(false);
        expect(isValidOpsEmailAddress("a@@example.com")).toBe(false);
        expect(isValidOpsEmailAddress("user name@example.com")).toBe(false);
        expect(isValidOpsEmailAddress("user@")).toBe(false);
        expect(isValidOpsEmailAddress("@example.com")).toBe(false);
        expect(parseOpsEmailRecipients("a@example.com, B@example.com; b@EXAMPLE.com\n c@example.com\n")).toEqual([
            "a@example.com",
            "B@example.com",
            "c@example.com",
        ]);
        expect(parseOpsEmailRecipients([" a@example.com ", "", "a@example.com"])).toEqual(["a@example.com"]);
        expect(parseOpsEmailRecipients(42)).toEqual([]);
    });

    it("prevents header injection and encodes the subject", () => {
        expect(sanitizeEmailHeaderText("a\r\nBcc: evil@example.com\0")).toBe("a Bcc: evil@example.com");
        const encoded = encodeEmailSubject("Alert\r\nBcc: evil@example.com");
        expect(encoded).not.toMatch(/[\r\n]/);
        expect(encoded.startsWith("=?UTF-8?B?")).toBe(true);
        const message = buildEmailMessage(
            makeConfig(),
            makeContent({ subject: "demo\r\nBcc: evil@example.com", message: "line\r\n.\r\nQUIT\r\n" }),
        );
        const headerBlock = message.raw.split("\r\n\r\n")[0];
        expect(headerBlock.split("\r\n").some((line) => line.startsWith("Bcc:"))).toBe(false);
        expect(headerBlock.split("\r\n").filter((line) => line.startsWith("To:"))).toHaveLength(1);
        expect(headerBlock).toContain("To: ops@example.com, admin@example.com");
        const body = message.raw.split("\r\n\r\n")[1];
        expect(body).not.toContain("QUIT");
        expect(body).toMatch(/^[A-Za-z0-9+/=\r\n]+$/);
        expect(Buffer.from(body.replace(/\r\n/g, ""), "base64").toString("utf8")).toContain("line");
    });

    it("rejects invalid sender/recipient addresses and bounds the message size", () => {
        expect(() => buildEmailMessage(makeConfig({ from: "bad\r\nFrom: x@example.com" }), makeContent())).toThrow(
            /sender address is invalid/,
        );
        expect(() => buildEmailMessage(makeConfig({ recipients: ["ops@example.com\r\nBcc: evil@example.com"] }), makeContent())).toThrow(
            /recipient address is invalid/,
        );
        expect(() => buildEmailMessage(makeConfig({ recipients: [] }), makeContent())).toThrow(/at least one email recipient/i);
        const huge = buildEmailMessage(makeConfig(), makeContent({ message: "x".repeat(100_000) }));
        expect(huge.sizeBytes).toBeLessThan(30_000);
        const body = huge.raw.split("\r\n\r\n")[1].replace(/\r\n/g, "");
        const decoded = Buffer.from(body, "base64");
        expect(decoded.length).toBeLessThanOrEqual(OPS_EMAIL_MAX_BODY_BYTES);
        expect(decoded.toString("utf8").endsWith("...")).toBe(true);
    });
});

describe("SMTP sender", () => {
    it("runs the STARTTLS + AUTH PLAIN + DATA dialogue and accepts multiple recipients", async () => {
        const session = new ScriptedSession(SUCCESS_RESPONSES());
        const { dialer, connect } = makeDialer(session);
        const result = await sendEmailAlert(makeConfig(), makeContent(), { dialer });
        expect(result).toEqual({ ok: true });
        expect(connect).toHaveBeenCalledWith({
            host: "smtp.example.com",
            port: 587,
            secure: false,
            servername: "smtp.example.com",
            rejectUnauthorized: true,
            timeoutMs: 5000,
        });
        expect(session.upgrades).toEqual([{ servername: "smtp.example.com", rejectUnauthorized: true }]);
        expect(session.writes[0]).toBe("EHLO impila.local");
        expect(session.writes[1]).toBe("STARTTLS");
        expect(session.writes[2]).toBe("EHLO impila.local");
        const auth = session.writes[3];
        expect(auth).toBe("AUTH PLAIN " + Buffer.from("\0alerts@example.com\0smtp-super-secret-password").toString("base64"));
        expect(session.writes[4]).toBe("MAIL FROM:<impila@example.com>");
        expect(session.writes[5]).toBe("RCPT TO:<ops@example.com>");
        expect(session.writes[6]).toBe("RCPT TO:<admin@example.com>");
        expect(session.writes[7]).toBe("DATA");
        const data = session.writes[8];
        expect(data.endsWith("\r\n.")).toBe(true);
        expect(data).not.toContain("smtp-super-secret-password");
        expect(session.writes[9]).toBe("QUIT");
        expect(session.closed).toBe(true);
    });

    it("supports implicit TLS and explicit certificate verification opt-out", async () => {
        const session = new ScriptedSession([
            response(220, ["220 smtp.example.com ESMTP"]),
            ehlo([]),
            response(250, ["250 Sender accepted"]),
            response(250, ["250 Recipient accepted"]),
            response(250, ["250 Recipient accepted"]),
            response(354, ["354 Go ahead"]),
            response(250, ["250 Queued"]),
            response(221, ["221 Bye"]),
        ]);
        const { dialer, connect } = makeDialer(session);
        const result = await sendEmailAlert(
            makeConfig({ port: 465, security: "tls", username: "", password: "", tlsVerify: false }),
            makeContent(),
            { dialer },
        );
        expect(result).toEqual({ ok: true });
        expect(connect).toHaveBeenCalledWith(expect.objectContaining({ secure: true, rejectUnauthorized: false }));
        expect(session.writes.some((line) => line.startsWith("STARTTLS"))).toBe(false);
        expect(session.writes.some((line) => line.startsWith("AUTH "))).toBe(false);
        expect(session.upgrades).toEqual([]);
    });

    it("fails when STARTTLS is required but not advertised", async () => {
        const session = new ScriptedSession([response(220, ["220 smtp.example.com ESMTP"]), ehlo(["AUTH PLAIN"])]);
        const { dialer } = makeDialer(session);
        const result = await sendEmailAlert(makeConfig(), makeContent(), { dialer });
        expect(result.ok).toBe(false);
        expect(result.error).toMatch(/does not support STARTTLS/);
        expect(session.closed).toBe(true);
    });

    it("refuses to send credentials when the server does not advertise AUTH", async () => {
        const session = new ScriptedSession([response(220, ["220 smtp.example.com ESMTP"]), ehlo([])]);
        const result = await sendEmailAlert(makeConfig({ security: "none" }), makeContent(), {
            dialer: makeDialer(session).dialer,
        });
        expect(result.ok).toBe(false);
        expect(result.error).toMatch(/does not advertise AUTH/);
        expect(result.error).not.toContain("smtp-super-secret-password");
        expect(session.writes).toEqual(["EHLO impila.local"]);
        expect(session.writes.some((line) => line.startsWith("AUTH "))).toBe(false);
    });

    it("reports TLS handshake failures, auth failures and timeouts with the password redacted", async () => {
        const tlsSession = new ScriptedSession([
            response(220, ["220 smtp.example.com ESMTP"]),
            ehlo(["STARTTLS"]),
            response(220, ["220 Ready"]),
        ]);
        tlsSession.upgradeError = new Error("self signed certificate");
        const tlsResult = await sendEmailAlert(makeConfig(), makeContent(), { dialer: makeDialer(tlsSession).dialer });
        expect(tlsResult.ok).toBe(false);
        expect(tlsResult.error).toMatch(/TLS handshake failed/);

        const authSession = new ScriptedSession([
            response(220, ["220 smtp.example.com ESMTP"]),
            ehlo(["STARTTLS", "AUTH PLAIN"]),
            response(220, ["220 Ready"]),
            ehlo(["AUTH PLAIN"]),
            response(535, ["535 5.7.8 Authentication failed for smtp-super-secret-password"]),
        ]);
        const authResult = await sendEmailAlert(makeConfig(), makeContent(), { dialer: makeDialer(authSession).dialer });
        expect(authResult.ok).toBe(false);
        expect(authResult.error).toMatch(/authentication failed/);
        expect(authResult.error).not.toContain("smtp-super-secret-password");

        const timeoutSession = new ScriptedSession([new Error("SMTP timeout after 5000 ms")]);
        const timeoutResult = await sendEmailAlert(makeConfig(), makeContent(), {
            dialer: makeDialer(timeoutSession).dialer,
        });
        expect(timeoutResult).toEqual({ ok: false, error: "SMTP timeout after 5000 ms" });
    });

    it("validates required configuration before connecting", async () => {
        const connect = vi.fn();
        const dialer: SmtpDialer = { connect };
        expect((await sendEmailAlert(makeConfig({ host: "" }), makeContent(), { dialer })).error).toMatch(/host is not configured/);
        expect((await sendEmailAlert(makeConfig({ from: "bad address" }), makeContent(), { dialer })).error).toMatch(
            /sender address is invalid/,
        );
        expect((await sendEmailAlert(makeConfig({ recipients: [] }), makeContent(), { dialer })).error).toMatch(
            /at least one email recipient/i,
        );
        expect(connect).not.toHaveBeenCalled();
    });
});

class FakeSocket extends EventEmitter {
    destroyed = false;

    setEncoding(): void {}

    write(): boolean {
        return true;
    }

    destroy(): this {
        this.destroyed = true;
        return this;
    }
}

function makeFakeSession(timeoutMs = 1000): { socket: FakeSocket; session: SocketSmtpSession } {
    const socket = new FakeSocket();
    const session = new SocketSmtpSession(socket as unknown as Socket, timeoutMs);
    return { socket, session };
}

describe("SMTP socket session limits", () => {
    it("enforces an overall session deadline even while the server keeps sending data", async () => {
        const { socket, session } = makeFakeSession(30);
        const interval = setInterval(() => socket.emit("data", "250-"), 5);
        try {
            await expect(session.read()).rejects.toThrow(/overall timeout/i);
        } finally {
            clearInterval(interval);
            session.close();
        }
    });

    it("rejects oversized response lines, oversized buffered responses and too many response lines", async () => {
        const oversizedLine = makeFakeSession();
        const linePromise = oversizedLine.session.read();
        oversizedLine.socket.emit("data", "250-" + "x".repeat(SMTP_MAX_RESPONSE_LINE_BYTES + 1) + "\r\n");
        await expect(linePromise).rejects.toThrow(/line exceeded size limit/i);
        oversizedLine.session.close();

        const oversizedBuffer = makeFakeSession();
        const bufferPromise = oversizedBuffer.session.read();
        oversizedBuffer.socket.emit("data", "x".repeat(SMTP_MAX_RESPONSE_BYTES + 1));
        await expect(bufferPromise).rejects.toThrow(/exceeded size limit/i);
        oversizedBuffer.session.close();

        const tooManyLines = makeFakeSession();
        const linesPromise = tooManyLines.session.read();
        tooManyLines.socket.emit("data", "250-x\r\n".repeat(SMTP_MAX_RESPONSE_LINES + 1));
        await expect(linesPromise).rejects.toThrow(/exceeded line limit/i);
        tooManyLines.session.close();
    });
});
