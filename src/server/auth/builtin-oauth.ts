import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { URL, URLSearchParams } from "node:url";

/**
 * Deterministically derived credentials for FolderForge's Zero-Config Web MCP Gateway.
 */
export interface DerivedWebMcpCredentials {
  clientId: string;
  clientSecret: string;
  approvalPin: string;
  secretPathSegment: string;
}

/**
 * Configuration options for {@link createBuiltinOAuthGateway}.
 */
export interface BuiltinOAuthOptions {
  primaryCredential: string;
  serverName?: string;
  mcpPath?: string;
  defaultScopes?: string[];
  tokenTtlSeconds?: number;
}

/**
 * Verified claims extracted from a valid `ffoa_...` bearer access token.
 */
export interface VerifiedBuiltinOAuthAccess {
  clientId: string;
  subject: string;
  scopes: string[];
  expiresAt: number;
}

/**
 * Built-in Zero-Config OAuth 2.0 Authorization Server & Secret-Path URL Gateway.
 */
export interface BuiltinOAuthGateway {
  readonly credentials: DerivedWebMcpCredentials;
  /**
   * Handles OAuth discovery, DCR, authorize UI, and token endpoints if pathname matches:
   * - GET /.well-known/oauth-authorization-server (and path-suffixed /.well-known/oauth-authorization-server/mcp)
   * - GET /.well-known/openid-configuration (and /.well-known/openid-configuration/mcp)
   * - GET /.well-known/oauth-protected-resource (and /.well-known/oauth-protected-resource/mcp)
   * - POST /oauth/register (RFC 7591 Dynamic Client Registration)
   * - GET /oauth/authorize & POST /oauth/authorize (Interactive Tactical Obsidian Forge consent page)
   * - POST /oauth/token (authorization_code, refresh_token, client_credentials; Basic Auth + body auth; PKCE S256 & plain & optional)
   * - OPTIONS on any of the above paths (204 CORS preflight)
   * Returns true if the request was handled and response ended; false if pathname is unrelated.
   */
  handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<boolean>;
  /** Verify an "ffoa_..." bearer token issued by this gateway. Returns undefined if invalid/expired. */
  verifyAccessToken(bearerToken: string): VerifiedBuiltinOAuthAccess | undefined;
  /**
   * Constant-time check whether `pathname` (e.g. "/mcp/k_<secret>" or "/mcp/gemini/k_<secret>")
   * or query `?access_key=k_<secret>` matches `credentials.secretPathSegment`.
   */
  matchesSecretPath(pathname: string, searchParams?: URLSearchParams): boolean;
  /** True when a valid secret-path request specifically targets the `/mcp/gemini` surface. */
  isGeminiSecretPath(pathname: string, searchParams?: URLSearchParams): boolean;
  /** Build RFC 9728 WWW-Authenticate header value for 401 responses on /mcp. */
  buildWwwAuthenticateChallenge(req: IncomingMessage): string;
}

interface TokenSignedPayload {
  typ: "at" | "rt";
  sub: string;
  cid: string;
  scp: string[];
  exp: number;
  iat: number;
}

interface DcrClientPayload {
  redirect_uris: string[];
  name: string;
  pub: boolean;
}

interface StoredAuthorizationCode {
  clientId: string;
  redirectUri: string;
  scopes: string[];
  codeChallenge?: string;
  codeChallengeMethod?: "S256" | "plain";
  resource?: string;
  expiresAt: number;
}

interface AuthorizeBoundParams {
  clientId: string;
  redirectUri: string;
  scopes: string[];
  state?: string;
  codeChallenge?: string;
  codeChallengeMethod?: "S256" | "plain";
  resource?: string;
}

interface ExtractedClientAuth {
  clientId?: string;
  clientSecret?: string;
  invalidBasicHeader: boolean;
}

const DEFAULT_SERVER_NAME = "FolderForge MCP Gateway";
const DEFAULT_MCP_PATH = "/mcp";
const DEFAULT_SCOPES: readonly string[] = ["folderforge.mcp.read", "folderforge.mcp.write"];
const DEFAULT_TOKEN_TTL_SECONDS = 86_400;
const REFRESH_TOKEN_TTL_SECONDS = 30 * 86_400;
const AUTH_CODE_TTL_MS = 300_000;
const MAX_ACTIVE_AUTH_CODES = 500;
const CSRF_TTL_SECONDS = 600;
const MAX_BODY_BYTES = 65_536;

const HTTPS_TUNNEL_SUFFIXES: readonly string[] = [
  ".trycloudflare.com",
  ".lhr.life",
  ".pinggy.link",
  ".a.free.pinggy.link",
  ".serveo.net",
  ".serveousercontent.com",
  ".loca.lt",
  ".ngrok-free.app",
  ".ngrok.io",
  ".ts.net",
];

class BodyTooLargeError extends Error {
  constructor() {
    super("Request body exceeds 64KB limit");
    this.name = "BodyTooLargeError";
  }
}

/**
 * Derive deterministic OAuth client credentials, 6-digit approval PIN, and secret URL path segment
 * from FolderForge's primary credential using domain-separated HMAC-SHA256 labels.
 */
export function deriveWebMcpCredentials(primaryCredential: string): DerivedWebMcpCredentials {
  if (primaryCredential.length === 0) {
    throw new Error("primaryCredential must be a non-empty string");
  }

  const clientIdHex = createHmac("sha256", primaryCredential)
    .update("ff-builtin-oauth-client-id-v1", "utf8")
    .digest("hex")
    .slice(0, 24);

  const clientSecretB64 = createHmac("sha256", primaryCredential)
    .update("ff-builtin-oauth-client-secret-v1", "utf8")
    .digest("base64url");

  const pinDigest = createHmac("sha256", primaryCredential)
    .update("ff-builtin-oauth-pin-v1", "utf8")
    .digest();
  const pinValue = (pinDigest.readUInt32BE(0) % 900_000) + 100_000;

  const secretPathB64 = createHmac("sha256", primaryCredential)
    .update("ff-secret-url-path-v1", "utf8")
    .digest("base64url");

  return {
    clientId: `ff_client_${clientIdHex}`,
    clientSecret: `ffs_${clientSecretB64}`,
    approvalPin: String(pinValue),
    secretPathSegment: `k_${secretPathB64}`,
  };
}

/**
 * Resolve the external public origin (`scheme://host`) for incoming HTTP requests behind reverse proxies
 * and HTTPS tunnels (Cloudflare Quick Tunnels, Pinggy, localhost.run, Serveo, ngrok, Tailscale, bore.pub).
 */
export function resolveRequestPublicOrigin(req: IncomingMessage, fallbackOrigin?: string): string {
  const forwardedProtoRaw = getFirstHeaderToken(req.headers["x-forwarded-proto"]);
  const forwardedHostRaw = getFirstHeaderToken(req.headers["x-forwarded-host"]);
  const hostHeaderRaw = getFirstHeaderToken(req.headers.host);

  const candidateHost = forwardedHostRaw ?? hostHeaderRaw ?? "";
  const sanitizedHost = candidateHost.replace(/[^a-zA-Z0-9.\-:[\]]/g, "");

  if (sanitizedHost.length === 0) {
    if (fallbackOrigin !== undefined && fallbackOrigin.trim().length > 0) {
      return normalizeFallbackOrigin(fallbackOrigin);
    }
    return "http://127.0.0.1";
  }

  const hostWithoutPort = extractHostnameWithoutPort(sanitizedHost).toLowerCase();
  const forwardedProto = forwardedProtoRaw?.toLowerCase();
  const isHttpsTunnel = HTTPS_TUNNEL_SUFFIXES.some((suffix) => hostWithoutPort.endsWith(suffix));
  const isLoopbackOrBore =
    hostWithoutPort === "127.0.0.1" ||
    hostWithoutPort === "localhost" ||
    hostWithoutPort === "[::1]" ||
    hostWithoutPort === "bore.pub";

  let protocol: "http" | "https";
  if (isHttpsTunnel) {
    protocol = "https";
  } else if (forwardedProto === "https" || forwardedProto === "http") {
    protocol = forwardedProto;
  } else if (isLoopbackOrBore) {
    protocol = "http";
  } else if (isTlsSocket(req)) {
    protocol = "https";
  } else if (fallbackOrigin !== undefined && fallbackOrigin.trim().toLowerCase().startsWith("https://")) {
    protocol = "https";
  } else {
    protocol = "http";
  }

  return `${protocol}://${sanitizedHost}`;
}

/**
 * Create a standalone, stateless-token OAuth 2.0 Authorization Server & Secret-Path Gateway for FolderForge.
 */
export function createBuiltinOAuthGateway(options: BuiltinOAuthOptions): BuiltinOAuthGateway {
  const credentials = deriveWebMcpCredentials(options.primaryCredential);
  const serverName =
    options.serverName !== undefined && options.serverName.trim().length > 0
      ? options.serverName.trim()
      : DEFAULT_SERVER_NAME;
  const mcpPath = normalizeMcpPath(options.mcpPath ?? DEFAULT_MCP_PATH);
  const defaultScopes =
    options.defaultScopes !== undefined && options.defaultScopes.length > 0
      ? deduplicateNonEmpty(options.defaultScopes)
      : [...DEFAULT_SCOPES];
  const tokenTtlSeconds =
    options.tokenTtlSeconds !== undefined &&
    Number.isFinite(options.tokenTtlSeconds) &&
    options.tokenTtlSeconds > 0
      ? Math.floor(options.tokenTtlSeconds)
      : DEFAULT_TOKEN_TTL_SECONDS;

  const accessTokenKey = deriveSubKey(options.primaryCredential, "ff-builtin-oauth-at-signing-key-v1");
  const refreshTokenKey = deriveSubKey(options.primaryCredential, "ff-builtin-oauth-rt-signing-key-v1");
  const dcrClientKey = deriveSubKey(options.primaryCredential, "ff-builtin-oauth-dcr-client-key-v1");
  const dcrSecretKey = deriveSubKey(options.primaryCredential, "ff-builtin-oauth-dcr-secret-key-v1");
  const csrfSigningKey = deriveSubKey(options.primaryCredential, "ff-builtin-oauth-csrf-key-v1");

  const activeAuthorizationCodes = new Map<string, StoredAuthorizationCode>();

  const geminiMcpPath = mcpPath === "/" ? "/gemini" : `${mcpPath}/gemini`;
  const oauthAsPaths = new Set<string>([
    "/.well-known/oauth-authorization-server",
    `/.well-known/oauth-authorization-server${mcpPath === "/" ? "" : mcpPath}`,
    `/.well-known/oauth-authorization-server${geminiMcpPath}`,
  ]);
  const openIdPaths = new Set<string>([
    "/.well-known/openid-configuration",
    `/.well-known/openid-configuration${mcpPath === "/" ? "" : mcpPath}`,
    `/.well-known/openid-configuration${geminiMcpPath}`,
  ]);
  const protectedResourcePaths = new Set<string>([
    "/.well-known/oauth-protected-resource",
    `/.well-known/oauth-protected-resource${mcpPath === "/" ? "" : mcpPath}`,
    `/.well-known/oauth-protected-resource${geminiMcpPath}`,
  ]);

  function isManagedPathname(pathname: string): boolean {
    return (
      oauthAsPaths.has(pathname) ||
      openIdPaths.has(pathname) ||
      protectedResourcePaths.has(pathname) ||
      pathname === "/oauth/register" ||
      pathname === "/oauth/authorize" ||
      pathname === "/oauth/token"
    );
  }

  function signToken(
    typ: "at" | "rt",
    subject: string,
    clientId: string,
    scopes: string[],
    ttlSeconds: number,
  ): string {
    const nowSec = Math.floor(Date.now() / 1000);
    const payload: TokenSignedPayload = {
      typ,
      sub: subject,
      cid: clientId,
      scp: scopes,
      exp: nowSec + ttlSeconds,
      iat: nowSec,
    };
    const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
    const signingKey = typ === "at" ? accessTokenKey : refreshTokenKey;
    const sigB64 = createHmac("sha256", signingKey).update(payloadB64, "utf8").digest("base64url");
    const prefix = typ === "at" ? "ffoa_" : "ffor_";
    return `${prefix}${payloadB64}.${sigB64}`;
  }

  function verifySignedToken(
    rawToken: string,
    expectedType: "at" | "rt",
  ): TokenSignedPayload | undefined {
    const trimmed = rawToken.trim();
    const unprefixedBearer =
      expectedType === "at" && /^Bearer\s+/i.test(trimmed)
        ? trimmed.replace(/^Bearer\s+/i, "").trim()
        : trimmed;

    const expectedPrefix = expectedType === "at" ? "ffoa_" : "ffor_";
    if (!unprefixedBearer.startsWith(expectedPrefix)) {
      return undefined;
    }

    const body = unprefixedBearer.slice(expectedPrefix.length);
    const dotIndex = body.indexOf(".");
    if (dotIndex <= 0 || body.indexOf(".", dotIndex + 1) !== -1) {
      return undefined;
    }

    const payloadB64 = body.slice(0, dotIndex);
    const sigB64 = body.slice(dotIndex + 1);
    if (!isBase64UrlSegment(payloadB64) || !isBase64UrlSegment(sigB64)) {
      return undefined;
    }

    const signingKey = expectedType === "at" ? accessTokenKey : refreshTokenKey;
    const expectedSig = createHmac("sha256", signingKey)
      .update(payloadB64, "utf8")
      .digest("base64url");

    if (!constantTimeEqual(sigB64, expectedSig)) {
      return undefined;
    }

    let parsed: unknown;
    try {
      const jsonText = Buffer.from(payloadB64, "base64url").toString("utf8");
      parsed = JSON.parse(jsonText) as unknown;
    } catch {
      return undefined;
    }

    if (!isPlainObject(parsed)) {
      return undefined;
    }

    const typ = parsed["typ"];
    const sub = parsed["sub"];
    const cid = parsed["cid"];
    const scp = parsed["scp"];
    const exp = parsed["exp"];
    const iat = parsed["iat"];

    if (
      typ !== expectedType ||
      typeof sub !== "string" ||
      sub.length === 0 ||
      typeof cid !== "string" ||
      cid.length === 0 ||
      !isStringArray(scp) ||
      typeof exp !== "number" ||
      !Number.isFinite(exp) ||
      typeof iat !== "number" ||
      !Number.isFinite(iat)
    ) {
      return undefined;
    }

    const nowSec = Math.floor(Date.now() / 1000);
    if (exp <= nowSec) {
      return undefined;
    }

    return {
      typ: expectedType,
      sub,
      cid,
      scp: [...scp],
      exp,
      iat,
    };
  }

  function createDcrClientCredentials(payload: DcrClientPayload): {
    clientId: string;
    clientSecret?: string;
  } {
    const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
    const sigB64 = createHmac("sha256", dcrClientKey).update(payloadB64, "utf8").digest("base64url");
    const clientId = `ffdcr_${payloadB64}.${sigB64}`;
    if (payload.pub) {
      return { clientId };
    }
    const secretB64 = createHmac("sha256", dcrSecretKey)
      .update(clientId, "utf8")
      .digest("base64url");
    return {
      clientId,
      clientSecret: `ffdcs_${secretB64}`,
    };
  }

  function deriveExpectedDcrSecret(dcrClientId: string): string {
    const secretB64 = createHmac("sha256", dcrSecretKey)
      .update(dcrClientId, "utf8")
      .digest("base64url");
    return `ffdcs_${secretB64}`;
  }

  function verifyDcrClientId(clientId: string): DcrClientPayload | undefined {
    if (!clientId.startsWith("ffdcr_")) {
      return undefined;
    }
    const body = clientId.slice("ffdcr_".length);
    const dotIndex = body.indexOf(".");
    if (dotIndex <= 0 || body.indexOf(".", dotIndex + 1) !== -1) {
      return undefined;
    }
    const payloadB64 = body.slice(0, dotIndex);
    const sigB64 = body.slice(dotIndex + 1);
    if (!isBase64UrlSegment(payloadB64) || !isBase64UrlSegment(sigB64)) {
      return undefined;
    }

    const expectedSig = createHmac("sha256", dcrClientKey)
      .update(payloadB64, "utf8")
      .digest("base64url");
    if (!constantTimeEqual(sigB64, expectedSig)) {
      return undefined;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")) as unknown;
    } catch {
      return undefined;
    }

    if (!isPlainObject(parsed)) {
      return undefined;
    }

    const redirectUris = parsed["redirect_uris"];
    const name = parsed["name"];
    const pub = parsed["pub"];
    if (
      !isStringArray(redirectUris) ||
      redirectUris.length === 0 ||
      typeof name !== "string" ||
      typeof pub !== "boolean"
    ) {
      return undefined;
    }

    return {
      redirect_uris: [...redirectUris],
      name,
      pub,
    };
  }

  function createCsrfToken(bound: AuthorizeBoundParams): string {
    const exp = Math.floor(Date.now() / 1000) + CSRF_TTL_SECONDS;
    const nonce = randomBytes(12).toString("base64url");
    const payloadObj = {
      exp,
      nonce,
      cid: bound.clientId,
      ruri: bound.redirectUri,
      scp: bound.scopes,
      ...(bound.state !== undefined ? { st: bound.state } : {}),
      ...(bound.codeChallenge !== undefined ? { cc: bound.codeChallenge } : {}),
      ...(bound.codeChallengeMethod !== undefined ? { ccm: bound.codeChallengeMethod } : {}),
      ...(bound.resource !== undefined ? { res: bound.resource } : {}),
    };
    const payloadB64 = Buffer.from(JSON.stringify(payloadObj), "utf8").toString("base64url");
    const sigB64 = createHmac("sha256", csrfSigningKey)
      .update(payloadB64, "utf8")
      .digest("base64url");
    return `ffcsrf_${payloadB64}.${sigB64}`;
  }

  function decodeAndVerifyCsrfToken(token: string): AuthorizeBoundParams | undefined {
    if (!token.startsWith("ffcsrf_")) {
      return undefined;
    }
    const body = token.slice("ffcsrf_".length);
    const dotIdx = body.indexOf(".");
    if (dotIdx <= 0 || body.indexOf(".", dotIdx + 1) !== -1) {
      return undefined;
    }
    const payloadB64 = body.slice(0, dotIdx);
    const sigB64 = body.slice(dotIdx + 1);
    if (!isBase64UrlSegment(payloadB64) || !isBase64UrlSegment(sigB64)) {
      return undefined;
    }

    const expectedSig = createHmac("sha256", csrfSigningKey)
      .update(payloadB64, "utf8")
      .digest("base64url");
    if (!constantTimeEqual(sigB64, expectedSig)) {
      return undefined;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")) as unknown;
    } catch {
      return undefined;
    }

    if (!isPlainObject(parsed)) {
      return undefined;
    }

    const exp = parsed["exp"];
    const cid = parsed["cid"];
    const ruri = parsed["ruri"];
    const scp = parsed["scp"];
    const st = parsed["st"];
    const cc = parsed["cc"];
    const ccm = parsed["ccm"];
    const resourceVal = parsed["res"];

    if (
      typeof exp !== "number" ||
      !Number.isSafeInteger(exp) ||
      exp < Math.floor(Date.now() / 1000) ||
      typeof cid !== "string" ||
      cid.length === 0 ||
      typeof ruri !== "string" ||
      ruri.length === 0 ||
      !isStringArray(scp) ||
      scp.length === 0
    ) {
      return undefined;
    }

    if (ccm !== undefined && ccm !== "S256" && ccm !== "plain") {
      return undefined;
    }

    return {
      clientId: cid,
      redirectUri: ruri,
      scopes: [...scp],
      ...(typeof st === "string" && st.length > 0 ? { state: st } : {}),
      ...(typeof cc === "string" && cc.length > 0 ? { codeChallenge: cc } : {}),
      ...(ccm !== undefined ? { codeChallengeMethod: ccm } : {}),
      ...(typeof resourceVal === "string" && resourceVal.length > 0
        ? { resource: resourceVal }
        : {}),
    };
  }

  function storeSingleUseAuthorizationCode(record: StoredAuthorizationCode): string {
    const now = Date.now();
    for (const [existingCode, existingEntry] of activeAuthorizationCodes) {
      if (existingEntry.expiresAt <= now) {
        activeAuthorizationCodes.delete(existingCode);
      }
    }
    while (activeAuthorizationCodes.size >= MAX_ACTIVE_AUTH_CODES) {
      const oldestKey = activeAuthorizationCodes.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      activeAuthorizationCodes.delete(oldestKey);
    }

    const code = `ffcode_${randomBytes(32).toString("base64url")}`;
    activeAuthorizationCodes.set(code, record);
    return code;
  }

  function consumeSingleUseAuthorizationCode(code: string): StoredAuthorizationCode | undefined {
    const record = activeAuthorizationCodes.get(code);
    if (record === undefined) {
      return undefined;
    }
    activeAuthorizationCodes.delete(code);
    if (record.expiresAt <= Date.now()) {
      return undefined;
    }
    return record;
  }

  function resolveScopes(rawScope: string | undefined): string[] {
    if (rawScope === undefined || rawScope.trim().length === 0) {
      return [...defaultScopes];
    }
    const tokens = deduplicateNonEmpty(rawScope.split(/[\s,]+/));
    const wantsOffline = tokens.includes("offline_access");
    if (tokens.length === 0 || tokens.includes("mcp")) {
      return wantsOffline ? [...defaultScopes, "offline_access"] : [...defaultScopes];
    }

    const matchingDefault = tokens.filter((scope) => defaultScopes.includes(scope));
    if (matchingDefault.length > 0) {
      return wantsOffline ? [...matchingDefault, "offline_access"] : matchingDefault;
    }

    return wantsOffline ? [...defaultScopes, "offline_access"] : [...defaultScopes];
  }

  function handleDiscoveryMetadata(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
  ): void {
    const origin = resolveRequestPublicOrigin(req);
    const advertisedScopes = defaultScopes.includes("offline_access")
      ? defaultScopes
      : [...defaultScopes, "offline_access"];
    const targetResourcePath = pathname.endsWith("/gemini") ? geminiMcpPath : mcpPath;
    if (protectedResourcePaths.has(pathname)) {
      sendJson(res, 200, {
        resource: `${origin}${targetResourcePath}`,
        authorization_servers: [origin],
        scopes_supported: advertisedScopes,
        bearer_methods_supported: ["header"],
        resource_name: serverName,
      });
      return;
    }

    const isOpenId = openIdPaths.has(pathname);
    sendJson(res, 200, {
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      registration_endpoint: `${origin}/oauth/register`,
      scopes_supported: advertisedScopes,
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token", "client_credentials"],
      token_endpoint_auth_methods_supported: [
        "client_secret_basic",
        "client_secret_post",
        "none",
      ],
      code_challenge_methods_supported: ["S256", "plain"],
      service_documentation: `${origin}${targetResourcePath}`,
      ...(isOpenId
        ? {
            subject_types_supported: ["public"],
            id_token_signing_alg_values_supported: ["HS256"],
          }
        : {}),
    });
  }

  async function handleDynamicClientRegistration(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    let rawBody: string;
    try {
      rawBody = await readRequestBody(req, MAX_BODY_BYTES);
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        sendJson(res, 413, {
          error: "invalid_client_metadata",
          error_description: "Registration payload exceeds 64KB limit",
        });
        return;
      }
      sendJson(res, 400, {
        error: "invalid_client_metadata",
        error_description: "Failed to read registration request body",
      });
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody) as unknown;
    } catch {
      sendJson(res, 400, {
        error: "invalid_client_metadata",
        error_description: "Registration body must be valid JSON",
      });
      return;
    }

    if (!isPlainObject(parsed)) {
      sendJson(res, 400, {
        error: "invalid_client_metadata",
        error_description: "Registration body must be a JSON object",
      });
      return;
    }

    const rawRedirectUris = parsed["redirect_uris"];
    if (!isStringArray(rawRedirectUris) || rawRedirectUris.length === 0 || rawRedirectUris.length > 25) {
      sendJson(res, 400, {
        error: "invalid_redirect_uri",
        error_description: "redirect_uris must be a non-empty array of valid redirect URLs",
      });
      return;
    }

    const validatedRedirectUris: string[] = [];
    for (const candidateUri of rawRedirectUris) {
      if (!isValidDcrRedirectUri(candidateUri)) {
        sendJson(res, 400, {
          error: "invalid_redirect_uri",
          error_description: `Invalid redirect_uri "${candidateUri}": must be https:// or loopback http://`,
        });
        return;
      }
      validatedRedirectUris.push(candidateUri);
    }

    const rawAuthMethod = parsed["token_endpoint_auth_method"];
    let authMethod: "none" | "client_secret_basic" | "client_secret_post" = "client_secret_basic";
    if (rawAuthMethod !== undefined) {
      if (
        rawAuthMethod === "none" ||
        rawAuthMethod === "client_secret_basic" ||
        rawAuthMethod === "client_secret_post"
      ) {
        authMethod = rawAuthMethod;
      } else {
        sendJson(res, 400, {
          error: "invalid_client_metadata",
          error_description: "Unsupported token_endpoint_auth_method",
        });
        return;
      }
    }

    const rawClientName = parsed["client_name"];
    const clientName =
      typeof rawClientName === "string" && rawClientName.trim().length > 0
        ? rawClientName.trim().slice(0, 120)
        : "MCP Dynamic Client";

    const rawGrantTypes = parsed["grant_types"];
    const grantTypes =
      isStringArray(rawGrantTypes) && rawGrantTypes.length > 0
        ? deduplicateNonEmpty(rawGrantTypes)
        : ["authorization_code", "refresh_token"];

    const rawResponseTypes = parsed["response_types"];
    const responseTypes =
      isStringArray(rawResponseTypes) && rawResponseTypes.length > 0
        ? deduplicateNonEmpty(rawResponseTypes)
        : ["code"];

    const dcrIssued = createDcrClientCredentials({
      redirect_uris: validatedRedirectUris,
      name: clientName,
      pub: authMethod === "none",
    });

    const issuedAt = Math.floor(Date.now() / 1000);
    sendJson(res, 201, {
      client_id: dcrIssued.clientId,
      ...(dcrIssued.clientSecret !== undefined
        ? {
            client_secret: dcrIssued.clientSecret,
            client_secret_expires_at: 0,
          }
        : {}),
      client_id_issued_at: issuedAt,
      client_name: clientName,
      redirect_uris: validatedRedirectUris,
      token_endpoint_auth_method: authMethod,
      grant_types: grantTypes,
      response_types: responseTypes,
    });
  }

  async function handleAuthorizeEndpoint(
    req: IncomingMessage,
    res: ServerResponse,
    queryParams: URLSearchParams,
  ): Promise<void> {
    const method = (req.method ?? "GET").toUpperCase();
    let formParams: Record<string, string> = {};

    if (method === "POST") {
      try {
        const rawBody = await readRequestBody(req, MAX_BODY_BYTES);
        formParams = parseBodyKeyValues(rawBody, getFirstHeaderToken(req.headers["content-type"]));
      } catch (err) {
        const status = err instanceof BodyTooLargeError ? 413 : 400;
        sendHtml(
          res,
          status,
          renderErrorPageHtml(serverName, "Yêu cầu không hợp lệ (Invalid Request)", "Dữ liệu biểu mẫu vượt quá giới hạn hoặc không hợp lệ."),
        );
        return;
      }
    }

    const readParam = (key: string): string | undefined => {
      const fromBody = formParams[key];
      if (fromBody !== undefined) {
        return fromBody;
      }
      const fromQuery = queryParams.get(key);
      return fromQuery !== null ? fromQuery : undefined;
    };

    const verifiedCsrf =
      method === "POST"
        ? decodeAndVerifyCsrfToken((formParams["csrf_token"] ?? "").trim())
        : undefined;

    const explicitClientId = readParam("client_id")?.trim();
    const explicitRedirectUri = readParam("redirect_uri")?.trim();
    const clientId =
      explicitClientId !== undefined && explicitClientId.length > 0
        ? explicitClientId
        : (verifiedCsrf?.clientId ?? "");
    const redirectUri =
      explicitRedirectUri !== undefined && explicitRedirectUri.length > 0
        ? explicitRedirectUri
        : (verifiedCsrf?.redirectUri ?? "");

    const responseType = (readParam("response_type") ?? "code").trim();
    const rawScope = readParam("scope");
    const explicitState = readParam("state");
    const state = explicitState !== undefined ? explicitState : verifiedCsrf?.state;

    const explicitChallengeRaw = readParam("code_challenge");
    const explicitChallenge =
      explicitChallengeRaw !== undefined && explicitChallengeRaw.trim().length > 0
        ? explicitChallengeRaw.trim()
        : undefined;
    const codeChallenge =
      explicitChallengeRaw !== undefined ? explicitChallenge : verifiedCsrf?.codeChallenge;

    const explicitMethodRaw = readParam("code_challenge_method");
    const explicitResourceRaw = readParam("resource");
    const explicitResource =
      explicitResourceRaw !== undefined && explicitResourceRaw.trim().length > 0
        ? explicitResourceRaw.trim()
        : undefined;
    const resource =
      explicitResourceRaw !== undefined ? explicitResource : verifiedCsrf?.resource;

    if (method === "POST" && verifiedCsrf === undefined && clientId.length === 0) {
      sendHtml(
        res,
        403,
        renderErrorPageHtml(
          serverName,
          "Mã bảo vệ CSRF không hợp lệ (Invalid CSRF Token)",
          "Phiên xác nhận OAuth 2.0 đã hết hạn hoặc thiếu mã bảo vệ CSRF.",
        ),
      );
      return;
    }

    if (clientId.length === 0 || clientId.length > 4096) {
      sendHtml(
        res,
        400,
        renderErrorPageHtml(
          serverName,
          "Thiếu định danh ứng dụng (Missing client_id)",
          "Yêu cầu OAuth 2.0 thiếu tham số bắt buộc client_id.",
        ),
      );
      return;
    }

    if (!isValidAuthorizeRedirectUri(redirectUri)) {
      sendHtml(
        res,
        400,
        renderErrorPageHtml(
          serverName,
          "Địa chỉ chuyển hướng không hợp lệ (Invalid redirect_uri)",
          "Tham số redirect_uri phải là URL http:// hoặc https:// hợp lệ và không chứa fragment.",
        ),
      );
      return;
    }

    let clientDisplayName = "Owner Confidential MCP Client";
    if (clientId !== credentials.clientId) {
      if (clientId.startsWith("ffdcr_")) {
        const dcrPayload = verifyDcrClientId(clientId);
        if (dcrPayload === undefined) {
          sendHtml(
            res,
            400,
            renderErrorPageHtml(
              serverName,
              "Mã client_id DCR không hợp lệ",
              "Chữ ký định danh Dynamic Client Registration không hợp lệ hoặc đã bị thay đổi.",
            ),
          );
          return;
        }
        if (!dcrPayload.redirect_uris.includes(redirectUri)) {
          sendHtml(
            res,
            400,
            renderErrorPageHtml(
              serverName,
              "Không khớp redirect_uri đã đăng ký",
              "Địa chỉ redirect_uri không nằm trong danh sách đã đăng ký của ứng dụng DCR này.",
            ),
          );
          return;
        }
        clientDisplayName = dcrPayload.name;
      } else {
        clientDisplayName = "Custom Confidential Client";
      }
    }

    if (responseType !== "code") {
      sendRedirect(
        res,
        buildRedirectUrl(redirectUri, {
          error: "unsupported_response_type",
          ...(state !== undefined && state.length > 0 ? { state } : {}),
        }),
      );
      return;
    }

    let codeChallengeMethod: "S256" | "plain" | undefined;
    if (codeChallenge !== undefined) {
      const normalizedMethod =
        explicitMethodRaw !== undefined && explicitMethodRaw.trim().length > 0
          ? explicitMethodRaw.trim()
          : (verifiedCsrf?.codeChallengeMethod ?? "plain");
      if (normalizedMethod !== "S256" && normalizedMethod !== "plain") {
        sendHtml(
          res,
          400,
          renderErrorPageHtml(
            serverName,
            "Phương thức PKCE không được hỗ trợ",
            "Tham số code_challenge_method chỉ chấp nhận S256 hoặc plain.",
          ),
        );
        return;
      }
      codeChallengeMethod = normalizedMethod;
    }

    const scopes =
      rawScope !== undefined
        ? resolveScopes(rawScope)
        : (verifiedCsrf !== undefined ? [...verifiedCsrf.scopes] : resolveScopes(undefined));

    const boundParams: AuthorizeBoundParams = {
      clientId,
      redirectUri,
      scopes,
      ...(state !== undefined && state.length > 0 ? { state } : {}),
      ...(codeChallenge !== undefined ? { codeChallenge } : {}),
      ...(codeChallengeMethod !== undefined ? { codeChallengeMethod } : {}),
      ...(resource !== undefined ? { resource } : {}),
    };

    const isOwnerClient = clientId === credentials.clientId;
    const requiresPin = !isOwnerClient;

    if (method === "GET") {
      const csrfToken = createCsrfToken(boundParams);
      sendHtml(
        res,
        200,
        renderConsentPageHtml({
          serverName,
          clientDisplayName,
          bound: boundParams,
          csrfToken,
          requiresPin,
        }),
      );
      return;
    }

    const csrfParamsMatch =
      verifiedCsrf !== undefined &&
      verifiedCsrf.clientId === clientId &&
      verifiedCsrf.redirectUri === redirectUri &&
      (verifiedCsrf.state ?? "") === (state !== undefined && state.length > 0 ? state : "") &&
      (verifiedCsrf.codeChallenge ?? "") === (codeChallenge ?? "") &&
      (verifiedCsrf.codeChallengeMethod ?? "") === (codeChallengeMethod ?? "") &&
      (verifiedCsrf.resource ?? "") === (resource ?? "") &&
      scopes.every((s) => verifiedCsrf.scopes.includes(s));

    if (!csrfParamsMatch) {
      const freshCsrf = createCsrfToken(boundParams);
      sendHtml(
        res,
        403,
        renderConsentPageHtml({
          serverName,
          clientDisplayName,
          bound: boundParams,
          csrfToken: freshCsrf,
          requiresPin,
          errorMessage: "Phiên xác nhận đã hết hạn hoặc mã bảo vệ CSRF không hợp lệ. Vui lòng xác nhận lại.",
        }),
      );
      return;
    }

    const decision = (formParams["decision"] ?? "approve").trim().toLowerCase();
    if (decision === "deny") {
      sendRedirect(
        res,
        buildRedirectUrl(redirectUri, {
          error: "access_denied",
          ...(state !== undefined && state.length > 0 ? { state } : {}),
        }),
      );
      return;
    }

    if (decision !== "approve" && decision !== "") {
      sendHtml(
        res,
        400,
        renderErrorPageHtml(serverName, "Hành động không hợp lệ", "Tham số decision không được hỗ trợ."),
      );
      return;
    }

    if (requiresPin) {
      const rawPin = formParams["approval_pin"] ?? formParams["pin"] ?? "";
      const sanitizedPin = rawPin.replace(/\D/g, "");
      if (!constantTimeEqual(sanitizedPin, credentials.approvalPin)) {
        const freshCsrf = createCsrfToken(boundParams);
        sendHtml(
          res,
          403,
          renderConsentPageHtml({
            serverName,
            clientDisplayName,
            bound: boundParams,
            csrfToken: freshCsrf,
            requiresPin: true,
            errorMessage: "Mã PIN xác nhận không chính xác. Vui lòng kiểm tra mã PIN 6 chữ số trên FolderForge Dashboard.",
          }),
        );
        return;
      }
    }

    const authorizationCode = storeSingleUseAuthorizationCode({
      clientId,
      redirectUri,
      scopes,
      ...(codeChallenge !== undefined ? { codeChallenge } : {}),
      ...(codeChallengeMethod !== undefined ? { codeChallengeMethod } : {}),
      ...(resource !== undefined ? { resource } : {}),
      expiresAt: Date.now() + AUTH_CODE_TTL_MS,
    });

    sendRedirect(
      res,
      buildRedirectUrl(redirectUri, {
        code: authorizationCode,
        ...(state !== undefined && state.length > 0 ? { state } : {}),
      }),
    );
  }

  async function handleTokenEndpoint(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    let rawBody: string;
    try {
      rawBody = await readRequestBody(req, MAX_BODY_BYTES);
    } catch (err) {
      const status = err instanceof BodyTooLargeError ? 413 : 400;
      sendTokenJson(res, status, {
        error: "invalid_request",
        error_description: "Request body could not be parsed or exceeds 64KB limit",
      });
      return;
    }

    const bodyParams = parseBodyKeyValues(
      rawBody,
      getFirstHeaderToken(req.headers["content-type"]),
    );
    const clientAuth = extractClientAuth(req.headers.authorization, bodyParams);
    if (clientAuth.invalidBasicHeader) {
      sendInvalidClient(res, "Malformed HTTP Basic Authorization header");
      return;
    }

    const basicId = getBasicClientId(req.headers.authorization);
    const bodyId = bodyParams["client_id"];
    if (
      basicId !== undefined &&
      bodyId !== undefined &&
      bodyId.length > 0 &&
      basicId !== bodyId
    ) {
      sendTokenJson(res, 400, {
        error: "invalid_request",
        error_description: "Conflicting client_id values in Authorization header and request body",
      });
      return;
    }

    const grantType = (bodyParams["grant_type"] ?? "").trim();

    if (grantType === "authorization_code") {
      const code = (bodyParams["code"] ?? "").trim();
      if (code.length === 0) {
        sendTokenJson(res, 400, {
          error: "invalid_request",
          error_description: "Missing code parameter",
        });
        return;
      }

      const record = consumeSingleUseAuthorizationCode(code);
      if (record === undefined) {
        sendTokenJson(res, 400, {
          error: "invalid_grant",
          error_description: "Authorization code is invalid, expired, or has already been redeemed",
        });
        return;
      }

      if (
        clientAuth.clientId !== undefined &&
        clientAuth.clientId.length > 0 &&
        clientAuth.clientId !== record.clientId
      ) {
        sendTokenJson(res, 400, {
          error: "invalid_grant",
          error_description: "client_id does not match the issued authorization code",
        });
        return;
      }

      if (!verifyClientSecretForTargetClient(record.clientId, clientAuth.clientSecret)) {
        sendInvalidClient(res, "Client authentication failed for confidential client");
        return;
      }

      const providedRedirectUri = bodyParams["redirect_uri"];
      if (
        providedRedirectUri !== undefined &&
        providedRedirectUri.length > 0 &&
        record.redirectUri.length > 0 &&
        providedRedirectUri !== record.redirectUri
      ) {
        sendTokenJson(res, 400, {
          error: "invalid_grant",
          error_description: "redirect_uri does not match authorization request",
        });
        return;
      }

      if (record.codeChallenge !== undefined && record.codeChallenge.length > 0) {
        const verifier = bodyParams["code_verifier"];
        if (verifier === undefined || verifier.length === 0 || verifier.length > 512) {
          sendTokenJson(res, 400, {
            error: "invalid_grant",
            error_description: "Missing or invalid PKCE code_verifier",
          });
          return;
        }
        const challengeMethod = record.codeChallengeMethod ?? "plain";
        const computedChallenge =
          challengeMethod === "S256"
            ? createHash("sha256").update(verifier, "utf8").digest("base64url")
            : verifier;

        if (!constantTimeEqual(computedChallenge, record.codeChallenge)) {
          sendTokenJson(res, 400, {
            error: "invalid_grant",
            error_description: "PKCE code_verifier does not match code_challenge",
          });
          return;
        }
      }

      const subject = record.clientId === credentials.clientId ? "owner" : `client:${record.clientId.slice(0, 28)}`;
      const accessToken = signToken("at", subject, record.clientId, record.scopes, tokenTtlSeconds);
      const refreshToken = signToken(
        "rt",
        subject,
        record.clientId,
        record.scopes,
        REFRESH_TOKEN_TTL_SECONDS,
      );

      sendTokenJson(res, 200, {
        access_token: accessToken,
        token_type: "Bearer",
        expires_in: tokenTtlSeconds,
        refresh_token: refreshToken,
        scope: record.scopes.join(" "),
      });
      return;
    }

    if (grantType === "refresh_token") {
      const rawRefreshToken = (bodyParams["refresh_token"] ?? "").trim();
      if (rawRefreshToken.length === 0) {
        sendTokenJson(res, 400, {
          error: "invalid_request",
          error_description: "Missing refresh_token parameter",
        });
        return;
      }

      const rtPayload = verifySignedToken(rawRefreshToken, "rt");
      if (rtPayload === undefined) {
        sendTokenJson(res, 400, {
          error: "invalid_grant",
          error_description: "Refresh token is invalid or expired",
        });
        return;
      }

      if (
        clientAuth.clientId !== undefined &&
        clientAuth.clientId.length > 0 &&
        clientAuth.clientId !== rtPayload.cid
      ) {
        sendTokenJson(res, 400, {
          error: "invalid_grant",
          error_description: "client_id does not match refresh_token",
        });
        return;
      }

      if (!verifyClientSecretForTargetClient(rtPayload.cid, clientAuth.clientSecret)) {
        sendInvalidClient(res, "Client authentication failed for confidential client");
        return;
      }

      let grantedScopes = rtPayload.scp;
      const requestedScopeRaw = bodyParams["scope"];
      if (requestedScopeRaw !== undefined && requestedScopeRaw.trim().length > 0) {
        const requestedTokens = deduplicateNonEmpty(requestedScopeRaw.split(/[\s,]+/));
        if (!requestedTokens.includes("mcp")) {
          const allAllowed = requestedTokens.every((s) => rtPayload.scp.includes(s));
          if (!allAllowed) {
            sendTokenJson(res, 400, {
              error: "invalid_scope",
              error_description: "Requested scope exceeds scope granted by refresh_token",
            });
            return;
          }
          if (requestedTokens.length > 0) {
            grantedScopes = requestedTokens;
          }
        }
      }

      const accessToken = signToken("at", rtPayload.sub, rtPayload.cid, grantedScopes, tokenTtlSeconds);
      const nextRefreshToken = signToken(
        "rt",
        rtPayload.sub,
        rtPayload.cid,
        grantedScopes,
        REFRESH_TOKEN_TTL_SECONDS,
      );

      sendTokenJson(res, 200, {
        access_token: accessToken,
        token_type: "Bearer",
        expires_in: tokenTtlSeconds,
        refresh_token: nextRefreshToken,
        scope: grantedScopes.join(" "),
      });
      return;
    }

    if (grantType === "client_credentials") {
      const providedId = clientAuth.clientId ?? "";
      const providedSecret = clientAuth.clientSecret ?? "";
      const idValid = constantTimeEqual(providedId, credentials.clientId);
      const secretValid = constantTimeEqual(providedSecret, credentials.clientSecret);
      if (!idValid || !secretValid) {
        sendInvalidClient(res, "Invalid client_id or client_secret for client_credentials grant");
        return;
      }

      const scopes = resolveScopes(bodyParams["scope"]);
      const accessToken = signToken("at", "owner", credentials.clientId, scopes, tokenTtlSeconds);
      sendTokenJson(res, 200, {
        access_token: accessToken,
        token_type: "Bearer",
        expires_in: tokenTtlSeconds,
        scope: scopes.join(" "),
      });
      return;
    }

    sendTokenJson(res, 400, {
      error: "unsupported_grant_type",
      error_description: "Supported grant_types: authorization_code, refresh_token, client_credentials",
    });
  }

  function verifyClientSecretForTargetClient(
    targetClientId: string,
    providedSecret: string | undefined,
  ): boolean {
    if (targetClientId.startsWith("ffdcr_")) {
      const dcrInfo = verifyDcrClientId(targetClientId);
      if (dcrInfo === undefined) {
        return false;
      }
      if (dcrInfo.pub) {
        return true;
      }
      if (providedSecret === undefined || providedSecret.length === 0) {
        return false;
      }
      const expectedDcrSecret = deriveExpectedDcrSecret(targetClientId);
      return constantTimeEqual(providedSecret, expectedDcrSecret);
    }

    if (providedSecret === undefined || providedSecret.length === 0) {
      return false;
    }
    return constantTimeEqual(providedSecret, credentials.clientSecret);
  }

  function sendInvalidClient(res: ServerResponse, description: string): void {
    res.setHeader("WWW-Authenticate", `Basic realm="${escapeHeaderQuotes(serverName)}"`);
    sendTokenJson(res, 401, {
      error: "invalid_client",
      error_description: description,
    });
  }

  return {
    credentials,

    async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
      const parsedUrl = parseIncomingUrl(req);
      const pathname = parsedUrl.pathname;

      if (!isManagedPathname(pathname)) {
        return false;
      }

      const method = (req.method ?? "GET").toUpperCase();
      if (method === "OPTIONS") {
        res.writeHead(204, {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept, MCP-Protocol-Version",
          "Access-Control-Max-Age": "86400",
        });
        res.end();
        return true;
      }

      if (
        oauthAsPaths.has(pathname) ||
        openIdPaths.has(pathname) ||
        protectedResourcePaths.has(pathname)
      ) {
        if (method !== "GET" && method !== "HEAD") {
          sendMethodNotAllowed(res, "GET, OPTIONS");
          return true;
        }
        handleDiscoveryMetadata(req, res, pathname);
        return true;
      }

      if (pathname === "/oauth/register") {
        if (method !== "POST") {
          sendMethodNotAllowed(res, "POST, OPTIONS");
          return true;
        }
        await handleDynamicClientRegistration(req, res);
        return true;
      }

      if (pathname === "/oauth/authorize") {
        if (method !== "GET" && method !== "POST") {
          sendMethodNotAllowed(res, "GET, POST, OPTIONS");
          return true;
        }
        await handleAuthorizeEndpoint(req, res, parsedUrl.searchParams);
        return true;
      }

      if (pathname === "/oauth/token") {
        if (method !== "POST") {
          sendMethodNotAllowed(res, "POST, OPTIONS");
          return true;
        }
        await handleTokenEndpoint(req, res);
        return true;
      }

      return false;
    },

    verifyAccessToken(bearerToken: string): VerifiedBuiltinOAuthAccess | undefined {
      const verified = verifySignedToken(bearerToken, "at");
      if (verified === undefined) {
        return undefined;
      }
      return {
        clientId: verified.cid,
        subject: verified.sub,
        scopes: verified.scp,
        expiresAt: verified.exp,
      };
    },

    matchesSecretPath(pathname: string, searchParams?: URLSearchParams): boolean {
      const parsed = extractSecretPathCandidate(pathname, searchParams, mcpPath, geminiMcpPath);
      return constantTimeEqual(parsed.candidateSecret, credentials.secretPathSegment);
    },

    isGeminiSecretPath(pathname: string, searchParams?: URLSearchParams): boolean {
      const parsed = extractSecretPathCandidate(pathname, searchParams, mcpPath, geminiMcpPath);
      return (
        parsed.isGemini &&
        constantTimeEqual(parsed.candidateSecret, credentials.secretPathSegment)
      );
    },

    buildWwwAuthenticateChallenge(req: IncomingMessage): string {
      const origin = resolveRequestPublicOrigin(req);
      const reqPath = (req.url ?? "/").split("?")[0] ?? "/";
      const isGem = reqPath === geminiMcpPath || reqPath.startsWith(`${geminiMcpPath}/`);
      const metadataPath = `/.well-known/oauth-protected-resource${isGem ? geminiMcpPath : mcpPath === "/" ? "" : mcpPath}`;
      return `Bearer realm="${escapeHeaderQuotes(serverName)}", resource_metadata="${origin}${metadataPath}", scope="${defaultScopes.join(" ")}"`;
    },
  };
}

function extractSecretPathCandidate(
  pathname: string,
  searchParams: URLSearchParams | undefined,
  mcpPath: string,
  geminiMcpPath: string,
): { candidateSecret: string; isGemini: boolean } {
  let cleanPath = pathname;
  let effectiveParams = searchParams;

  const queryIdx = pathname.indexOf("?");
  if (queryIdx !== -1) {
    cleanPath = pathname.slice(0, queryIdx);
    if (effectiveParams === undefined) {
      effectiveParams = new URLSearchParams(pathname.slice(queryIdx + 1));
    }
  }

  const normalizedInputPath =
    cleanPath.length > 1 ? cleanPath.replace(/\/+$/, "") || "/" : cleanPath;
  const geminiPrefix = `${geminiMcpPath}/`;
  const secretPrefix = mcpPath === "/" ? "/" : `${mcpPath}/`;

  if (normalizedInputPath.startsWith(geminiPrefix)) {
    const remainder = normalizedInputPath.slice(geminiPrefix.length);
    if (remainder.length > 0 && !remainder.includes("/")) {
      return { candidateSecret: safeDecodePathSegment(remainder), isGemini: true };
    }
    return { candidateSecret: "", isGemini: true };
  }
  if (normalizedInputPath === geminiMcpPath && effectiveParams !== undefined) {
    const querySecret = effectiveParams.get("access_key");
    if (querySecret !== null) {
      return { candidateSecret: querySecret, isGemini: true };
    }
  }
  if (normalizedInputPath.startsWith(secretPrefix)) {
    const remainder = normalizedInputPath.slice(secretPrefix.length);
    if (remainder.length > 0 && !remainder.includes("/")) {
      return { candidateSecret: safeDecodePathSegment(remainder), isGemini: false };
    }
  } else if (normalizedInputPath === mcpPath && effectiveParams !== undefined) {
    const querySecret = effectiveParams.get("access_key");
    if (querySecret !== null) {
      return { candidateSecret: querySecret, isGemini: false };
    }
  }
  return { candidateSecret: "", isGemini: false };
}

function deriveSubKey(primaryCredential: string, domainContext: string) {
  return createHmac("sha256", primaryCredential).update(domainContext, "utf8").digest();
}

function constantTimeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.byteLength !== bufB.byteLength) {
    timingSafeEqual(bufA, bufA);
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

function getFirstHeaderToken(value: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  if (raw === undefined) {
    return undefined;
  }
  const firstPart = raw.split(",")[0];
  if (firstPart === undefined) {
    return undefined;
  }
  const trimmed = firstPart.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function extractHostnameWithoutPort(sanitizedHost: string): string {
  if (sanitizedHost.startsWith("[")) {
    const closeBracket = sanitizedHost.indexOf("]");
    if (closeBracket !== -1) {
      return sanitizedHost.slice(0, closeBracket + 1);
    }
    return sanitizedHost;
  }
  const firstSegment = sanitizedHost.split(":")[0];
  return firstSegment ?? sanitizedHost;
}

function normalizeFallbackOrigin(fallbackOrigin: string): string {
  const trimmed = fallbackOrigin.trim().replace(/\/+$/, "");
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.origin;
    }
  } catch {
    // Fall through to sanitized strip if non-standard origin string
  }
  return trimmed;
}

function isTlsSocket(req: IncomingMessage): boolean {
  const socket: unknown = req.socket;
  return (
    typeof socket === "object" &&
    socket !== null &&
    Reflect.get(socket, "encrypted") === true
  );
}

function normalizeMcpPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0 || trimmed === "/") {
    return "/";
  }
  const withLeadingSlash = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return withLeadingSlash.replace(/\/+$/, "") || "/";
}

function parseIncomingUrl(req: IncomingMessage): URL {
  const rawUrl = req.url ?? "/";
  try {
    return new URL(rawUrl, "http://localhost");
  } catch {
    return new URL("/", "http://localhost");
  }
}

function deduplicateNonEmpty(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const trimmed = raw.trim();
    if (trimmed.length > 0 && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function isBase64UrlSegment(input: string): boolean {
  return input.length > 0 && /^[A-Za-z0-9_-]+$/.test(input);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return (
    lower === "localhost" ||
    lower === "127.0.0.1" ||
    lower === "[::1]" ||
    lower === "::1"
  );
}

function isValidDcrRedirectUri(uri: string): boolean {
  if (uri.length === 0 || uri.length > 2048) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    return false;
  }
  if (parsed.hash.length > 0) {
    return false;
  }
  if (parsed.protocol === "https:") {
    return parsed.hostname.length > 0;
  }
  if (parsed.protocol === "http:") {
    return isLoopbackHostname(parsed.hostname);
  }
  return false;
}

function isValidAuthorizeRedirectUri(uri: string): boolean {
  if (uri.length === 0 || uri.length > 2048) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    return false;
  }
  if (parsed.hash.length > 0) {
    return false;
  }
  return (
    (parsed.protocol === "https:" || parsed.protocol === "http:") &&
    parsed.hostname.length > 0
  );
}

function buildRedirectUrl(baseRedirectUri: string, queryAdditions: Record<string, string>): string {
  const target = new URL(baseRedirectUri);
  for (const [key, val] of Object.entries(queryAdditions)) {
    target.searchParams.set(key, val);
  }
  return target.toString();
}

function safeDecodePathSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

async function readRequestBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    req.on("data", (chunk: Buffer | string) => {
      if (settled) {
        return;
      }
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      totalBytes += buf.byteLength;
      if (totalBytes > maxBytes) {
        settled = true;
        reject(new BodyTooLargeError());
        return;
      }
      chunks.push(buf);
    });

    req.on("end", () => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(Buffer.concat(chunks).toString("utf8"));
    });

    req.on("error", (err: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      reject(err);
    });
  });
}

function parseBodyKeyValues(
  rawBody: string,
  contentType: string | undefined,
): Record<string, string> {
  const result: Record<string, string> = {};
  const trimmed = rawBody.trim();
  if (trimmed.length === 0) {
    return result;
  }

  const lowerCt = (contentType ?? "").toLowerCase();
  const treatAsJson =
    lowerCt.includes("application/json") ||
    (!lowerCt.includes("application/x-www-form-urlencoded") && trimmed.startsWith("{"));

  if (treatAsJson) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (isPlainObject(parsed)) {
        for (const [key, val] of Object.entries(parsed)) {
          if (typeof val === "string") {
            result[key] = val;
          } else if (typeof val === "number" || typeof val === "boolean") {
            result[key] = String(val);
          }
        }
      }
    } catch {
      // Return empty map on malformed JSON
    }
    return result;
  }

  const params = new URLSearchParams(rawBody);
  for (const [key, val] of params.entries()) {
    result[key] = val;
  }
  return result;
}

function decodePercentComponentSafe(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function parseBasicAuthorizationHeader(
  authHeader: string | undefined,
): { clientId: string; clientSecret: string } | "invalid" | undefined {
  if (authHeader === undefined || authHeader.trim().length === 0) {
    return undefined;
  }
  const match = /^Basic\s+([A-Za-z0-9+/=_-]+)\s*$/i.exec(authHeader.trim());
  if (match === null) {
    if (/^Basic(\s|$)/i.test(authHeader.trim())) {
      return "invalid";
    }
    return undefined;
  }
  const b64Part = match[1];
  if (b64Part === undefined || b64Part.length === 0) {
    return "invalid";
  }

  let decoded: string;
  try {
    decoded = Buffer.from(b64Part, "base64").toString("utf8");
  } catch {
    return "invalid";
  }

  const colonIdx = decoded.indexOf(":");
  if (colonIdx === -1) {
    return "invalid";
  }

  const rawClientId = decoded.slice(0, colonIdx);
  const rawClientSecret = decoded.slice(colonIdx + 1);
  return {
    clientId: decodePercentComponentSafe(rawClientId),
    clientSecret: decodePercentComponentSafe(rawClientSecret),
  };
}

function getBasicClientId(authHeader: string | string[] | undefined): string | undefined {
  const first = Array.isArray(authHeader) ? authHeader[0] : authHeader;
  const parsed = parseBasicAuthorizationHeader(first);
  if (parsed === undefined || parsed === "invalid") {
    return undefined;
  }
  return parsed.clientId;
}

function extractClientAuth(
  authHeader: string | string[] | undefined,
  bodyParams: Record<string, string>,
): ExtractedClientAuth {
  const firstAuth = Array.isArray(authHeader) ? authHeader[0] : authHeader;
  const basic = parseBasicAuthorizationHeader(firstAuth);
  if (basic === "invalid") {
    return { invalidBasicHeader: true };
  }

  const clientId = basic?.clientId ?? bodyParams["client_id"];
  const clientSecret = basic?.clientSecret ?? bodyParams["client_secret"];

  return {
    ...(clientId !== undefined ? { clientId } : {}),
    ...(clientSecret !== undefined ? { clientSecret } : {}),
    invalidBasicHeader: false,
  };
}

function sendJson(res: ServerResponse, statusCode: number, payload: Record<string, unknown>): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

function sendTokenJson(
  res: ServerResponse,
  statusCode: number,
  payload: Record<string, unknown>,
): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    Pragma: "no-cache",
    "Access-Control-Allow-Origin": "*",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

function sendMethodNotAllowed(res: ServerResponse, allowMethods: string): void {
  res.setHeader("Allow", allowMethods);
  sendJson(res, 405, {
    error: "invalid_request",
    error_description: `HTTP method not allowed. Allowed: ${allowMethods}`,
  });
}

function sendRedirect(res: ServerResponse, location: string): void {
  res.writeHead(302, {
    Location: location,
    "Cache-Control": "no-store",
    Pragma: "no-cache",
    "Referrer-Policy": "no-referrer",
  });
  res.end();
}

function sendHtml(res: ServerResponse, statusCode: number, html: string): void {
  res.writeHead(statusCode, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    Pragma: "no-cache",
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy":
      "default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'none'; base-uri 'none'",
  });
  res.end(html);
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function escapeHeaderQuotes(raw: string): string {
  return raw.replace(/[\r\n"\\]/g, "");
}

function describeScopeVi(scope: string): string {
  if (scope === "folderforge.mcp.read") {
    return "Đọc cấu trúc thư mục, tài nguyên & trạng thái công cụ MCP";
  }
  if (scope === "folderforge.mcp.write") {
    return "Thực thi công cụ MCP, chỉnh sửa tệp và điều phối tác vụ trên máy chủ";
  }
  return `Quyền truy cập phạm vi: ${scope}`;
}

const TACTICAL_OBSIDIAN_STYLES = `
:root {
  --bg-canvas: #090d12;
  --bg-card: #111822;
  --bg-elevated: #172130;
  --bg-input: #0b1017;
  --border-subtle: #1e293b;
  --border-strong: #334155;
  --text-primary: #e2e8f0;
  --text-secondary: #94a3b8;
  --text-muted: #64748b;
  --accent-emerald: #10b981;
  --accent-emerald-hover: #059669;
  --accent-emerald-ink: #042f2e;
  --accent-emerald-glow: rgba(16, 185, 129, 0.16);
  --accent-amber: #f59e0b;
  --accent-amber-bg: rgba(245, 158, 11, 0.12);
  --danger-crimson: #ef4444;
  --danger-crimson-bg: rgba(239, 68, 68, 0.12);
  --font-display: "Space Grotesk", ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  --font-ui: "Plus Jakarta Sans", ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  --font-mono: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}
*, *::before, *::after { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  min-height: 100vh;
  background-color: var(--bg-canvas);
  color: var(--text-primary);
  font-family: var(--font-ui);
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}
body {
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px 16px;
}
.forge-shell {
  width: 100%;
  max-width: 520px;
  background-color: var(--bg-card);
  border: 1px solid var(--border-subtle);
  border-radius: 12px;
  padding: 28px 24px;
  box-shadow: 0 24px 48px rgba(0, 0, 0, 0.55);
}
.forge-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding-bottom: 18px;
  border-bottom: 1px solid var(--border-subtle);
}
.forge-brand {
  display: flex;
  align-items: center;
  gap: 12px;
}
.forge-emblem {
  width: 38px;
  height: 38px;
  border-radius: 8px;
  background-color: var(--accent-emerald-glow);
  border: 1px solid var(--accent-emerald);
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--accent-emerald);
  font-family: var(--font-mono);
  font-weight: 700;
  font-size: 14px;
  letter-spacing: 0.04em;
  flex-shrink: 0;
}
.forge-title {
  margin: 0;
  font-family: var(--font-display);
  font-size: 18px;
  font-weight: 700;
  color: var(--text-primary);
  letter-spacing: -0.01em;
}
.forge-subtitle {
  margin: 2px 0 0;
  font-size: 12px;
  color: var(--text-secondary);
}
.forge-badge {
  font-family: var(--font-mono);
  font-size: 11px;
  font-weight: 600;
  padding: 4px 8px;
  border-radius: 6px;
  background-color: var(--accent-emerald-glow);
  color: var(--accent-emerald);
  border: 1px solid rgba(16, 185, 129, 0.35);
  white-space: nowrap;
}
.forge-badge--pin {
  background-color: var(--accent-amber-bg);
  color: var(--accent-amber);
  border-color: rgba(245, 158, 11, 0.35);
}
.forge-alert {
  margin-top: 16px;
  padding: 12px 14px;
  border-radius: 8px;
  background-color: var(--danger-crimson-bg);
  border: 1px solid var(--danger-crimson);
  color: var(--text-primary);
  font-size: 13px;
}
.forge-section {
  margin-top: 18px;
}
.forge-label {
  display: block;
  font-size: 11px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--text-secondary);
  margin-bottom: 8px;
}
.forge-meta-grid {
  display: grid;
  gap: 10px;
  background-color: var(--bg-elevated);
  border: 1px solid var(--border-subtle);
  border-radius: 8px;
  padding: 12px 14px;
}
.forge-meta-row {
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.forge-meta-key {
  font-size: 11px;
  color: var(--text-secondary);
}
.forge-meta-val {
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--text-primary);
  word-break: break-all;
}
.forge-scopes {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  gap: 8px;
}
.forge-scope-item {
  background-color: var(--bg-elevated);
  border: 1px solid var(--border-subtle);
  border-radius: 8px;
  padding: 10px 12px;
}
.forge-scope-code {
  display: inline-block;
  font-family: var(--font-mono);
  font-size: 12px;
  font-weight: 600;
  color: var(--accent-emerald);
}
.forge-scope-desc {
  margin: 3px 0 0;
  font-size: 12px;
  color: var(--text-secondary);
}
.forge-pin-box {
  margin-top: 18px;
  padding: 14px;
  border-radius: 8px;
  background-color: var(--bg-elevated);
  border: 1px solid var(--border-strong);
}
.forge-pin-input {
  width: 100%;
  padding: 11px 14px;
  font-family: var(--font-mono);
  font-size: 18px;
  font-weight: 700;
  letter-spacing: 0.24em;
  text-align: center;
  color: var(--text-primary);
  background-color: var(--bg-input);
  border: 1px solid var(--border-strong);
  border-radius: 8px;
  outline: none;
  transition: border-color 150ms ease;
}
.forge-pin-input:focus {
  border-color: var(--accent-emerald);
}
.forge-pin-hint {
  margin: 8px 0 0;
  font-size: 12px;
  color: var(--text-secondary);
}
.forge-actions {
  margin-top: 22px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.btn-approve {
  width: 100%;
  min-height: 46px;
  padding: 12px 18px;
  border: none;
  border-radius: 8px;
  background-color: var(--accent-emerald);
  color: var(--accent-emerald-ink);
  font-family: var(--font-display);
  font-size: 14px;
  font-weight: 700;
  cursor: pointer;
  transition: background-color 150ms ease, transform 120ms ease;
}
.btn-approve:hover {
  background-color: var(--accent-emerald-hover);
}
.btn-approve:active {
  transform: scale(0.99);
}
.btn-deny {
  width: 100%;
  min-height: 42px;
  padding: 10px 16px;
  border: 1px solid var(--border-strong);
  border-radius: 8px;
  background-color: transparent;
  color: var(--text-primary);
  font-family: var(--font-ui);
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  transition: border-color 150ms ease, background-color 150ms ease;
}
.btn-deny:hover {
  border-color: var(--danger-crimson);
  background-color: var(--danger-crimson-bg);
}
.forge-footer {
  margin-top: 18px;
  padding-top: 14px;
  border-top: 1px solid var(--border-subtle);
  font-size: 11px;
  color: var(--text-muted);
  text-align: center;
}
@media (min-width: 640px) {
  .forge-shell { padding: 32px 30px; }
  .forge-actions {
    flex-direction: row-reverse;
  }
  .btn-approve { flex: 2; }
  .btn-deny { flex: 1; }
}
`;

interface RenderConsentOptions {
  serverName: string;
  clientDisplayName: string;
  bound: AuthorizeBoundParams;
  csrfToken: string;
  requiresPin: boolean;
  errorMessage?: string;
}

function renderConsentPageHtml(opts: RenderConsentOptions): string {
  const { serverName, clientDisplayName, bound, csrfToken, requiresPin, errorMessage } = opts;
  const redirectOrigin = (() => {
    try {
      return new URL(bound.redirectUri).origin;
    } catch {
      return bound.redirectUri;
    }
  })();

  const scopesItemsHtml = bound.scopes
    .map(
      (scope) => `
      <li class="forge-scope-item">
        <span class="forge-scope-code">${escapeHtml(scope)}</span>
        <p class="forge-scope-desc">${escapeHtml(describeScopeVi(scope))}</p>
      </li>`,
    )
    .join("");

  const hiddenInputs: Array<[string, string | undefined]> = [
    ["csrf_token", csrfToken],
    ["response_type", "code"],
    ["client_id", bound.clientId],
    ["redirect_uri", bound.redirectUri],
    ["scope", bound.scopes.join(" ")],
    ["state", bound.state],
    ["code_challenge", bound.codeChallenge],
    ["code_challenge_method", bound.codeChallengeMethod],
    ["resource", bound.resource],
  ];

  const hiddenFieldsHtml = hiddenInputs
    .filter((entry): entry is [string, string] => entry[1] !== undefined)
    .map(
      ([name, value]) =>
        `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}" />`,
    )
    .join("\n      ");

  const pinSectionHtml = requiresPin
    ? `
      <div class="forge-pin-box">
        <label class="forge-label" for="approval_pin">Mã PIN xác nhận trên FolderForge Dashboard</label>
        <input
          id="approval_pin"
          name="approval_pin"
          type="text"
          inputmode="numeric"
          autocomplete="one-time-code"
          maxlength="8"
          placeholder="000000"
          required
          class="forge-pin-input"
        />
        <p class="forge-pin-hint">Nhập mã PIN 6 chữ số hiển thị trong bảng điều khiển chủ sở hữu để cấp quyền cho ứng dụng công khai (DCR/PKCE).</p>
      </div>`
    : "";

  const alertHtml =
    errorMessage !== undefined
      ? `<div class="forge-alert" role="alert">${escapeHtml(errorMessage)}</div>`
      : "";

  const badgeHtml = requiresPin
    ? `<span class="forge-badge forge-badge--pin">PIN GATE</span>`
    : `<span class="forge-badge">CONFIDENTIAL</span>`;

  return `<!DOCTYPE html>
<html lang="vi">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Ủy quyền OAuth 2.0 — ${escapeHtml(serverName)}</title>
  <style>${TACTICAL_OBSIDIAN_STYLES}</style>
</head>
<body>
  <main class="forge-shell">
    <header class="forge-header">
      <div class="forge-brand">
        <div class="forge-emblem" aria-hidden="true">FF</div>
        <div>
          <h1 class="forge-title">${escapeHtml(serverName)}</h1>
          <p class="forge-subtitle">${escapeHtml(clientDisplayName)} yêu cầu kết nối MCP</p>
        </div>
      </div>
      ${badgeHtml}
    </header>
    ${alertHtml}
    <section class="forge-section" aria-label="Thông tin kết nối">
      <span class="forge-label">Chi tiết phiên ủy quyền</span>
      <div class="forge-meta-grid">
        <div class="forge-meta-row">
          <span class="forge-meta-key">Client ID</span>
          <span class="forge-meta-val">${escapeHtml(bound.clientId)}</span>
        </div>
        <div class="forge-meta-row">
          <span class="forge-meta-key">Đích chuyển hướng (Redirect Origin)</span>
          <span class="forge-meta-val">${escapeHtml(redirectOrigin)}</span>
        </div>
        <div class="forge-meta-row">
          <span class="forge-meta-key">Callback URI đầy đủ</span>
          <span class="forge-meta-val">${escapeHtml(bound.redirectUri)}</span>
        </div>
      </div>
    </section>
    <section class="forge-section" aria-label="Phạm vi quyền">
      <span class="forge-label">Quyền hạn yêu cầu (Scopes)</span>
      <ul class="forge-scopes">${scopesItemsHtml}
      </ul>
    </section>
    <form method="POST" action="/oauth/authorize">
      ${hiddenFieldsHtml}
      ${pinSectionHtml}
      <div class="forge-actions">
        <button type="submit" name="decision" value="approve" class="btn-approve">Cho phép kết nối AI (Approve Access)</button>
        <button type="submit" name="decision" value="deny" formnovalidate class="btn-deny">Từ chối (Deny)</button>
      </div>
    </form>
    <footer class="forge-footer">
      Tactical Obsidian Forge · Bảo mật OAuth 2.0 HMAC-SHA256 không trạng thái
    </footer>
  </main>
</body>
</html>`;
}

function renderErrorPageHtml(serverName: string, title: string, detail: string): string {
  return `<!DOCTYPE html>
<html lang="vi">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Lỗi OAuth 2.0 — ${escapeHtml(serverName)}</title>
  <style>${TACTICAL_OBSIDIAN_STYLES}</style>
</head>
<body>
  <main class="forge-shell">
    <header class="forge-header">
      <div class="forge-brand">
        <div class="forge-emblem" aria-hidden="true">FF</div>
        <div>
          <h1 class="forge-title">${escapeHtml(serverName)}</h1>
          <p class="forge-subtitle">Cổng bảo mật OAuth 2.0</p>
        </div>
      </div>
    </header>
    <div class="forge-alert" role="alert">
      <strong>${escapeHtml(title)}</strong><br />
      ${escapeHtml(detail)}
    </div>
    <footer class="forge-footer">
      Vui lòng đóng cửa sổ này và kiểm tra cấu hình kết nối trên ứng dụng AI của bạn.
    </footer>
  </main>
</body>
</html>`;
}
