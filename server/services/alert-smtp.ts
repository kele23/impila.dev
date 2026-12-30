import { randomUUID } from "node:crypto";
import net from "node:net";
import tls from "node:tls";
import {
    isValidOpsEmailAddress,
    OPS_ALERT_MAX_ERROR_LENGTH,
    OPS_EMAIL_MAX_BODY_BYTES,
    OPS_EMAIL_MAX_SUBJECT_LENGTH,
} from "../../common/ops-alerts";
import { formatAlertMessage, redactKnownSecret, type AlertMessageContent } from "./alert-telegram";
import type { OpsAlertSendResult, OpsEmailConfig } from "./ops-types";

function truncate(value: string, max = OPS_ALERT_MAX_ERROR_LENGTH): string {
    if (value.length <= max) {
        return value;
    }
    return max <= 3 ? value.slice(0, max) : value.slice(0, max - 3) + "...";
}

/** Collapse CR/LF and control characters so text can never add a header. */
export function sanitizeEmailHeaderText(value: string): string {
    return value
        .replace(/[\r\n\0]+/g, " ")
        .replace(/\s+/g, " ")
        .trim();
}

/** RFC 2047 base64-encoded UTF-8 subject (safe for any characters/length). */
export function encodeEmailSubject(value: string): string {
    const clean = sanitizeEmailHeaderText(value).slice(0, OPS_EMAIL_MAX_SUBJECT_LENGTH);
    return "=?UTF-8?B?" + Buffer.from(clean, "utf8").toString("base64") + "?=";
}

export interface BuiltEmailMessage {
    subject: string;
    envelopeFrom: string;
    recipients: string[];
    raw: string;
    sizeBytes: number;
}

function base64Lines(buffer: Buffer): string[] {
    const encoded = buffer.toString("base64");
    const lines: string[] = [];
    for (let i = 0; i < encoded.length; i += 76) {
        lines.push(encoded.slice(i, i + 76));
    }
    return lines.length > 0 ? lines : [""];
}

/**
 * Build a bounded, injection-safe plain-text alert email. Headers use
 * validated bare addresses and an encoded subject; the body is base64 so
 * message text cannot introduce headers or SMTP dot-terminators.
 */
export function buildEmailMessage(config: OpsEmailConfig, content: AlertMessageContent, now: Date = new Date()): BuiltEmailMessage {
    const from = config.from.trim();
    if (!isValidOpsEmailAddress(from)) {
        throw new Error("Email sender address is invalid");
    }
    const recipients = config.recipients.map((entry) => entry.trim());
    if (recipients.length === 0) {
        throw new Error("At least one email recipient is required");
    }
    for (const recipient of recipients) {
        if (!isValidOpsEmailAddress(recipient)) {
            throw new Error("Email recipient address is invalid");
        }
    }
    const subjectText = "[Impila] " + content.kind + ": " + content.subject;
    const subject = encodeEmailSubject(subjectText);
    let bodyBuffer = Buffer.from(formatAlertMessage(content), "utf8");
    if (bodyBuffer.length > OPS_EMAIL_MAX_BODY_BYTES) {
        bodyBuffer = Buffer.concat([bodyBuffer.subarray(0, OPS_EMAIL_MAX_BODY_BYTES - 3), Buffer.from("...", "utf8")]);
    }
    const headers = [
        "From: " + from,
        "To: " + recipients.join(", "),
        "Subject: " + subject,
        "Date: " + now.toUTCString(),
        "Message-ID: <" + randomUUID() + "@impila.local>",
        "MIME-Version: 1.0",
        "Content-Type: text/plain; charset=utf-8",
        "Content-Transfer-Encoding: base64",
        "X-Impila-Event: " + sanitizeEmailHeaderText(content.kind).slice(0, 100),
        "Auto-Submitted: auto-generated",
    ];
    const raw = headers.join("\r\n") + "\r\n\r\n" + base64Lines(bodyBuffer).join("\r\n") + "\r\n";
    return {
        subject,
        envelopeFrom: from,
        recipients,
        raw,
        sizeBytes: Buffer.byteLength(raw, "utf8"),
    };
}

export interface SmtpResponse {
    code: number;
    lines: string[];
    text: string;
}

export interface SmtpSession {
    read(): Promise<SmtpResponse>;
    write(line: string): Promise<void>;
    upgradeTls(options: { servername: string; rejectUnauthorized: boolean }): Promise<void>;
    close(): void;
}

export interface SmtpDialer {
    connect(options: {
        host: string;
        port: number;
        secure: boolean;
        servername: string;
        rejectUnauthorized: boolean;
        timeoutMs: number;
    }): Promise<SmtpSession>;
}

function parseSmtpLine(line: string): { code: number; more: boolean; text: string } | null {
    const match = /^(\d{3})([ -])(.*)$/.exec(line);
    if (!match) {
        return null;
    }
    return { code: Number(match[1]), more: match[2] === "-", text: match[3] };
}

export const SMTP_MAX_RESPONSE_LINE_BYTES = 4096;
export const SMTP_MAX_RESPONSE_BYTES = 64 * 1024;
export const SMTP_MAX_RESPONSE_LINES = 200;

export class SocketSmtpSession implements SmtpSession {
    private buffer = "";
    private responses: SmtpResponse[] = [];
    private waiters: Array<{ resolve: (response: SmtpResponse) => void; reject: (error: Error) => void }> = [];
    private partialCode: number | null = null;
    private partialLines: string[] = [];
    private timer?: ReturnType<typeof setTimeout>;
    private deadlineTimer?: ReturnType<typeof setTimeout>;
    private failed: Error | null = null;
    private closed = false;
    private socket: net.Socket;

    constructor(
        socket: net.Socket,
        private readonly timeoutMs: number,
    ) {
        this.socket = socket;
        this.attach(socket);
        this.deadlineTimer = setTimeout(
            () => this.fail(new Error("SMTP session exceeded overall timeout of " + timeoutMs + " ms")),
            timeoutMs,
        );
        this.deadlineTimer.unref?.();
        this.resetTimer();
    }

    private attach(socket: net.Socket): void {
        socket.setEncoding("utf8");
        socket.on("data", (chunk: string) => this.onData(chunk));
        socket.on("error", (error: Error) => this.fail(new Error("SMTP connection error: " + error.message)));
        socket.on("close", () => this.fail(new Error("SMTP connection closed")));
    }

    private resetTimer(): void {
        if (this.timer) {
            clearTimeout(this.timer);
        }
        this.timer = setTimeout(() => this.fail(new Error("SMTP timeout after " + this.timeoutMs + " ms")), this.timeoutMs);
        this.timer.unref?.();
    }

    private fail(error: Error): void {
        if (this.failed) {
            return;
        }
        this.failed = error;
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = undefined;
        }
        if (this.deadlineTimer) {
            clearTimeout(this.deadlineTimer);
            this.deadlineTimer = undefined;
        }
        for (const waiter of this.waiters.splice(0)) {
            waiter.reject(error);
        }
        if (!this.closed) {
            this.closed = true;
            try {
                this.socket.destroy();
            } catch {
                // ignore destroy failures
            }
        }
    }

    private onData(chunk: string): void {
        if (this.failed) {
            return;
        }
        this.resetTimer();
        this.buffer += chunk;
        if (this.buffer.length > SMTP_MAX_RESPONSE_BYTES) {
            this.fail(new Error("SMTP response exceeded size limit"));
            return;
        }
        for (;;) {
            const newline = this.buffer.indexOf("\n");
            if (newline < 0) {
                break;
            }
            const line = this.buffer.slice(0, newline).replace(/\r$/, "");
            this.buffer = this.buffer.slice(newline + 1);
            this.onLine(line);
            if (this.failed) {
                return;
            }
        }
    }

    private onLine(line: string): void {
        if (line.length > SMTP_MAX_RESPONSE_LINE_BYTES) {
            this.fail(new Error("SMTP response line exceeded size limit"));
            return;
        }
        if (this.partialLines.length >= SMTP_MAX_RESPONSE_LINES) {
            this.fail(new Error("SMTP response exceeded line limit"));
            return;
        }
        const parsed = parseSmtpLine(line);
        if (!parsed) {
            if (this.partialCode !== null) {
                this.partialLines.push(line);
                return;
            }
            this.fail(new Error("SMTP server sent an invalid response"));
            return;
        }
        if (this.partialCode === null) {
            this.partialCode = parsed.code;
            this.partialLines = [line];
        } else if (parsed.code !== this.partialCode) {
            this.fail(new Error("SMTP server sent an invalid multiline response"));
            return;
        } else {
            this.partialLines.push(line);
        }
        if (parsed.more) {
            return;
        }
        const lines = this.partialLines;
        const response: SmtpResponse = {
            code: this.partialCode,
            lines,
            text: lines
                .map((entry) => (entry.length > 4 ? entry.slice(4) : ""))
                .filter((entry) => entry.length > 0)
                .join(" ")
                .trim(),
        };
        this.partialCode = null;
        this.partialLines = [];
        const waiter = this.waiters.shift();
        if (waiter) {
            waiter.resolve(response);
        } else {
            this.responses.push(response);
        }
    }

    read(): Promise<SmtpResponse> {
        if (this.responses.length > 0) {
            return Promise.resolve(this.responses.shift() as SmtpResponse);
        }
        if (this.failed) {
            return Promise.reject(this.failed);
        }
        return new Promise<SmtpResponse>((resolve, reject) => {
            this.waiters.push({ resolve, reject });
        });
    }

    write(line: string): Promise<void> {
        if (this.failed) {
            return Promise.reject(this.failed);
        }
        this.resetTimer();
        this.socket.write(line + "\r\n");
        return Promise.resolve();
    }

    upgradeTls(options: { servername: string; rejectUnauthorized: boolean }): Promise<void> {
        const plain = this.socket;
        plain.removeAllListeners("data");
        plain.removeAllListeners("error");
        plain.removeAllListeners("close");
        return new Promise<void>((resolve, reject) => {
            const secureSocket = tls.connect({
                socket: plain,
                servername: options.servername,
                rejectUnauthorized: options.rejectUnauthorized,
            });
            let settled = false;
            const onError = (error: Error) => {
                if (!settled) {
                    settled = true;
                    reject(new Error("SMTP TLS handshake failed: " + error.message));
                }
                this.fail(new Error("SMTP TLS connection error: " + error.message));
            };
            secureSocket.once("error", onError);
            secureSocket.once("secureConnect", () => {
                if (settled) {
                    return;
                }
                settled = true;
                secureSocket.removeListener("error", onError);
                this.socket = secureSocket;
                this.attach(secureSocket);
                this.resetTimer();
                resolve();
            });
        });
    }

    close(): void {
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = undefined;
        }
        if (this.deadlineTimer) {
            clearTimeout(this.deadlineTimer);
            this.deadlineTimer = undefined;
        }
        this.closed = true;
        try {
            this.socket.destroy();
        } catch {
            // ignore destroy failures
        }
    }
}

async function connectSocket(options: {
    host: string;
    port: number;
    secure: boolean;
    servername: string;
    rejectUnauthorized: boolean;
    timeoutMs: number;
}): Promise<net.Socket> {
    const socket = options.secure
        ? tls.connect({
              host: options.host,
              port: options.port,
              servername: options.servername,
              rejectUnauthorized: options.rejectUnauthorized,
          })
        : net.connect({ host: options.host, port: options.port });
    await new Promise<void>((resolve, reject) => {
        let settled = false;
        const finish = (error?: Error) => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timer);
            socket.removeListener("error", onError);
            if (error) {
                try {
                    socket.destroy();
                } catch {
                    // ignore destroy failures
                }
                reject(error);
            } else {
                resolve();
            }
        };
        const timer = setTimeout(() => finish(new Error("SMTP connection timed out")), options.timeoutMs);
        timer.unref?.();
        const onError = (error: Error) => finish(new Error("SMTP connection failed: " + error.message));
        socket.once("error", onError);
        socket.once(options.secure ? "secureConnect" : "connect", () => finish());
    });
    return socket;
}

export const defaultSmtpDialer: SmtpDialer = {
    async connect(options) {
        const socket = await connectSocket(options);
        return new SocketSmtpSession(socket, options.timeoutMs);
    },
};

export interface SmtpSendOptions {
    dialer?: SmtpDialer;
    now?: Date;
}

interface EhloCapabilities {
    starttls: boolean;
    auth: string[];
}

function parseEhloCapabilities(lines: string[]): EhloCapabilities {
    const capabilities: EhloCapabilities = { starttls: false, auth: [] };
    for (const line of lines) {
        const text = (line.length > 4 ? line.slice(4) : "").trim();
        if (!text) {
            continue;
        }
        const upper = text.toUpperCase();
        if (upper === "STARTTLS") {
            capabilities.starttls = true;
        } else if (upper.startsWith("AUTH ") || upper.startsWith("AUTH=")) {
            const rest = upper.startsWith("AUTH ") ? upper.slice(5) : upper.slice(5);
            for (const mechanism of rest.split(/\s+/)) {
                if (mechanism && !capabilities.auth.includes(mechanism)) {
                    capabilities.auth.push(mechanism);
                }
            }
        }
    }
    return capabilities;
}

class SmtpProtocolError extends Error {}

function responseDetail(response: SmtpResponse): string {
    const text = sanitizeEmailHeaderText(response.text).slice(0, 200);
    return text.length > 0 ? " (SMTP " + response.code + ": " + text + ")" : " (SMTP " + response.code + ")";
}

async function expectCode(session: SmtpSession, expected: number[], description: string): Promise<SmtpResponse> {
    const response = await session.read();
    if (!expected.includes(response.code)) {
        throw new SmtpProtocolError(description + responseDetail(response));
    }
    return response;
}

async function command(session: SmtpSession, line: string, expected: number[], description: string): Promise<SmtpResponse> {
    await session.write(line);
    return expectCode(session, expected, description);
}

async function authenticate(session: SmtpSession, config: OpsEmailConfig, capabilities: EhloCapabilities): Promise<void> {
    if (!config.username) {
        return;
    }
    const username = config.username;
    const password = config.password;
    if (capabilities.auth.length === 0) {
        throw new SmtpProtocolError("SMTP server does not advertise AUTH; refusing to send credentials");
    }
    if (capabilities.auth.includes("PLAIN")) {
        const token = Buffer.from("\0" + username + "\0" + password, "utf8").toString("base64");
        await command(session, "AUTH PLAIN " + token, [235], "SMTP authentication failed");
        return;
    }
    if (capabilities.auth.includes("LOGIN")) {
        await command(session, "AUTH LOGIN", [334], "SMTP authentication failed");
        await command(session, Buffer.from(username, "utf8").toString("base64"), [334], "SMTP authentication failed");
        await command(session, Buffer.from(password, "utf8").toString("base64"), [235], "SMTP authentication failed");
        return;
    }
    throw new SmtpProtocolError("SMTP server does not support AUTH PLAIN or LOGIN");
}

function errorText(error: unknown, password: string): string {
    const raw = error instanceof Error ? error.message : String(error);
    return truncate(redactKnownSecret(raw, password));
}

/**
 * Send an alert email over SMTP. Supports STARTTLS (default), implicit TLS and
 * explicit plaintext; verifies certificates unless tlsVerify is disabled by
 * the admin. Header/body injection is prevented by address validation, encoded
 * headers and base64 bodies; the connection is bounded by timeoutSeconds.
 */
export async function sendEmailAlert(
    config: OpsEmailConfig,
    content: AlertMessageContent,
    options: SmtpSendOptions = {},
): Promise<OpsAlertSendResult> {
    const host = config.host.trim();
    if (!host) {
        return { ok: false, error: "SMTP host is not configured" };
    }
    let builtMessage: BuiltEmailMessage;
    try {
        builtMessage = buildEmailMessage(config, content, options.now ?? new Date());
    } catch (error) {
        return { ok: false, error: errorText(error, config.password) };
    }
    const dialer = options.dialer ?? defaultSmtpDialer;
    let session: SmtpSession | undefined;
    try {
        session = await dialer.connect({
            host,
            port: config.port,
            secure: config.security === "tls",
            servername: host,
            rejectUnauthorized: config.tlsVerify,
            timeoutMs: config.timeoutSeconds * 1000,
        });
        await expectCode(session, [220], "SMTP server rejected the connection");
        const clientName = "impila.local";
        let ehlo = await command(session, "EHLO " + clientName, [250], "SMTP EHLO failed");
        let capabilities = parseEhloCapabilities(ehlo.lines);
        if (config.security === "starttls") {
            if (!capabilities.starttls) {
                throw new SmtpProtocolError("SMTP server does not support STARTTLS");
            }
            await command(session, "STARTTLS", [220], "SMTP STARTTLS failed");
            try {
                await session.upgradeTls({ servername: host, rejectUnauthorized: config.tlsVerify });
            } catch (error) {
                const detail = error instanceof Error ? error.message : String(error);
                throw new SmtpProtocolError(
                    detail.startsWith("SMTP TLS handshake failed") ? detail : "SMTP TLS handshake failed: " + detail,
                );
            }
            ehlo = await command(session, "EHLO " + clientName, [250], "SMTP EHLO after STARTTLS failed");
            capabilities = parseEhloCapabilities(ehlo.lines);
        }
        await authenticate(session, config, capabilities);
        await command(session, "MAIL FROM:<" + builtMessage.envelopeFrom + ">", [250], "SMTP MAIL FROM was rejected");
        for (const recipient of builtMessage.recipients) {
            await command(session, "RCPT TO:<" + recipient + ">", [250, 251], "SMTP recipient was rejected");
        }
        await command(session, "DATA", [354], "SMTP DATA was rejected");
        const dotStuffed = builtMessage.raw
            .replace(/\r?\n/g, "\r\n")
            .split("\r\n")
            .map((line) => (line.startsWith(".") ? "." + line : line))
            .join("\r\n");
        await session.write(dotStuffed.endsWith("\r\n") ? dotStuffed + "." : dotStuffed + "\r\n.");
        await expectCode(session, [250], "SMTP message was rejected");
        try {
            await command(session, "QUIT", [221], "SMTP QUIT failed");
        } catch {
            // The message was accepted; a failed QUIT does not invalidate delivery.
        }
        return { ok: true };
    } catch (error) {
        return { ok: false, error: errorText(error, config.password) };
    } finally {
        session?.close();
    }
}
