import { createPrivateKey, X509Certificate } from "node:crypto";
import { ValidationError } from "../util";

/** Upper bounds for BYO static certificate uploads (PEM text). */
export const MAX_STATIC_CERT_PEM_LENGTH = 128 * 1024;
export const MAX_STATIC_KEY_PEM_LENGTH = 128 * 1024;

/** Extract the first PEM certificate block from a PEM bundle. */
export function firstCertificatePem(pem: string): string | null {
    const match = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/);
    return match ? match[0] : null;
}

/** Parse the leaf certificate from a PEM string or buffer; null when invalid. */
export function parseCertificatePem(pem: string | Uint8Array): X509Certificate | null {
    const text = typeof pem === "string" ? pem : Buffer.from(pem).toString("utf8");
    const block = firstCertificatePem(text);
    if (!block) {
        return null;
    }
    try {
        return new X509Certificate(block);
    } catch {
        return null;
    }
}

function decodeSubjectComponent(value: string): string {
    return value.replace(/\\(.)/g, "$1").trim().toLowerCase();
}

/** DNS names covered by a certificate: SAN DNS entries, falling back to the subject CN. */
export function certificateHostnames(cert: X509Certificate): string[] {
    const names: string[] = [];
    const san = typeof cert.subjectAltName === "string" ? cert.subjectAltName : "";
    for (const part of san.split(",")) {
        const trimmed = part.trim();
        if (!trimmed.toUpperCase().startsWith("DNS:")) {
            continue;
        }
        const name = trimmed.slice(4).trim().toLowerCase().replace(/\.$/, "");
        if (name && !names.includes(name)) {
            names.push(name);
        }
    }
    if (names.length > 0) {
        return names;
    }
    const cnMatch = /(?:^|,)\s*CN=((?:[^,\\]|\\.)+)/i.exec(cert.subject);
    if (cnMatch) {
        const cn = decodeSubjectComponent(cnMatch[1]).replace(/\.$/, "");
        if (cn) {
            names.push(cn);
        }
    }
    return names;
}

/** True when a certificate DNS name (exact or single-label wildcard) covers host. */
export function certificateNameMatchesHost(certificateName: string, host: string): boolean {
    const name = certificateName.trim().toLowerCase().replace(/\.$/, "");
    const normalizedHost = host.trim().toLowerCase().replace(/\.$/, "");
    if (!name || !normalizedHost) {
        return false;
    }
    if (name === normalizedHost) {
        return true;
    }
    if (name.startsWith("*.")) {
        const suffix = name.slice(1);
        if (!normalizedHost.endsWith(suffix)) {
            return false;
        }
        const prefix = normalizedHost.slice(0, normalizedHost.length - suffix.length);
        return prefix.length > 0 && !prefix.includes(".");
    }
    return false;
}

/** True when the certificate covers every route hostname (exact SAN/CN or wildcard). */
export function certificateCoversHostnames(cert: X509Certificate, hostnames: readonly string[]): boolean {
    const names = certificateHostnames(cert);
    if (names.length === 0) {
        return false;
    }
    return hostnames.every((host) => names.some((name) => certificateNameMatchesHost(name, host)));
}

function normalizePem(pem: string): string {
    return pem.trim() + "\n";
}

export interface ValidatedStaticCertificate {
    certificatePem: string;
    privateKeyPem: string;
    certificate: X509Certificate;
}

/**
 * Validate a BYO certificate/key pair for a static hostname route: parseable PEM,
 * matching key, not expired at `nowMs`, and covering every route hostname.
 */
export function validateStaticCertificate(
    input: { certificatePem: unknown; privateKeyPem: unknown },
    hostnames: readonly string[],
    nowMs: number = Date.now(),
): ValidatedStaticCertificate {
    if (typeof input.certificatePem !== "string" || typeof input.privateKeyPem !== "string") {
        throw new ValidationError("staticCertificate must include certificatePem and privateKeyPem strings");
    }
    const certificatePem = input.certificatePem;
    const privateKeyPem = input.privateKeyPem;
    if (certificatePem.length === 0 || certificatePem.length > MAX_STATIC_CERT_PEM_LENGTH) {
        throw new ValidationError("staticCertificate.certificatePem is empty or too large");
    }
    if (privateKeyPem.length === 0 || privateKeyPem.length > MAX_STATIC_KEY_PEM_LENGTH) {
        throw new ValidationError("staticCertificate.privateKeyPem is empty or too large");
    }
    if (!certificatePem.includes("-----BEGIN CERTIFICATE-----") || !certificatePem.includes("-----END CERTIFICATE-----")) {
        throw new ValidationError("staticCertificate.certificatePem must be a PEM certificate");
    }
    if (!/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(privateKeyPem) || !privateKeyPem.includes("-----END ")) {
        throw new ValidationError("staticCertificate.privateKeyPem must be a PEM private key");
    }
    const certificate = parseCertificatePem(certificatePem);
    if (!certificate) {
        throw new ValidationError("staticCertificate.certificatePem is not a valid X.509 certificate");
    }
    let keyObject;
    try {
        keyObject = createPrivateKey(privateKeyPem);
    } catch {
        throw new ValidationError("staticCertificate.privateKeyPem is not a valid private key");
    }
    if (!certificate.checkPrivateKey(keyObject)) {
        throw new ValidationError("staticCertificate private key does not match the certificate");
    }
    const notAfterMs = Date.parse(certificate.validTo);
    if (!Number.isFinite(notAfterMs) || notAfterMs <= nowMs) {
        throw new ValidationError("staticCertificate certificate is expired");
    }
    if (!certificateCoversHostnames(certificate, hostnames)) {
        throw new ValidationError("staticCertificate certificate does not cover every route hostname");
    }
    return {
        certificatePem: normalizePem(certificatePem),
        privateKeyPem: normalizePem(privateKeyPem),
        certificate,
    };
}
