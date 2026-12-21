import type {
  DownloadPolicy,
  FillCredentialOptions,
  GenerateAndFillCredentialOptions,
  HeadlessMode,
} from "./common.js";
import type { BetterWrightResultLike } from "./pi.js";
import type { NetworkPolicy } from "./policy.js";
import type { UntrustedValue } from "./untrusted-value.js";

export interface McpContentBlock {
  type: string;
  [key: string]: UntrustedValue;
}

export type BrowserLoginOptions =
  | (FillCredentialOptions & { generate: false })
  | (GenerateAndFillCredentialOptions & { generate: true });

export const LOGIN_INPUT_SCHEMA: Readonly<object>;

/** Keep and validate the recognized `browser_login` arguments. */
export function loginOptionsFromArgs(
  args?: Record<string, UntrustedValue>,
): BrowserLoginOptions;

/** Build a NetworkPolicy from BETTERWRIGHT_* environment variables. */
export function policyFromEnv(
  env?: Record<string, string | undefined>,
): NetworkPolicy;

/** Read BETTERWRIGHT_DOWNLOAD_POLICY; throws on an invalid value. */
export function downloadPolicyFromEnv(
  env?: Record<string, string | undefined>,
): DownloadPolicy;

/** Read BETTERWRIGHT_HEADLESS; defaults to "auto" when unset. */
export function headlessFromEnv(
  env?: Record<string, string | undefined>,
): HeadlessMode;

/** Read BETTERWRIGHT_TIMEOUT_SECONDS; defaults to 120. */
export function timeoutFromEnv(
  env?: Record<string, string | undefined>,
): number;

/** Read BETTERWRIGHT_LIVE_VIEW / _HOST / _PORT for the browser_handoff tool. */
export function liveViewFromEnv(env?: Record<string, string | undefined>): {
  enabled: boolean;
  host: string;
  port: number;
};

/** Convert a run result to MCP content: a JSON text summary then image blocks. */
export function contentForResult(
  result: BetterWrightResultLike,
): Promise<McpContentBlock[]>;

export interface McpServerOptions {
  /** Custom credential vault, or false/null to disable the built-in vault. */
  vault?: false | null | {
    handleRequest(
      action: string,
      payload: UntrustedValue,
      origin: string,
    ): Promise<UntrustedValue>;
    redact?(value: UntrustedValue): UntrustedValue;
  };
  /** Transport mode: `"stdio"` (default) or `"http"` (Streamable HTTP). */
  transport?: "stdio" | "http";
  /** Bind address for Streamable HTTP transport (default `"127.0.0.1"`). */
  host?: string;
  /** Port for Streamable HTTP transport (default `3333`, or `0` for ephemeral). */
  port?: number;
  /** HTTP endpoint path (default `"/mcp"`). */
  path?: string;
  /** Allow binding Streamable HTTP to non-loopback hosts. */
  allowRemote?: boolean;
  /** Maximum retained HTTP sessions before evicting the oldest idle session (default `64`). */
  maxSessions?: number;
  /** Idle HTTP session expiry in milliseconds (default `1800000` / 30 minutes). */
  sessionIdleMs?: number;
  /** Abort signal to stop an HTTP MCP server cleanly. */
  signal?: AbortSignal;
  /** Log callback for startup messages (defaults to stderr). */
  log?: (line: string) => void;
}

export interface McpHttpServerHandle {
  url: string;
  host: string;
  port: number;
  path: string;
  close(): Promise<void>;
}

/** Parse and validate MCP transport configuration from env and options. */
export function mcpTransportFromEnv(
  env?: Record<string, string | undefined>,
  options?: Pick<McpServerOptions, "transport" | "host" | "port" | "path" | "allowRemote">,
): {
  transport: "stdio" | "http";
  host: string;
  port: number;
  endpointPath: string;
  allowRemote: boolean;
};

/**
 * Start a Streamable HTTP MCP server backed by one persistent BetterWright
 * browser instance. Bound to 127.0.0.1 by default.
 */
export function startMcpHttpServer(
  env?: Record<string, string | undefined>,
  options?: McpServerOptions,
): Promise<McpHttpServerHandle>;

/**
 * Serve BetterWright over MCP stdio (default) or Streamable HTTP (`transport: "http"`)
 * until the client disconnects or the server is signaled to stop.
 * Requires the optional `@modelcontextprotocol/sdk` peer dependency.
 */
export function runMcpServer(
  env?: Record<string, string | undefined>,
  options?: McpServerOptions,
): Promise<void>;
