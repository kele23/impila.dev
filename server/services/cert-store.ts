import {
    GATEWAY_CERTSTORE_CAPABILITY,
    GATEWAY_CERTSTORE_EVENTS,
    type GatewayCertificate,
    type GatewayRoute,
    type GatewayWarning,
} from "../../common/gateway";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import {
    chmodSync,
    closeSync,
    existsSync,
    fchmodSync,
    fsyncSync,
    linkSync,
    mkdirSync,
    openSync,
    readFileSync,
    statSync,
    unlinkSync,
    writeSync,
} from "node:fs";
import * as path from "node:path";
import type { CertLockRepository, CertLockRow, CertStoreRepository, CertStoreRow } from "../db/repositories";
import { log } from "../log";
import { certificateHostnames, parseCertificatePem } from "./cert-crypto";
import { parseStoredPeerCapabilities, type PeerService, type PeerStatus } from "./peers";

/** Size and bound limits for the replicated certificate store. */
export const CERT_STORE_MAX_KEY_LENGTH = 1024;
export const CERT_STORE_MAX_VALUE_BYTES = 1024 * 1024;
export const CERT_STORE_MAX_LOCK_NAME_LENGTH = 512;
export const CERT_STORE_MAX_LIST_ENTRIES = 4096;
export const CERT_STORE_MAX_SYNC_ENTRIES = 100_000;
export const CERT_STORE_MIN_LOCK_TTL_MS = 100;
export const CERT_STORE_MAX_LOCK_TTL_MS = 3_600_000;
export const CERT_STORE_DEFAULT_ACK_TIMEOUT_MS = 1500;
export const CERT_STORE_DEFAULT_READ_TIMEOUT_MS = 1000;
export const CERT_STORE_DEFAULT_SYNC_TIMEOUT_MS = 5000;
export const CERT_STORE_DEFAULT_SYNC_INTERVAL_MS = 60_000;
export const CERT_STORE_DEFAULT_CLEANUP_INTERVAL_MS = 10_000;
export const CERT_STORE_DEFAULT_LOCK_TTL_MS = 60_000;
export const CERT_STORE_DEFAULT_TOMBSTONE_RETENTION_MS = 24 * 60 * 60 * 1000;
export const CERT_STORE_STATIC_PREFIX = "impila_static";
export const CERT_STORE_CERTIFICATE_EXPIRY_WARNING_MS = 7 * 24 * 60 * 60 * 1000;
export const CERT_STORE_KEY_FILE_NAME = "gateway-certstore.key";
export const CERT_STORE_KEY_BYTES = 32;
export const CERT_STORE_KEY_FILE_MODE = 0o600;

const CERT_STORE_VALUE_MAGIC = Buffer.from("IMPILACS", "ascii");
const CERT_STORE_VALUE_VERSION = 1;
const CERT_STORE_NONCE_BYTES = 12;
const CERT_STORE_AUTH_TAG_BYTES = 16;
const CERT_STORE_VALUE_HEADER_BYTES = CERT_STORE_VALUE_MAGIC.length + 1 + CERT_STORE_NONCE_BYTES;
const CERT_STORE_AAD_PREFIX = "impila-certstore-value-v1:";

export class CertStoreValidationError extends Error {
    readonly name = "CertStoreValidationError";
}

export class CertStoreLockedError extends Error {
    readonly name = "CertStoreLockedError";
    constructor(readonly holder: string) {
        super("locked");
    }
}

export class CertStoreLockLostError extends Error {
    readonly name = "CertStoreLockLostError";
    constructor() {
        super("lost");
    }
}

export class CertStoreEncryptionError extends Error {
    readonly name = "CertStoreEncryptionError";
}

class CertStoreDecryptError extends Error {
    readonly name = "CertStoreDecryptError";
}

function errnoCode(error: unknown): string {
    if (typeof error === "object" && error !== null && "code" in error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (typeof code === "string") {
            return code;
        }
    }
    return "unknown";
}

function isErrno(error: unknown, code: string): boolean {
    return errnoCode(error) === code;
}

/** Path of the certificate store encryption key (kept outside SQLite). */
export function certStoreKeyFilePath(dataDir: string): string {
    return path.join(dataDir, CERT_STORE_KEY_FILE_NAME);
}

/** True when a stored value uses the encrypted cert-store envelope (including corrupt/unsupported versions). */
export function hasCertStoreEncryptionMagic(value: Uint8Array): boolean {
    const buffer = Buffer.from(value);
    return (
        buffer.length >= CERT_STORE_VALUE_MAGIC.length && buffer.subarray(0, CERT_STORE_VALUE_MAGIC.length).equals(CERT_STORE_VALUE_MAGIC)
    );
}

function certStoreAad(storeKey: string): Buffer {
    return Buffer.from(CERT_STORE_AAD_PREFIX + storeKey, "utf8");
}

/** Encrypt a certificate store value with AES-256-GCM using magic/version + nonce + ciphertext + tag. */
export function encryptCertStoreValue(key: Buffer, storeKey: string, plaintext: Uint8Array): Buffer {
    if (key.length !== CERT_STORE_KEY_BYTES) {
        throw new CertStoreEncryptionError("certificate store encryption key must be " + CERT_STORE_KEY_BYTES + " bytes");
    }
    const nonce = randomBytes(CERT_STORE_NONCE_BYTES);
    const cipher = createCipheriv("aes-256-gcm", key, nonce, { authTagLength: CERT_STORE_AUTH_TAG_BYTES });
    cipher.setAAD(certStoreAad(storeKey));
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return Buffer.concat([CERT_STORE_VALUE_MAGIC, Buffer.from([CERT_STORE_VALUE_VERSION]), nonce, ciphertext, cipher.getAuthTag()]);
}

/** Decrypt an encrypted cert-store value; throws CertStoreDecryptError for corrupt/unsupported values. */
export function decryptCertStoreValue(key: Buffer, storeKey: string, encrypted: Uint8Array): Buffer {
    if (key.length !== CERT_STORE_KEY_BYTES) {
        throw new CertStoreEncryptionError("certificate store encryption key must be " + CERT_STORE_KEY_BYTES + " bytes");
    }
    const buffer = Buffer.from(encrypted);
    if (!hasCertStoreEncryptionMagic(buffer)) {
        throw new CertStoreDecryptError("value is not encrypted with the certificate store format");
    }
    if (buffer.length < CERT_STORE_VALUE_HEADER_BYTES + CERT_STORE_AUTH_TAG_BYTES) {
        throw new CertStoreDecryptError("encrypted value is truncated");
    }
    const version = buffer[CERT_STORE_VALUE_MAGIC.length];
    if (version !== CERT_STORE_VALUE_VERSION) {
        throw new CertStoreDecryptError("unsupported encrypted value version");
    }
    const nonceStart = CERT_STORE_VALUE_MAGIC.length + 1;
    const nonce = buffer.subarray(nonceStart, nonceStart + CERT_STORE_NONCE_BYTES);
    const tagStart = buffer.length - CERT_STORE_AUTH_TAG_BYTES;
    const ciphertext = buffer.subarray(CERT_STORE_VALUE_HEADER_BYTES, tagStart);
    const tag = buffer.subarray(tagStart);
    try {
        const decipher = createDecipheriv("aes-256-gcm", key, nonce, { authTagLength: CERT_STORE_AUTH_TAG_BYTES });
        decipher.setAAD(certStoreAad(storeKey));
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch {
        throw new CertStoreDecryptError("encrypted value failed authentication");
    }
}

function readCertStoreKeyFile(keyFilePath: string): Buffer | null {
    let raw: Buffer;
    try {
        raw = readFileSync(keyFilePath);
    } catch (error) {
        if (isErrno(error, "ENOENT")) {
            return null;
        }
        throw new CertStoreEncryptionError("Could not read certificate store key file at " + keyFilePath + " (" + errnoCode(error) + ")");
    }
    if (raw.length !== CERT_STORE_KEY_BYTES) {
        throw new CertStoreEncryptionError(
            "Certificate store key file at " + keyFilePath + " is invalid (expected " + CERT_STORE_KEY_BYTES + " bytes)",
        );
    }
    try {
        const mode = statSync(keyFilePath).mode & 0o777;
        if ((mode & 0o077) !== 0) {
            chmodSync(keyFilePath, CERT_STORE_KEY_FILE_MODE);
            log.warn("certstore", "Tightened certificate store key file permissions to 0600: " + keyFilePath);
        }
    } catch {
        log.warn("certstore", "Could not verify permissions of certificate store key file: " + keyFilePath);
    }
    return raw;
}

function createCertStoreKeyFile(keyFilePath: string): Buffer {
    const directory = path.dirname(keyFilePath);
    mkdirSync(directory, { recursive: true });
    const key = randomBytes(CERT_STORE_KEY_BYTES);
    const tempPath = path.join(
        directory,
        "." + path.basename(keyFilePath) + "." + process.pid + "." + randomBytes(8).toString("hex") + ".tmp",
    );
    let fd: number | undefined;
    try {
        fd = openSync(tempPath, "wx", CERT_STORE_KEY_FILE_MODE);
        fchmodSync(fd, CERT_STORE_KEY_FILE_MODE);
        writeSync(fd, key);
        fsyncSync(fd);
        closeSync(fd);
        fd = undefined;
        try {
            linkSync(tempPath, keyFilePath);
            return key;
        } catch (error) {
            if (isErrno(error, "EEXIST")) {
                const existing = readCertStoreKeyFile(keyFilePath);
                if (existing) {
                    return existing;
                }
            }
            throw new CertStoreEncryptionError(
                "Could not create certificate store key file at " + keyFilePath + " (" + errnoCode(error) + ")",
            );
        }
    } catch (error) {
        if (error instanceof CertStoreEncryptionError) {
            throw error;
        }
        throw new CertStoreEncryptionError("Could not create certificate store key file at " + keyFilePath + " (" + errnoCode(error) + ")");
    } finally {
        if (fd !== undefined) {
            try {
                closeSync(fd);
            } catch {
                // ignore close failures while cleaning up
            }
        }
        try {
            unlinkSync(tempPath);
        } catch {
            // temp file may already be removed
        }
    }
}

/**
 * Load the cert-store key, or create it atomically (0600) only when no encrypted rows need it.
 * A missing key with encrypted rows present fails closed instead of generating a replacement key.
 */
export function loadOrCreateCertStoreKey(keyFilePath: string, hasEncryptedRows: () => boolean): Buffer {
    const existing = readCertStoreKeyFile(keyFilePath);
    if (existing) {
        return existing;
    }
    if (hasEncryptedRows()) {
        const lateExisting = readCertStoreKeyFile(keyFilePath);
        if (lateExisting) {
            return lateExisting;
        }
        throw new CertStoreEncryptionError(
            "Certificate store key file is missing at " +
                keyFilePath +
                " but encrypted certificate store records exist; restore the key file from backup (it will not be regenerated)",
        );
    }
    return createCertStoreKeyFile(keyFilePath);
}

/** Record exchanged with peers and the internal API (value is raw base64url). */
export interface CertStoreWireRecord {
    key: string;
    value: string;
    version: number;
    writer: string;
    updatedAt: number;
    tombstone: boolean;
}

export interface CertStoreDigestEntry {
    key: string;
    version: number;
    writer: string;
    updatedAt: number;
    tombstone: boolean;
}

export interface CertLockWireRow {
    name: string;
    owner: string;
    expiresAt: number;
    updatedAt: number;
}

export interface CertStoreDigest {
    entries: CertStoreDigestEntry[];
    locks: CertLockWireRow[];
}

export interface CertStoreStatInfo {
    key: string;
    size: number;
    modified: string;
    isTerminal: boolean;
}

export interface CertStorePeerTransport {
    call(peerNodeId: string, event: string, args: unknown[], onReply: (replyArgs: unknown[]) => void, timeoutMs?: number): void;
    getStatus(nodeId: string): PeerStatus;
}

export interface CertStoreServiceOptions {
    storeRepo: CertStoreRepository;
    lockRepo: CertLockRepository;
    /** Impila data directory; the encryption key lives at <dataDir>/gateway-certstore.key. */
    dataDir: string;
    nodeId: string | (() => string);
    peers?: Pick<PeerService, "list">;
    peerManager?: CertStorePeerTransport;
    now?: () => number;
    ackTimeoutMs?: number;
    readTimeoutMs?: number;
    syncTimeoutMs?: number;
    syncIntervalMs?: number;
    cleanupIntervalMs?: number;
    lockTtlMs?: number;
    tombstoneRetentionMs?: number;
}

export interface CertStoreAclContext {
    hostnames: Set<string>;
    staticRouteIds: Set<string>;
}

export interface CertStoreRecord {
    key: string;
    value: Uint8Array;
    version: number;
    writer: string;
    updatedAt: number;
    tombstone: boolean;
}

const BASE64URL_RE = /^[A-Za-z0-9_-]*$/;
const LOCK_NAME_RE = /^[A-Za-z0-9._:@*-]+$/;
const STATIC_ROUTE_KEY_RE = /^impila_static\/[^/]+\/(cert\.pem|key\.pem)$/;

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Structural validation of a storage key (namespace ACL is applied separately). */
export function isValidCertStoreKey(value: unknown): value is string {
    if (typeof value !== "string") {
        return false;
    }
    if (value.length === 0 || value.length > CERT_STORE_MAX_KEY_LENGTH) {
        return false;
    }
    if (value.includes("\\") || /[\u0000-\u001f\u007f]/.test(value)) {
        return false;
    }
    const segments = value.split("/");
    for (const segment of segments) {
        if (segment.length === 0 || segment === "." || segment === "..") {
            return false;
        }
    }
    return true;
}

/** Normalize a List prefix (optional trailing slash stripped) or null when malformed. */
export function normalizeCertStorePrefix(value: unknown): string | null {
    if (typeof value !== "string") {
        return null;
    }
    const trimmed = value.replace(/\/+$/, "");
    if (trimmed.length === 0 || trimmed.length > CERT_STORE_MAX_KEY_LENGTH) {
        return null;
    }
    return isValidCertStoreKey(trimmed) ? trimmed : null;
}

/** Lock names are not secret, but must be well formed and free of traversal. */
export function isValidCertLockName(value: unknown): value is string {
    if (typeof value !== "string") {
        return false;
    }
    if (value.length === 0 || value.length > CERT_STORE_MAX_LOCK_NAME_LENGTH) {
        return false;
    }
    if (value === "." || value === ".." || value.includes("..")) {
        return false;
    }
    return LOCK_NAME_RE.test(value);
}

export function isValidCertLockTtlMs(value: unknown): value is number {
    return (
        typeof value === "number" && Number.isInteger(value) && value >= CERT_STORE_MIN_LOCK_TTL_MS && value <= CERT_STORE_MAX_LOCK_TTL_MS
    );
}

export function buildCertStoreAclContext(routes: readonly GatewayRoute[]): CertStoreAclContext {
    const hostnames = new Set<string>();
    const staticRouteIds = new Set<string>();
    for (const route of routes) {
        staticRouteIds.add(route.id);
        if (!route.enabled || route.ingressMode !== "hostname") {
            continue;
        }
        for (const raw of route.hostnames) {
            const hostname = raw.trim().toLowerCase().replace(/\.$/, "");
            if (hostname) {
                hostnames.add(hostname);
            }
        }
    }
    return { hostnames, staticRouteIds };
}

function emptyAcl(acl: Partial<CertStoreAclContext>): CertStoreAclContext {
    return {
        hostnames: acl.hostnames ?? new Set<string>(),
        staticRouteIds: acl.staticRouteIds ?? new Set<string>(),
    };
}

/**
 * Namespace ACL: acme/* is always allowed, certificates/<issuer>/<domain>/...
 * only for hostnames served by an enabled local route, impila_static/<routeId>/...
 * only for existing route ids. Absolute and traversal keys are rejected.
 */
export function certStoreKeyAllowed(key: unknown, aclInput: Partial<CertStoreAclContext>): boolean {
    if (!isValidCertStoreKey(key)) {
        return false;
    }
    const acl = emptyAcl(aclInput);
    const segments = key.split("/");
    if (segments[0] === "acme") {
        return segments.length >= 2;
    }
    if (segments[0] === "certificates") {
        if (segments.length < 3) {
            return false;
        }
        const domain = segments[2].toLowerCase();
        return acl.hostnames.has(domain);
    }
    if (segments[0] === CERT_STORE_STATIC_PREFIX) {
        if (segments.length < 2) {
            return false;
        }
        return acl.staticRouteIds.has(segments[1]);
    }
    return false;
}

/** List prefixes are limited to the acme and certificates namespaces. */
export function certStoreListPrefixAllowed(prefix: string): boolean {
    return prefix === "acme" || prefix === "certificates" || prefix.startsWith("acme/") || prefix.startsWith("certificates/");
}

/** ACL filter for keys returned by List: directory prefixes may be shown one level above allowed leaves. */
export function certStoreListKeyAllowed(key: unknown, aclInput: Partial<CertStoreAclContext>): boolean {
    if (!isValidCertStoreKey(key)) {
        return false;
    }
    const acl = emptyAcl(aclInput);
    const segments = key.split("/");
    if (segments[0] === "acme") {
        return segments.length >= 2;
    }
    if (segments[0] === "certificates") {
        if (segments.length <= 2) {
            return true;
        }
        const domain = segments[2].toLowerCase();
        return acl.hostnames.has(domain);
    }
    return certStoreKeyAllowed(key, acl);
}

export function staticCertificateStoreKeys(routeId: string): { certificateKey: string; privateKeyKey: string } {
    return {
        certificateKey: CERT_STORE_STATIC_PREFIX + "/" + routeId + "/cert.pem",
        privateKeyKey: CERT_STORE_STATIC_PREFIX + "/" + routeId + "/key.pem",
    };
}

/** True when a key holds a certificate that belongs in the overview inventory. */
export function isCertificateInventoryKey(key: string): boolean {
    if (key.startsWith("certificates/") && key.endsWith(".crt")) {
        return key.split("/").length >= 4;
    }
    return STATIC_ROUTE_KEY_RE.test(key) && key.endsWith("/cert.pem");
}

export function buildCertificateInventory(
    rows: readonly { key: string; value: Uint8Array }[],
    holdersInput: readonly string[],
): GatewayCertificate[] {
    const holders = Array.from(new Set(holdersInput)).sort((a, b) => a.localeCompare(b));
    const inventory: GatewayCertificate[] = [];
    for (const row of rows) {
        if (!isCertificateInventoryKey(row.key)) {
            continue;
        }
        const certificate = parseCertificatePem(row.value);
        if (!certificate) {
            continue;
        }
        const hostnames = certificateHostnames(certificate);
        if (hostnames.length === 0) {
            continue;
        }
        const notBeforeMs = Date.parse(certificate.validFrom);
        const notAfterMs = Date.parse(certificate.validTo);
        if (!Number.isFinite(notBeforeMs) || !Number.isFinite(notAfterMs)) {
            continue;
        }
        const source = row.key.startsWith(CERT_STORE_STATIC_PREFIX + "/") ? "static" : "acme";
        inventory.push({
            hostnames,
            issuer: certificate.issuer || "unknown",
            notBefore: new Date(notBeforeMs).toISOString(),
            notAfter: new Date(notAfterMs).toISOString(),
            source,
            holders: [...holders],
            shared: holders.length > 1,
        });
    }
    inventory.sort(
        (a, b) =>
            a.hostnames.join(",").localeCompare(b.hostnames.join(",")) ||
            a.source.localeCompare(b.source) ||
            a.notAfter.localeCompare(b.notAfter) ||
            a.issuer.localeCompare(b.issuer),
    );
    return inventory;
}

export function certificateExpiryWarnings(certificates: readonly GatewayCertificate[], nowMs: number): GatewayWarning[] {
    const warnings: GatewayWarning[] = [];
    for (const certificate of certificates) {
        const notAfterMs = Date.parse(certificate.notAfter);
        if (!Number.isFinite(notAfterMs)) {
            continue;
        }
        const label = certificate.hostnames.join(", ");
        const notBeforeMs = Date.parse(certificate.notBefore);
        const lifetimeMs =
            Number.isFinite(notBeforeMs) && notAfterMs > notBeforeMs ? notAfterMs - notBeforeMs : CERT_STORE_CERTIFICATE_EXPIRY_WARNING_MS;
        // Short-lived certificates (for example a 24h private CA) would otherwise
        // warn permanently; scale the window down to 20% of the certificate lifetime.
        const warningWindowMs = Math.min(CERT_STORE_CERTIFICATE_EXPIRY_WARNING_MS, Math.max(0, lifetimeMs * 0.2));
        if (notAfterMs <= nowMs) {
            warnings.push({
                code: "certificate-expired",
                message: "Certificate for " + label + " expired on " + certificate.notAfter,
            });
        } else if (notAfterMs - nowMs < warningWindowMs) {
            warnings.push({
                code: "certificate-expiring",
                message: "Certificate for " + label + " expires on " + certificate.notAfter,
            });
        }
    }
    return warnings;
}

function compareOrder(a: { version: number; writer: string }, b: { version: number; writer: string }): number {
    if (a.version !== b.version) {
        return a.version - b.version;
    }
    if (a.writer === b.writer) {
        return 0;
    }
    return a.writer < b.writer ? -1 : 1;
}

function compareLockRows(a: CertLockWireRow, b: CertLockWireRow): number {
    if (a.updatedAt !== b.updatedAt) {
        return a.updatedAt - b.updatedAt;
    }
    if (a.expiresAt !== b.expiresAt) {
        return a.expiresAt - b.expiresAt;
    }
    if (a.owner === b.owner) {
        return 0;
    }
    return a.owner < b.owner ? -1 : 1;
}

function lockRowToWire(row: CertLockRow): CertLockWireRow {
    return { name: row.name, owner: row.owner, expiresAt: row.expires_at, updatedAt: row.updated_at };
}

function decodeBase64Url(value: unknown): Buffer {
    if (typeof value !== "string" || !BASE64URL_RE.test(value)) {
        throw new CertStoreValidationError("invalid base64url value");
    }
    const decoded = Buffer.from(value, "base64url");
    if (decoded.length > CERT_STORE_MAX_VALUE_BYTES) {
        throw new CertStoreValidationError("value too large");
    }
    return decoded;
}

function encodeWireRecord(row: CertStoreRecord): CertStoreWireRecord {
    return {
        key: row.key,
        value: Buffer.from(row.value).toString("base64url"),
        version: row.version,
        writer: row.writer,
        updatedAt: row.updatedAt,
        tombstone: row.tombstone,
    };
}

function decodeWireRecord(raw: unknown): CertStoreRecord {
    if (!isRecord(raw)) {
        throw new CertStoreValidationError("record must be an object");
    }
    if (!isValidCertStoreKey(raw.key)) {
        throw new CertStoreValidationError("invalid key");
    }
    if (typeof raw.version !== "number" || !Number.isSafeInteger(raw.version) || raw.version <= 0) {
        throw new CertStoreValidationError("invalid version");
    }
    if (typeof raw.writer !== "string" || raw.writer.length === 0 || raw.writer.length > 128) {
        throw new CertStoreValidationError("invalid writer");
    }
    if (typeof raw.updatedAt !== "number" || !Number.isFinite(raw.updatedAt) || raw.updatedAt < 0) {
        throw new CertStoreValidationError("invalid updatedAt");
    }
    if (typeof raw.tombstone !== "boolean") {
        throw new CertStoreValidationError("invalid tombstone");
    }
    const value = decodeBase64Url(raw.value);
    if (raw.tombstone && value.length > 0) {
        throw new CertStoreValidationError("tombstone value must be empty");
    }
    return {
        key: raw.key,
        value,
        version: raw.version,
        writer: raw.writer,
        updatedAt: raw.updatedAt,
        tombstone: raw.tombstone,
    };
}

function rowToRecord(row: CertStoreRow, value: Uint8Array): CertStoreRecord {
    return {
        key: row.key,
        value: Uint8Array.from(value),
        version: row.version,
        writer: row.writer,
        updatedAt: row.updated_at,
        tombstone: row.tombstone === 1,
    };
}

/** Replicated certificate store, lease locks, ACL and overview inventory. */
export class CertStoreService {
    private readonly storeRepo: CertStoreRepository;
    private readonly lockRepo: CertLockRepository;
    private readonly dataDir: string;
    private readonly nodeIdProvider: () => string;
    private readonly peers: Pick<PeerService, "list"> | undefined;
    private readonly peerManager: CertStorePeerTransport | undefined;
    private readonly now: () => number;
    private readonly ackTimeoutMs: number;
    private readonly readTimeoutMs: number;
    private readonly syncTimeoutMs: number;
    private readonly syncIntervalMs: number;
    private readonly cleanupIntervalMs: number;
    private readonly lockTtlMs: number;
    private readonly tombstoneRetentionMs: number;
    private clock: number;
    private clockInitialized = false;
    private started = false;
    private syncTimer?: ReturnType<typeof setInterval>;
    private cleanupTimer?: ReturnType<typeof setInterval>;
    private encryptionKey?: Buffer;

    constructor(options: CertStoreServiceOptions) {
        this.storeRepo = options.storeRepo;
        this.lockRepo = options.lockRepo;
        this.dataDir = options.dataDir;
        this.nodeIdProvider = typeof options.nodeId === "function" ? options.nodeId : () => options.nodeId as string;
        this.peers = options.peers;
        this.peerManager = options.peerManager;
        this.now = options.now ?? (() => Date.now());
        this.ackTimeoutMs = options.ackTimeoutMs ?? CERT_STORE_DEFAULT_ACK_TIMEOUT_MS;
        this.readTimeoutMs = options.readTimeoutMs ?? CERT_STORE_DEFAULT_READ_TIMEOUT_MS;
        this.syncTimeoutMs = options.syncTimeoutMs ?? CERT_STORE_DEFAULT_SYNC_TIMEOUT_MS;
        this.syncIntervalMs = options.syncIntervalMs ?? CERT_STORE_DEFAULT_SYNC_INTERVAL_MS;
        this.cleanupIntervalMs = options.cleanupIntervalMs ?? CERT_STORE_DEFAULT_CLEANUP_INTERVAL_MS;
        this.lockTtlMs = options.lockTtlMs ?? CERT_STORE_DEFAULT_LOCK_TTL_MS;
        this.tombstoneRetentionMs = options.tombstoneRetentionMs ?? CERT_STORE_DEFAULT_TOMBSTONE_RETENTION_MS;
        this.clock = 0;
    }

    private get nodeId(): string {
        return this.nodeIdProvider();
    }

    private hasEncryptedRows(): boolean {
        for (const row of this.storeRepo.all()) {
            if (row.tombstone === 1) {
                continue;
            }
            if (hasCertStoreEncryptionMagic(row.value)) {
                return true;
            }
        }
        return false;
    }

    private getEncryptionKey(): Buffer {
        if (!this.encryptionKey) {
            this.encryptionKey = loadOrCreateCertStoreKey(certStoreKeyFilePath(this.dataDir), () => this.hasEncryptedRows());
        }
        return this.encryptionKey;
    }

    /** Fail closed if a key file is present (or required by encrypted rows) but unusable, without creating a key for metadata-only reads. */
    private assertEncryptionState(): void {
        if (this.encryptionKey) {
            return;
        }
        if (existsSync(certStoreKeyFilePath(this.dataDir)) || this.hasEncryptedRows()) {
            this.getEncryptionKey();
        }
    }

    private resolveRowValue(row: CertStoreRow): Buffer {
        if (row.tombstone === 1) {
            return Buffer.alloc(0);
        }
        const stored = Buffer.from(row.value);
        if (hasCertStoreEncryptionMagic(stored)) {
            return decryptCertStoreValue(this.getEncryptionKey(), row.key, stored);
        }
        // Legacy plaintext row: re-encrypt in place while preserving version/writer/timestamp semantics.
        const encrypted = encryptCertStoreValue(this.getEncryptionKey(), row.key, stored);
        this.storeRepo.upsert({
            key: row.key,
            value: encrypted,
            version: row.version,
            writer: row.writer,
            updatedAt: row.updated_at,
            tombstone: false,
        });
        return stored;
    }

    private logUndecryptableRow(row: CertStoreRow, error: CertStoreDecryptError): void {
        log.warn("certstore", "Skipping unreadable certificate store record " + row.key + " (" + error.message + ")");
    }

    private tryResolveRowValue(row: CertStoreRow): Buffer | null {
        try {
            return this.resolveRowValue(row);
        } catch (error) {
            if (error instanceof CertStoreDecryptError) {
                this.logUndecryptableRow(row, error);
                return null;
            }
            throw error;
        }
    }

    private rowToPlainRecord(row: CertStoreRow): CertStoreRecord {
        const value = row.tombstone === 1 ? new Uint8Array(0) : this.resolveRowValue(row);
        return rowToRecord(row, value);
    }

    private tryRowToPlainRecord(row: CertStoreRow): CertStoreRecord | null {
        try {
            return this.rowToPlainRecord(row);
        } catch (error) {
            if (error instanceof CertStoreDecryptError) {
                this.logUndecryptableRow(row, error);
                return null;
            }
            throw error;
        }
    }

    private migrateLegacyRows(): void {
        let migrated = 0;
        for (const row of this.storeRepo.all()) {
            if (row.tombstone === 1) {
                continue;
            }
            const stored = Buffer.from(row.value);
            if (hasCertStoreEncryptionMagic(stored)) {
                continue;
            }
            try {
                const encrypted = encryptCertStoreValue(this.getEncryptionKey(), row.key, stored);
                this.storeRepo.upsert({
                    key: row.key,
                    value: encrypted,
                    version: row.version,
                    writer: row.writer,
                    updatedAt: row.updated_at,
                    tombstone: false,
                });
                migrated++;
            } catch (error) {
                if (error instanceof CertStoreEncryptionError) {
                    throw error;
                }
                log.warn(
                    "certstore",
                    "Failed to encrypt legacy certificate store record " +
                        row.key +
                        " (" +
                        (error instanceof Error ? error.message : "unknown error") +
                        ")",
                );
            }
        }
        if (migrated > 0) {
            log.info("certstore", "Encrypted " + migrated + " legacy certificate store record(s) at rest");
        }
    }

    private ensureClock(): void {
        if (!this.clockInitialized) {
            this.clock = Math.max(this.clock, this.storeRepo.maxVersion());
            this.clockInitialized = true;
        }
    }

    start(): void {
        if (this.started) {
            return;
        }
        this.started = true;
        try {
            this.assertEncryptionState();
            this.migrateLegacyRows();
        } catch (error) {
            log.error("certstore", "Certificate store encryption unavailable: " + (error instanceof Error ? error.message : String(error)));
        }
        this.syncTimer = setInterval(() => {
            void this.syncWithMembers();
        }, this.syncIntervalMs);
        this.syncTimer.unref?.();
        this.cleanupTimer = setInterval(() => {
            this.cleanup();
        }, this.cleanupIntervalMs);
        this.cleanupTimer.unref?.();
    }

    stop(): void {
        this.started = false;
        if (this.syncTimer) {
            clearInterval(this.syncTimer);
            this.syncTimer = undefined;
        }
        if (this.cleanupTimer) {
            clearInterval(this.cleanupTimer);
            this.cleanupTimer = undefined;
        }
    }

    /** Peers that are online and advertise the shared certificate store capability. */
    getMembers(): Array<{ nodeId: string; name: string }> {
        if (!this.peers || !this.peerManager) {
            return [];
        }
        const members: Array<{ nodeId: string; name: string }> = [];
        for (const row of this.peers.list()) {
            if (row.node_id === this.nodeId) {
                continue;
            }
            if (!parseStoredPeerCapabilities(row.capabilities).includes(GATEWAY_CERTSTORE_CAPABILITY)) {
                continue;
            }
            if (this.peerManager.getStatus(row.node_id) !== "online") {
                continue;
            }
            members.push({ nodeId: row.node_id, name: row.name });
        }
        return members.sort((a, b) => a.nodeId.localeCompare(b.nodeId));
    }

    /** Node ids holding replicated certificate copies: local node plus current members. */
    holderNodeIds(): string[] {
        return Array.from(new Set([this.nodeId, ...this.getMembers().map((member) => member.nodeId)])).sort((a, b) => a.localeCompare(b));
    }

    private nextVersion(): number {
        this.ensureClock();
        const candidate = Math.max(this.now() * 1000, this.clock) + 1;
        this.clock = candidate;
        return candidate;
    }

    private allRowsMap(): Map<string, CertStoreRow> {
        const map = new Map<string, CertStoreRow>();
        for (const row of this.storeRepo.all()) {
            map.set(row.key, row);
        }
        return map;
    }

    private hiddenByAncestor(
        key: string,
        record: { version: number; writer: string },
        lookup: (key: string) => CertStoreRow | undefined,
    ): boolean {
        const segments = key.split("/");
        for (let index = 1; index < segments.length; index++) {
            const ancestor = lookup(segments.slice(0, index).join("/"));
            if (!ancestor || ancestor.tombstone !== 1) {
                continue;
            }
            if (compareOrder(ancestor, record) >= 0) {
                return true;
            }
        }
        return false;
    }

    private isVisible(row: CertStoreRow, lookup: (key: string) => CertStoreRow | undefined): boolean {
        if (row.tombstone === 1) {
            return false;
        }
        return !this.hiddenByAncestor(row.key, row, lookup);
    }

    private visibleRows(): CertStoreRow[] {
        const map = this.allRowsMap();
        const lookup = (key: string) => map.get(key);
        const visible: CertStoreRow[] = [];
        for (const row of map.values()) {
            if (this.isVisible(row, lookup)) {
                visible.push(row);
            }
        }
        return visible;
    }

    private visibleExactRow(key: string): CertStoreRow | undefined {
        const row = this.storeRepo.get(key);
        if (!row || row.tombstone === 1) {
            return undefined;
        }
        const lookup = (candidate: string) => (candidate === key ? row : this.storeRepo.get(candidate));
        return this.isVisible(row, lookup) ? row : undefined;
    }

    private localLoad(key: string): Buffer | null {
        const row = this.visibleExactRow(key);
        return row ? this.tryResolveRowValue(row) : null;
    }

    private localExists(key: string): boolean {
        const map = this.allRowsMap();
        const lookup = (candidate: string) => map.get(candidate);
        const exact = map.get(key);
        if (exact && this.isVisible(exact, lookup)) {
            return true;
        }
        const prefix = key + "/";
        for (const row of map.values()) {
            if (row.key.startsWith(prefix) && this.isVisible(row, lookup)) {
                return true;
            }
        }
        return false;
    }

    private localListKeys(prefix: string, recursive: boolean): string[] {
        const map = this.allRowsMap();
        const lookup = (candidate: string) => map.get(candidate);
        const base = prefix.replace(/\/+$/, "");
        const childPrefix = base + "/";
        const results = new Set<string>();
        for (const row of map.values()) {
            if (!row.key.startsWith(childPrefix) || !this.isVisible(row, lookup)) {
                continue;
            }
            const remainder = row.key.slice(childPrefix.length);
            const parts = remainder.split("/");
            if (recursive) {
                let current = base;
                for (const part of parts) {
                    current += "/" + part;
                    results.add(current);
                }
            } else {
                results.add(base + "/" + parts[0]);
            }
        }
        return Array.from(results).sort((a, b) => a.localeCompare(b));
    }

    private localStat(key: string): CertStoreStatInfo | null {
        const map = this.allRowsMap();
        const lookup = (candidate: string) => map.get(candidate);
        const exact = map.get(key);
        const exactVisible = exact && this.isVisible(exact, lookup) ? exact : undefined;
        const exactValue = exactVisible ? this.tryResolveRowValue(exactVisible) : null;
        const exactReadable = exactVisible !== undefined && exactValue !== null;
        const childPrefix = key + "/";
        let latestModified = exactReadable && exactVisible ? exactVisible.updated_at : 0;
        let hasDescendants = false;
        for (const row of map.values()) {
            if (!row.key.startsWith(childPrefix) || !this.isVisible(row, lookup)) {
                continue;
            }
            hasDescendants = true;
            if (row.updated_at > latestModified) {
                latestModified = row.updated_at;
            }
        }
        if (!exactReadable && !hasDescendants) {
            return null;
        }
        return {
            key,
            size: exactReadable && exactValue ? exactValue.byteLength : 0,
            modified: new Date(latestModified).toISOString(),
            isTerminal: exactReadable && !hasDescendants,
        };
    }

    private localEntriesUnder(prefix: string): CertStoreRecord[] {
        const map = this.allRowsMap();
        const lookup = (candidate: string) => map.get(candidate);
        const childPrefix = prefix.replace(/\/+$/, "") + "/";
        const entries: CertStoreRecord[] = [];
        for (const row of map.values()) {
            if (row.key.startsWith(childPrefix) && this.isVisible(row, lookup)) {
                const record = this.tryRowToPlainRecord(row);
                if (record) {
                    entries.push(record);
                }
            }
        }
        return entries.sort((a, b) => a.key.localeCompare(b.key));
    }

    private expandDescendantTombstones(key: string, version: number, writer: string, updatedAt: number): void {
        for (const row of this.storeRepo.listDescendants(key)) {
            if (row.version >= version) {
                continue;
            }
            this.storeRepo.upsert({
                key: row.key,
                value: new Uint8Array(0),
                version,
                writer,
                updatedAt,
                tombstone: true,
            });
        }
    }

    private applyRemoteRecord(record: CertStoreRecord): boolean {
        this.ensureClock();
        const encryptionKey = this.getEncryptionKey();
        const local = this.storeRepo.get(record.key);
        if (local && compareOrder(record, { version: local.version, writer: local.writer }) <= 0) {
            return false;
        }
        let stored: CertStoreRecord = { ...record };
        if (!stored.tombstone) {
            const lookup = (candidate: string) => (candidate === record.key ? local : this.storeRepo.get(candidate));
            if (this.hiddenByAncestor(record.key, record, lookup)) {
                stored = { ...stored, value: new Uint8Array(0), tombstone: true };
            }
        }
        this.storeRepo.upsert({
            key: stored.key,
            value: stored.tombstone ? new Uint8Array(0) : encryptCertStoreValue(encryptionKey, stored.key, stored.value),
            version: stored.version,
            writer: stored.writer,
            updatedAt: stored.updatedAt,
            tombstone: stored.tombstone,
        });
        this.clock = Math.max(this.clock, stored.version);
        if (stored.tombstone) {
            this.expandDescendantTombstones(stored.key, stored.version, stored.writer, stored.updatedAt);
        }
        return true;
    }

    private fanOut(event: string, args: unknown[], timeoutMs: number): Promise<unknown[]> {
        if (!this.peerManager) {
            return Promise.resolve([]);
        }
        const members = this.getMembers();
        if (members.length === 0) {
            return Promise.resolve([]);
        }
        return Promise.all(
            members.map(
                (member) =>
                    new Promise<unknown>((resolve) => {
                        let settled = false;
                        let timer: ReturnType<typeof setTimeout> | undefined;
                        const done = (reply: unknown) => {
                            if (settled) {
                                return;
                            }
                            settled = true;
                            if (timer) {
                                clearTimeout(timer);
                            }
                            resolve(reply);
                        };
                        timer = setTimeout(() => done(undefined), timeoutMs + 100);
                        timer.unref?.();
                        try {
                            this.peerManager?.call(
                                member.nodeId,
                                event,
                                args,
                                (replyArgs) => done(Array.isArray(replyArgs) ? replyArgs[0] : replyArgs),
                                timeoutMs,
                            );
                        } catch {
                            done(undefined);
                        }
                    }),
            ),
        );
    }

    private callPeer(peerNodeId: string, event: string, args: unknown[], timeoutMs: number): Promise<unknown> {
        if (!this.peerManager) {
            return Promise.resolve(undefined);
        }
        return new Promise<unknown>((resolve) => {
            let settled = false;
            let timer: ReturnType<typeof setTimeout> | undefined;
            const done = (reply: unknown) => {
                if (settled) {
                    return;
                }
                settled = true;
                if (timer) {
                    clearTimeout(timer);
                }
                resolve(reply);
            };
            timer = setTimeout(() => done(undefined), timeoutMs + 100);
            timer.unref?.();
            try {
                this.peerManager?.call(
                    peerNodeId,
                    event,
                    args,
                    (replyArgs) => done(Array.isArray(replyArgs) ? replyArgs[0] : replyArgs),
                    timeoutMs,
                );
            } catch {
                done(undefined);
            }
        });
    }

    private async replicatePut(record: CertStoreRecord): Promise<void> {
        if (!this.peerManager) {
            return;
        }
        const wire = encodeWireRecord(record);
        const replies = await this.fanOut(GATEWAY_CERTSTORE_EVENTS.put, [wire], this.ackTimeoutMs);
        const failed = replies.filter((reply) => !isRecord(reply) || reply.ok !== true).length;
        if (failed > 0) {
            log.debug("certstore", "Eager replication failed for " + failed + " peer(s); key will converge via anti-entropy");
        }
    }

    async store(key: string, value: Uint8Array | Buffer): Promise<void> {
        if (!isValidCertStoreKey(key)) {
            throw new CertStoreValidationError("invalid key");
        }
        const buffer = Buffer.from(value);
        if (buffer.length > CERT_STORE_MAX_VALUE_BYTES) {
            throw new CertStoreValidationError("value too large");
        }
        const encryptionKey = this.getEncryptionKey();
        const version = this.nextVersion();
        const updatedAt = this.now();
        const row = this.storeRepo.upsert({
            key,
            value: encryptCertStoreValue(encryptionKey, key, buffer),
            version,
            writer: this.nodeId,
            updatedAt,
            tombstone: false,
        });
        await this.replicatePut(rowToRecord(row, buffer));
    }

    async delete(key: string): Promise<void> {
        if (!isValidCertStoreKey(key)) {
            throw new CertStoreValidationError("invalid key");
        }
        this.assertEncryptionState();
        const updatedAt = this.now();
        const version = this.nextVersion();
        const row = this.storeRepo.upsert({ key, value: new Uint8Array(0), version, writer: this.nodeId, updatedAt, tombstone: true });
        for (const descendant of this.storeRepo.listDescendants(key)) {
            if (descendant.version >= version) {
                continue;
            }
            this.storeRepo.upsert({
                key: descendant.key,
                value: new Uint8Array(0),
                version,
                writer: this.nodeId,
                updatedAt,
                tombstone: true,
            });
        }
        await this.replicatePut(rowToRecord(row, new Uint8Array(0)));
    }

    async load(key: string): Promise<Buffer | null> {
        if (!isValidCertStoreKey(key)) {
            throw new CertStoreValidationError("invalid key");
        }
        this.assertEncryptionState();
        const local = this.localLoad(key);
        if (local) {
            return local;
        }
        if (!this.peerManager || this.getMembers().length === 0) {
            return null;
        }
        const replies = await this.fanOut(GATEWAY_CERTSTORE_EVENTS.get, [key], this.readTimeoutMs);
        for (const reply of replies) {
            if (!isRecord(reply) || reply.ok !== true) {
                continue;
            }
            if (reply.entry !== undefined) {
                try {
                    this.applyRemoteRecord(decodeWireRecord(reply.entry));
                } catch {
                    // Ignore malformed peer records; the local replica stays authoritative.
                }
            }
        }
        return this.localLoad(key);
    }

    async exists(key: string): Promise<boolean> {
        if (!isValidCertStoreKey(key)) {
            throw new CertStoreValidationError("invalid key");
        }
        this.assertEncryptionState();
        if (this.localExists(key)) {
            return true;
        }
        if (!this.peerManager || this.getMembers().length === 0) {
            return false;
        }
        const replies = await this.fanOut(GATEWAY_CERTSTORE_EVENTS.get, [key], this.readTimeoutMs);
        let peerExists = false;
        for (const reply of replies) {
            if (!isRecord(reply) || reply.ok !== true) {
                continue;
            }
            if (reply.exists === true) {
                peerExists = true;
            }
            if (reply.entry !== undefined) {
                try {
                    this.applyRemoteRecord(decodeWireRecord(reply.entry));
                } catch {
                    // Ignore malformed peer records.
                }
            }
        }
        if (this.localExists(key)) {
            return true;
        }
        if (peerExists) {
            await this.readThroughList(key, true);
            return this.localExists(key);
        }
        return false;
    }

    private async readThroughList(prefix: string, recursive: boolean): Promise<void> {
        if (!this.peerManager) {
            return;
        }
        const replies = await this.fanOut(GATEWAY_CERTSTORE_EVENTS.list, [prefix, recursive], this.readTimeoutMs);
        for (const reply of replies) {
            if (!isRecord(reply) || reply.ok !== true || !Array.isArray(reply.entries)) {
                continue;
            }
            for (const raw of reply.entries) {
                try {
                    this.applyRemoteRecord(decodeWireRecord(raw));
                } catch {
                    // Ignore malformed entries from peers.
                }
            }
        }
    }

    async list(prefix: string, recursive: boolean): Promise<string[]> {
        const normalized = normalizeCertStorePrefix(prefix);
        if (!normalized) {
            throw new CertStoreValidationError("invalid prefix");
        }
        this.assertEncryptionState();
        const local = this.localListKeys(normalized, recursive);
        if (local.length > 0) {
            return local;
        }
        if (!this.peerManager || this.getMembers().length === 0) {
            return local;
        }
        await this.readThroughList(normalized, recursive);
        return this.localListKeys(normalized, recursive);
    }

    async stat(key: string): Promise<CertStoreStatInfo | null> {
        if (!isValidCertStoreKey(key)) {
            throw new CertStoreValidationError("invalid key");
        }
        this.assertEncryptionState();
        const local = this.localStat(key);
        if (local) {
            return local;
        }
        if (!this.peerManager || this.getMembers().length === 0) {
            return null;
        }
        const replies = await this.fanOut(GATEWAY_CERTSTORE_EVENTS.get, [key], this.readTimeoutMs);
        let peerExists = false;
        for (const reply of replies) {
            if (!isRecord(reply) || reply.ok !== true) {
                continue;
            }
            if (reply.exists === true) {
                peerExists = true;
            }
            if (reply.entry !== undefined) {
                try {
                    this.applyRemoteRecord(decodeWireRecord(reply.entry));
                } catch {
                    // Ignore malformed peer records.
                }
            }
        }
        const afterGet = this.localStat(key);
        if (afterGet) {
            return afterGet;
        }
        if (peerExists) {
            await this.readThroughList(key, true);
            return this.localStat(key);
        }
        return null;
    }

    async saveStaticCertificate(routeId: string, certificatePem: string, privateKeyPem: string): Promise<void> {
        const keys = staticCertificateStoreKeys(routeId);
        await this.store(keys.certificateKey, Buffer.from(certificatePem, "utf8"));
        await this.store(keys.privateKeyKey, Buffer.from(privateKeyPem, "utf8"));
    }

    async loadStaticCertificate(routeId: string): Promise<{ certificatePem: string; privateKeyPem: string } | null> {
        const keys = staticCertificateStoreKeys(routeId);
        const [certificate, privateKey] = await Promise.all([this.load(keys.certificateKey), this.load(keys.privateKeyKey)]);
        if (!certificate || !privateKey) {
            return null;
        }
        return { certificatePem: certificate.toString("utf8"), privateKeyPem: privateKey.toString("utf8") };
    }

    async deleteStaticCertificates(routeId: string): Promise<void> {
        await this.delete(CERT_STORE_STATIC_PREFIX + "/" + routeId);
    }

    private localLockConflict(name: string, owner: string, nowMs: number): CertLockRow | null {
        const existing = this.lockRepo.get(name);
        if (existing && existing.owner !== owner && existing.expires_at > nowMs) {
            return existing;
        }
        return null;
    }

    async acquireLock(name: string, ttlMs?: number, owner: string = this.nodeId): Promise<{ ttlMs: number }> {
        if (!isValidCertLockName(name)) {
            throw new CertStoreValidationError("invalid lock name");
        }
        const ttl = ttlMs ?? this.lockTtlMs;
        if (!isValidCertLockTtlMs(ttl)) {
            throw new CertStoreValidationError("invalid ttlMs");
        }
        const nowMs = this.now();
        const conflict = this.localLockConflict(name, owner, nowMs);
        if (conflict) {
            throw new CertStoreLockedError(conflict.owner);
        }
        const previous = this.lockRepo.get(name) ?? null;
        this.lockRepo.upsert({ name, owner, expiresAt: nowMs + ttl, updatedAt: nowMs });
        if (this.peerManager) {
            const replies = await this.fanOut(GATEWAY_CERTSTORE_EVENTS.lock, [{ action: "acquire", name, ttlMs: ttl }], this.ackTimeoutMs);
            let holder: string | null = null;
            for (const reply of replies) {
                if (!isRecord(reply) || reply.ok !== true) {
                    continue;
                }
                if (reply.acquired !== true && typeof reply.holder === "string" && reply.holder !== owner) {
                    holder = reply.holder;
                    break;
                }
            }
            if (holder !== null) {
                if (previous && previous.owner === owner) {
                    this.lockRepo.upsert({
                        name,
                        owner: previous.owner,
                        expiresAt: previous.expires_at,
                        updatedAt: previous.updated_at,
                    });
                } else {
                    this.lockRepo.deleteOwned(name, owner);
                }
                await this.fanOut(GATEWAY_CERTSTORE_EVENTS.lock, [{ action: "release", name }], this.readTimeoutMs);
                throw new CertStoreLockedError(holder);
            }
        }
        return { ttlMs: ttl };
    }

    async renewLock(name: string, ttlMs?: number, owner: string = this.nodeId): Promise<{ ttlMs: number }> {
        if (!isValidCertLockName(name)) {
            throw new CertStoreValidationError("invalid lock name");
        }
        const ttl = ttlMs ?? this.lockTtlMs;
        if (!isValidCertLockTtlMs(ttl)) {
            throw new CertStoreValidationError("invalid ttlMs");
        }
        const nowMs = this.now();
        const existing = this.lockRepo.get(name);
        if (!existing || existing.owner !== owner || existing.expires_at <= nowMs) {
            throw new CertStoreLockLostError();
        }
        this.lockRepo.upsert({ name, owner, expiresAt: nowMs + ttl, updatedAt: nowMs });
        if (this.peerManager) {
            await this.fanOut(GATEWAY_CERTSTORE_EVENTS.lock, [{ action: "renew", name, ttlMs: ttl }], this.ackTimeoutMs);
        }
        return { ttlMs: ttl };
    }

    async releaseLock(name: string, owner: string = this.nodeId): Promise<void> {
        if (!isValidCertLockName(name)) {
            throw new CertStoreValidationError("invalid lock name");
        }
        const existing = this.lockRepo.get(name);
        if (!existing || existing.owner !== owner) {
            return;
        }
        this.lockRepo.deleteOwned(name, owner);
        if (this.peerManager) {
            await this.fanOut(GATEWAY_CERTSTORE_EVENTS.lock, [{ action: "release", name }], this.ackTimeoutMs);
        }
    }

    getInventory(): GatewayCertificate[] {
        const rows: Array<{ key: string; value: Uint8Array }> = [];
        try {
            for (const row of this.visibleRows()) {
                const value = this.tryResolveRowValue(row);
                if (value) {
                    rows.push({ key: row.key, value: Uint8Array.from(value) });
                }
            }
        } catch (error) {
            if (error instanceof CertStoreEncryptionError) {
                log.warn("certstore", "Certificate inventory unavailable: " + error.message);
                return buildCertificateInventory([], this.holderNodeIds());
            }
            throw error;
        }
        return buildCertificateInventory(rows, this.holderNodeIds());
    }

    buildDigest(): CertStoreDigest {
        this.assertEncryptionState();
        const entries: CertStoreDigestEntry[] = this.storeRepo.all().map((row) => ({
            key: row.key,
            version: row.version,
            writer: row.writer,
            updatedAt: row.updated_at,
            tombstone: row.tombstone === 1,
        }));
        const locks: CertLockWireRow[] = this.lockRepo.all().map(lockRowToWire);
        return { entries, locks };
    }

    private decodeDigest(raw: unknown): CertStoreDigest {
        if (!isRecord(raw) || !Array.isArray(raw.entries) || !Array.isArray(raw.locks)) {
            throw new CertStoreValidationError("invalid digest");
        }
        if (raw.entries.length > CERT_STORE_MAX_SYNC_ENTRIES || raw.locks.length > CERT_STORE_MAX_SYNC_ENTRIES) {
            throw new CertStoreValidationError("digest too large");
        }
        const entries: CertStoreDigestEntry[] = [];
        for (const rawEntry of raw.entries) {
            if (!isRecord(rawEntry)) {
                throw new CertStoreValidationError("invalid digest entry");
            }
            if (!isValidCertStoreKey(rawEntry.key)) {
                throw new CertStoreValidationError("invalid digest key");
            }
            if (typeof rawEntry.version !== "number" || !Number.isSafeInteger(rawEntry.version) || rawEntry.version <= 0) {
                throw new CertStoreValidationError("invalid digest version");
            }
            if (typeof rawEntry.writer !== "string" || rawEntry.writer.length === 0 || rawEntry.writer.length > 128) {
                throw new CertStoreValidationError("invalid digest writer");
            }
            if (typeof rawEntry.updatedAt !== "number" || !Number.isFinite(rawEntry.updatedAt) || rawEntry.updatedAt < 0) {
                throw new CertStoreValidationError("invalid digest updatedAt");
            }
            if (typeof rawEntry.tombstone !== "boolean") {
                throw new CertStoreValidationError("invalid digest tombstone");
            }
            entries.push({
                key: rawEntry.key,
                version: rawEntry.version,
                writer: rawEntry.writer,
                updatedAt: rawEntry.updatedAt,
                tombstone: rawEntry.tombstone,
            });
        }
        const locks: CertLockWireRow[] = [];
        for (const rawLock of raw.locks) {
            locks.push(this.decodeLockRow(rawLock));
        }
        return { entries, locks };
    }

    private decodeLockRow(raw: unknown): CertLockWireRow {
        if (!isRecord(raw)) {
            throw new CertStoreValidationError("invalid lock row");
        }
        const name = raw.name;
        if (!isValidCertLockName(name)) {
            throw new CertStoreValidationError("invalid lock name");
        }
        if (typeof raw.owner !== "string" || raw.owner.length === 0 || raw.owner.length > 128) {
            throw new CertStoreValidationError("invalid lock owner");
        }
        if (typeof raw.expiresAt !== "number" || !Number.isFinite(raw.expiresAt) || raw.expiresAt < 0) {
            throw new CertStoreValidationError("invalid lock expiresAt");
        }
        if (typeof raw.updatedAt !== "number" || !Number.isFinite(raw.updatedAt) || raw.updatedAt < 0) {
            throw new CertStoreValidationError("invalid lock updatedAt");
        }
        return { name, owner: raw.owner, expiresAt: raw.expiresAt, updatedAt: raw.updatedAt };
    }

    private mergeLockRow(row: CertLockWireRow): boolean {
        const existing = this.lockRepo.get(row.name);
        if (existing && compareLockRows(row, lockRowToWire(existing)) <= 0) {
            return false;
        }
        this.lockRepo.upsert({ name: row.name, owner: row.owner, expiresAt: row.expiresAt, updatedAt: row.updatedAt });
        return true;
    }

    /** Anti-entropy handshake: answer a peer digest with our newer records and what we need. */
    receivePeerSync(
        peerNodeId: string,
        raw: unknown,
    ): { ok: true; entries: CertStoreWireRecord[]; need: string[]; locks: CertLockWireRow[]; needLocks: string[] } {
        void peerNodeId;
        this.assertEncryptionState();
        const digest = this.decodeDigest(raw);
        const digestEntries = new Map(digest.entries.map((entry) => [entry.key, entry]));
        const digestLocks = new Map(digest.locks.map((lock) => [lock.name, lock]));
        const entries: CertStoreWireRecord[] = [];
        const need: string[] = [];
        const localMap = this.allRowsMap();
        for (const row of localMap.values()) {
            const remote = digestEntries.get(row.key);
            if (!remote || compareOrder(row, remote) > 0) {
                const record = this.tryRowToPlainRecord(row);
                if (record) {
                    entries.push(encodeWireRecord(record));
                }
            }
        }
        for (const remote of digest.entries) {
            const local = localMap.get(remote.key);
            if (!local || compareOrder(remote, local) > 0) {
                need.push(remote.key);
            }
        }
        const locks = this.lockRepo
            .all()
            .map(lockRowToWire)
            .filter((lock) => {
                const remote = digestLocks.get(lock.name);
                return !remote || compareLockRows(lock, remote) > 0;
            });
        const needLocks = digest.locks
            .filter((remote) => {
                const local = this.lockRepo.get(remote.name);
                return !local || compareLockRows(remote, lockRowToWire(local)) > 0;
            })
            .map((lock) => lock.name);
        return { ok: true, entries, need, locks, needLocks };
    }

    async initiateSync(peerNodeId: string): Promise<void> {
        if (!this.peerManager) {
            return;
        }
        const digest = this.buildDigest();
        const reply = await this.callPeer(peerNodeId, GATEWAY_CERTSTORE_EVENTS.sync, [digest], this.syncTimeoutMs);
        if (!isRecord(reply) || reply.ok !== true) {
            return;
        }
        if (Array.isArray(reply.entries)) {
            for (const raw of reply.entries) {
                try {
                    this.applyRemoteRecord(decodeWireRecord(raw));
                } catch {
                    // Ignore malformed records from peers.
                }
            }
        }
        if (Array.isArray(reply.locks)) {
            for (const rawLock of reply.locks) {
                try {
                    this.mergeLockRow(this.decodeLockRow(rawLock));
                } catch {
                    // Ignore malformed lock rows from peers.
                }
            }
        }
        const needKeys = Array.isArray(reply.need)
            ? reply.need.filter((key): key is string => typeof key === "string" && isValidCertStoreKey(key))
            : [];
        await Promise.all(
            needKeys.map(async (key) => {
                const row = this.storeRepo.get(key);
                if (!row) {
                    return;
                }
                const record = this.tryRowToPlainRecord(row);
                if (!record) {
                    return;
                }
                await this.callPeer(peerNodeId, GATEWAY_CERTSTORE_EVENTS.put, [encodeWireRecord(record)], this.ackTimeoutMs);
            }),
        );
        const needLocks = Array.isArray(reply.needLocks)
            ? reply.needLocks.filter((name): name is string => typeof name === "string" && isValidCertLockName(name))
            : [];
        await Promise.all(
            needLocks.map(async (name) => {
                const lock = this.lockRepo.get(name);
                if (!lock) {
                    return;
                }
                await this.callPeer(
                    peerNodeId,
                    GATEWAY_CERTSTORE_EVENTS.lock,
                    [{ action: "merge", row: lockRowToWire(lock) }],
                    this.ackTimeoutMs,
                );
            }),
        );
    }

    async syncWithMembers(): Promise<void> {
        for (const member of this.getMembers()) {
            try {
                await this.initiateSync(member.nodeId);
            } catch (error) {
                log.debug(
                    "certstore",
                    "Certificate store sync with peer failed: " + (error instanceof Error ? error.message : String(error)),
                );
            }
        }
    }

    handlePeerReady(nodeId: string): void {
        if (!this.peerManager) {
            return;
        }
        const member = this.getMembers().some((candidate) => candidate.nodeId === nodeId);
        if (!member) {
            return;
        }
        void this.initiateSync(nodeId).catch((error) => {
            log.debug("certstore", "Certificate store catch-up failed: " + (error instanceof Error ? error.message : String(error)));
        });
    }

    cleanup(): void {
        const nowMs = this.now();
        this.lockRepo.deleteExpired(nowMs);
        this.storeRepo.pruneTombstones(nowMs - this.tombstoneRetentionMs);
    }

    /** Peer event: apply one replicated record (store or tombstone). */
    receivePeerPut(_peerNodeId: string, raw: unknown): { ok: true; applied: boolean; version: number } {
        this.assertEncryptionState();
        const record = decodeWireRecord(raw);
        const applied = this.applyRemoteRecord(record);
        return { ok: true, applied, version: record.version };
    }

    /** Peer event: read-through load/exists. */
    getForPeer(rawKey: unknown): { ok: true; found: boolean; exists: boolean; entry?: CertStoreWireRecord } {
        if (!isValidCertStoreKey(rawKey)) {
            throw new CertStoreValidationError("invalid key");
        }
        this.assertEncryptionState();
        const row = this.visibleExactRow(rawKey);
        const record = row ? this.tryRowToPlainRecord(row) : null;
        return {
            ok: true,
            found: record !== null,
            exists: this.localExists(rawKey),
            ...(record ? { entry: encodeWireRecord(record) } : {}),
        };
    }

    /** Peer event: read-through list returning full visible records (values included). */
    listForPeer(rawPrefix: unknown, recursive: boolean): { ok: true; entries: CertStoreWireRecord[] } {
        const prefix = normalizeCertStorePrefix(rawPrefix);
        if (!prefix) {
            throw new CertStoreValidationError("invalid prefix");
        }
        this.assertEncryptionState();
        void recursive;
        const entries = this.localEntriesUnder(prefix).map(encodeWireRecord);
        if (entries.length > CERT_STORE_MAX_LIST_ENTRIES) {
            throw new CertStoreValidationError("list too large");
        }
        return { ok: true, entries };
    }

    /** Peer event: lock acquire/renew/release/merge. Owner is the tunnel peer for lease actions. */
    handlePeerLock(peerNodeId: string, raw: unknown): Record<string, unknown> {
        if (!isRecord(raw)) {
            throw new CertStoreValidationError("invalid lock request");
        }
        const action = typeof raw.action === "string" ? raw.action : "";
        const nowMs = this.now();
        if (action === "merge") {
            const lockRow = this.decodeLockRow(raw.row);
            const applied = this.mergeLockRow(lockRow);
            return { ok: true, applied };
        }
        const name = raw.name;
        if (!isValidCertLockName(name)) {
            throw new CertStoreValidationError("invalid lock name");
        }
        if (action === "acquire") {
            const ttl = raw.ttlMs === undefined ? this.lockTtlMs : raw.ttlMs;
            if (!isValidCertLockTtlMs(ttl)) {
                throw new CertStoreValidationError("invalid ttlMs");
            }
            const conflict = this.localLockConflict(name, peerNodeId, nowMs);
            if (conflict) {
                return { ok: true, acquired: false, holder: conflict.owner, ttlMs: ttl };
            }
            this.lockRepo.upsert({ name, owner: peerNodeId, expiresAt: nowMs + ttl, updatedAt: nowMs });
            return { ok: true, acquired: true, ttlMs: ttl };
        }
        if (action === "renew") {
            const ttl = raw.ttlMs === undefined ? this.lockTtlMs : raw.ttlMs;
            if (!isValidCertLockTtlMs(ttl)) {
                throw new CertStoreValidationError("invalid ttlMs");
            }
            const existing = this.lockRepo.get(name);
            if (!existing || existing.owner !== peerNodeId || existing.expires_at <= nowMs) {
                return { ok: true, renewed: false, ttlMs: ttl };
            }
            this.lockRepo.upsert({ name, owner: peerNodeId, expiresAt: nowMs + ttl, updatedAt: nowMs });
            return { ok: true, renewed: true, ttlMs: ttl };
        }
        if (action === "release") {
            const released = this.lockRepo.deleteOwned(name, peerNodeId);
            return { ok: true, released };
        }
        throw new CertStoreValidationError("invalid lock action");
    }
}
