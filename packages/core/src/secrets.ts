/**
 * Secret redaction for anything that may be logged or returned in an error message.
 * The control plane runs every log line through `redactSecrets` (tested).
 */
import { hmacSha256Hex, newId, safeEqual, sha256Hex } from './crypto.js';

const PATTERNS: Array<[RegExp, string]> = [
  [/\bhk_[0-9a-z_]{20,}/g, 'hk_[REDACTED]'],
  [/\bhka_[0-9a-z]{20,}/g, 'hka_[REDACTED]'],
  [/\bpypi-[A-Za-z0-9_-]{20,}/g, 'pypi-[REDACTED]'],
  [/\bnpm_[A-Za-z0-9]{20,}/g, 'npm_[REDACTED]'],
  [/\bsb_(secret|publishable)_[A-Za-z0-9_-]{10,}/g, 'sb_$1_[REDACTED]'],
  [/\be2b_[0-9a-f]{20,}/g, 'e2b_[REDACTED]'],
  [/\bsk-(ant-|proj-)?[A-Za-z0-9_-]{20,}/g, 'sk-[REDACTED]'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, '[REDACTED_JWT]'],
  [/(postgres(?:ql)?:\/\/[^:\s/]+:)[^@\s]+@/g, '$1[REDACTED]@'],
  [/(authorization:\s*bearer\s+)\S+/gi, '$1[REDACTED]'],
  [/(\/v1\/links\/)[A-Za-z0-9_.-]+/g, '$1[REDACTED]'],
];

export function redactSecrets(text: string): string {
  let out = text;
  for (const [re, rep] of PATTERNS) out = out.replace(re, rep);
  return out;
}

// ------------------------------------------------------------------ approver tokens

const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';

/** A fresh approver token: `hka_` + 40 random base32 chars. Only its hash is stored. */
export function newApproverToken(): string {
  const bytes = new Uint8Array(40);
  globalThis.crypto.getRandomValues(bytes);
  let s = '';
  for (const b of bytes) s += ALPHABET[b % 32];
  return `hka_${s}`;
}

export function hashApproverToken(token: string): string {
  return sha256Hex(`hennesey-approver-token:${token}`);
}

export const isApproverToken = (t: string) => t.startsWith('hka_');

// ------------------------------------------------------------------ signed one-click approval links

export interface LinkClaims {
  link_id: string;
  approval_id: string;
  approver_id: string;
  decision: 'approve' | 'deny';
  expires_at: string;
}

function linkPayload(c: LinkClaims): string {
  return `${c.link_id}|${c.approval_id}|${c.approver_id}|${c.decision}|${c.expires_at}`;
}

export function newLinkId(): string {
  return newId('lnk');
}

/** Token = `<link_id>.<hmac>`; the server looks the link up by id and recomputes the HMAC. */
export function signLinkToken(c: LinkClaims, secret: string): string {
  return `${c.link_id}.${hmacSha256Hex(secret, linkPayload(c))}`;
}

export function parseLinkToken(token: string): { link_id: string; sig: string } | null {
  const m = /^(lnk_[0-9a-z]{26})\.([0-9a-f]{64})$/.exec(token);
  return m ? { link_id: m[1], sig: m[2] } : null;
}

export function verifyLinkSignature(c: LinkClaims, sig: string, secrets: string[]): boolean {
  return secrets.some((s) => safeEqual(hmacSha256Hex(s, linkPayload(c)), sig));
}
