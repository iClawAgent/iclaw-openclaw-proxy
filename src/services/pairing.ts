import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { PairingDevice, PairingErrorCode } from "../contracts.js";
import { openclawExecEnv, buildGatewayBaseArgs } from "./gateway-rpc.js";

const execFileAsync = promisify(execFile);

const OPENCLAW_BIN = "openclaw";
const CMD_TIMEOUT_MS = 35_000;

/**
 * DEC-1: the gateway hardcodes the bootstrapToken TTL to 10 minutes — this is
 * NOT custom expiry logic, it is a display-only mirror of that fixed value so
 * the portal can render a countdown and stop polling deterministically.
 */
export const PAIRING_SETUP_CODE_TTL_MS = 10 * 60 * 1000;

/**
 * Domain-level pairing failure. Carries a machine-readable `code` only —
 * callers (the /admin/pairing/* route handlers) must never surface `.message`
 * or `.cause` to the client; those exist for local `console.error` logging.
 */
export class PairingDomainError extends Error {
  readonly code: PairingErrorCode;
  constructor(code: PairingErrorCode, cause?: unknown) {
    super(code);
    this.name = "PairingDomainError";
    this.code = code;
    if (cause !== undefined) this.cause = cause as Error;
  }
}

export function toPairingErrorCode(err: unknown): PairingErrorCode {
  if (err instanceof PairingDomainError) return err.code;
  return "pairing_failed";
}

// ---------------------------------------------------------------------------
// Setup-code generation — `openclaw qr --setup-code-only`
// ---------------------------------------------------------------------------

// The CLI's exact `--setup-code-only` stdout shape is external (OpenClaw CLI,
// unverifiable from this repo; grounded in the 2026-07-01 PoC). It also prints
// a "Gateway:" token line and approval hints alongside the setup-code — only a
// bare base64url token line (no ":" separator) is safe to return.
const SETUP_CODE_LINE_RE = /^[A-Za-z0-9_-]{16,}$/;

function parseSetupCodeFromStdout(stdout: string): string {
  const lines = stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const codeLine = lines.find((line) => SETUP_CODE_LINE_RE.test(line));
  if (!codeLine) {
    throw new PairingDomainError("setup_code_unsupported");
  }
  return codeLine;
}

/**
 * Mint a fresh setup-code (bootstrapToken) for the given public wss URL.
 * Any failure — unsupported CLI flag on an old image, malformed stdout, CLI
 * crash — collapses to `setup_code_unsupported` (Edge Case 3): from the
 * member's perspective these are indistinguishable "image too old" failures.
 */
export async function generateSetupCode(publicWssUrl: string): Promise<string> {
  const timeout = CMD_TIMEOUT_MS;
  let stdout: string;
  try {
    const result = await execFileAsync(
      OPENCLAW_BIN,
      ["qr", "--setup-code-only", "--url", publicWssUrl, "--timeout", String(timeout)],
      { timeout: timeout + 5_000, env: openclawExecEnv() },
    );
    stdout = result.stdout;
  } catch (err) {
    throw new PairingDomainError("setup_code_unsupported", err);
  }
  return parseSetupCodeFromStdout(stdout);
}

// ---------------------------------------------------------------------------
// Device listing — `openclaw gateway call device.pair.list`
// ---------------------------------------------------------------------------

// Verified against a live gateway (2026-07-03): device.pair.list returns
// `{ pending: [...], paired: [...] }` where paired entries carry `deviceId`,
// `displayName`, `clientMode`, `platform`, `lastSeenAtMs`, and the token
// scopes. It is the authoritative pairing registry (per the MAB-0001 API
// design): unlike node.list it also includes the sidecar's own
// `clientMode === "cli"` identity, which makes the cli-protection guard in
// revokeDevice actually reachable. The `nodeId`/`id`/`label` keys are kept
// as fallbacks for older shapes.
interface RawDeviceEntry {
  deviceId?: string;
  nodeId?: string;
  id?: string;
  clientMode?: string;
  displayName?: string;
  label?: string;
  connectedAt?: string;
}

function deviceEntryId(entry: RawDeviceEntry): string | undefined {
  return entry.deviceId ?? entry.nodeId ?? entry.id;
}

// Prefer the live-verified `paired` wrapper; keep the other keys as
// defensive fallbacks for older CLI output shapes.
function extractDeviceEntries(raw: unknown): RawDeviceEntry[] {
  if (Array.isArray(raw)) return raw as RawDeviceEntry[];
  if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    for (const key of ["paired", "nodes", "devices", "result", "items"]) {
      if (Array.isArray(obj[key])) return obj[key] as RawDeviceEntry[];
    }
  }
  return [];
}

function parseGatewayJson(stdout: string): unknown {
  try {
    return JSON.parse(stdout);
  } catch (err) {
    throw new PairingDomainError("pairing_failed", err);
  }
}

async function listRawDeviceEntries(): Promise<RawDeviceEntry[]> {
  const timeout = CMD_TIMEOUT_MS;
  // buildGatewayBaseArgs() throws "No gateway token available" directly when
  // no token is resolvable — this MUST propagate un-wrapped (not caught into
  // a PairingDomainError) per the sidecar gateway-CLI helper-sourcing plan.
  const baseArgs = buildGatewayBaseArgs(timeout);
  const result = await execFileAsync(
    OPENCLAW_BIN,
    ["gateway", "call", "device.pair.list", ...baseArgs],
    { timeout: timeout + 5_000, env: openclawExecEnv() },
  );
  return extractDeviceEntries(parseGatewayJson(result.stdout));
}

/**
 * List member-visible mobile devices (FR-2 baseline capture + FR-6 view).
 * Filters out the sidecar's own `clientMode === "cli"` management identity —
 * it must never appear in a member-facing device list.
 */
export async function listDevices(): Promise<PairingDevice[]> {
  const entries = await listRawDeviceEntries();
  return entries
    .filter((entry) => entry.clientMode !== "cli")
    .flatMap((entry) => {
      const id = deviceEntryId(entry);
      // An entry without a usable id can't be shown or revoked — dropping it
      // beats poisoning baselineNodeIds / the portal diff with undefined.
      if (!id) return [];
      return [
        {
          id,
          label: entry.displayName ?? entry.label,
          connectedAt: entry.connectedAt,
        },
      ];
    });
}

// ---------------------------------------------------------------------------
// Device revoke — `openclaw gateway call device.pair.remove`
// ---------------------------------------------------------------------------

function isScopeMissingError(err: unknown): boolean {
  const text = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return ["scope", "forbidden", "unauthorized", "permission"].some((marker) =>
    text.includes(marker),
  );
}

/**
 * Revoke (unpair) a mobile device. Hard-refuses the `clientMode === "cli"`
 * sidecar management identity — removing it severs the entire sidecar relay
 * path (config-patch, skills, pairing all depend on it).
 */
export async function revokeDevice(deviceId: string): Promise<void> {
  const entries = await listRawDeviceEntries();
  const target = entries.find((entry) => deviceEntryId(entry) === deviceId);
  if (target?.clientMode === "cli") {
    throw new PairingDomainError("cli_device_protected");
  }
  if (!target) {
    // Already gone / never existed — not the CLI-protection case, but still a
    // domain failure the caller should be told about explicitly.
    throw new PairingDomainError("pairing_failed");
  }

  const timeout = CMD_TIMEOUT_MS;
  const baseArgs = buildGatewayBaseArgs(timeout);
  try {
    const result = await execFileAsync(
      OPENCLAW_BIN,
      [
        "gateway",
        "call",
        "device.pair.remove",
        "--params",
        // Param name verified on a live gateway (2026-07-03): the schema
        // requires `deviceId` — both `id` and `nodeId` are rejected with
        // "unexpected property".
        JSON.stringify({ deviceId }),
        ...baseArgs,
      ],
      { timeout: timeout + 5_000, env: openclawExecEnv() },
    );
    parseGatewayJson(result.stdout);
  } catch (err) {
    if (err instanceof PairingDomainError) throw err;
    if (isScopeMissingError(err)) {
      throw new PairingDomainError("revoke_scope_missing", err);
    }
    throw new PairingDomainError("pairing_failed", err);
  }
}
