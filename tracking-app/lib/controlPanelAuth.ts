import crypto from "crypto";

/*
 * Verifies the short-lived tokens the Control Panel mints for signed-in staff.
 *
 * This app has its own database and its own deployment, so it cannot look a person up in
 * the Control Panel's. Instead of sharing a database, the two share a statement: the
 * Control Panel signs a token saying who someone is and what role they hold, and this
 * verifies the signature.
 *
 * Why not accept a Firebase ID token directly, which would be less work? Because Identity
 * Platform mints those from an email and password alone, without the Control Panel being
 * involved. Such a token proves the password and nothing else. The Control Panel only
 * issues one of these after a valid two-factor session, so holding one means the second
 * factor was satisfied. A stolen password is not enough to get in here.
 */

const EXPECTED_ISSUER = "conversio-control-panel";
const EXPECTED_AUDIENCE = "conversio-tracking-app";

// Consultant and above. The Tracking App holds experiment configuration for every client,
// so a client role has no business here even when one exists in the Control Panel.
const ALLOWED_ROLES = new Set(["superuser", "admin", "consultant"]);

export interface ControlPanelUser {
  uid: string;
  email: string | null;
  role: string;
}

export type VerifyFailure =
  | "no_secret"
  | "malformed"
  | "bad_algorithm"
  | "bad_signature"
  | "wrong_issuer"
  | "wrong_audience"
  | "expired"
  | "missing_claims";

export type VerifyResult = { ok: true; user: ControlPanelUser } | { ok: false; reason: VerifyFailure };

// Regex replace rather than replaceAll: the project's TypeScript target predates it.
const base64UrlDecode = (segment: string): string =>
  Buffer.from(segment.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");

/**
 * Compares two signatures without leaking how much of them matched.
 *
 * A plain === returns as soon as it finds a difference, so how long it takes reveals the
 * length of the matching prefix, which is enough to reconstruct a signature one character
 * at a time. timingSafeEqual always reads both buffers in full.
 */
const signaturesMatch = (a: string, b: string): boolean => {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
};

export function verifyControlPanelToken(token: string | null, now: Date = new Date()): VerifyResult {
  const secret = process.env.CONTROL_PANEL_JWT_SECRET;
  if (!secret) return { ok: false, reason: "no_secret" };
  if (!token) return { ok: false, reason: "malformed" };

  const parts = token.split(".");
  if (parts.length !== 3) return { ok: false, reason: "malformed" };

  const [encodedHeader, encodedPayload, signature] = parts;

  let header: { alg?: string };
  let payload: Record<string, unknown>;
  try {
    header = JSON.parse(base64UrlDecode(encodedHeader));
    payload = JSON.parse(base64UrlDecode(encodedPayload));
  } catch {
    return { ok: false, reason: "malformed" };
  }

  /*
   * The algorithm is ours, not the token's. Reading alg from the header and then using it
   * is the classic JWT break: a forger sets alg to "none", or swaps HMAC for RSA so our
   * public key is treated as a shared secret. We always compute HS256 and refuse anything
   * that claims to be otherwise.
   */
  if (header?.alg !== "HS256") return { ok: false, reason: "bad_algorithm" };

  const expected = crypto
    .createHmac("sha256", secret)
    .update(`${encodedHeader}.${encodedPayload}`)
    .digest("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=/g, "");

  if (!signaturesMatch(signature, expected)) return { ok: false, reason: "bad_signature" };

  // Only now is the payload worth reading: everything above this line ran on unverified
  // input, everything below it on a statement the Control Panel actually made.
  if (payload.iss !== EXPECTED_ISSUER) return { ok: false, reason: "wrong_issuer" };
  if (payload.aud !== EXPECTED_AUDIENCE) return { ok: false, reason: "wrong_audience" };

  const expiry = payload.exp;
  if (typeof expiry !== "number") return { ok: false, reason: "missing_claims" };
  if (expiry * 1000 <= now.getTime()) return { ok: false, reason: "expired" };

  const uid = payload.sub;
  const role = payload.role;
  if (typeof uid !== "string" || !uid || typeof role !== "string" || !role) {
    return { ok: false, reason: "missing_claims" };
  }

  return {
    ok: true,
    user: { uid, email: typeof payload.email === "string" ? payload.email : null, role },
  };
}

export const isAllowedRole = (role: string): boolean => ALLOWED_ROLES.has(role);

export const bearerTokenFrom = (request: Request): string | null => {
  const header = request.headers.get("authorization");
  if (!header?.startsWith("Bearer ")) return null;
  const token = header.slice("Bearer ".length).trim();
  return token.length > 0 ? token : null;
};
