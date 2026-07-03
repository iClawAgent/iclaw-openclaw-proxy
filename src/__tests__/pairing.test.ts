import { describe, it, expect, vi, beforeEach } from "vitest";

// ── Module-level mocks (hoisted) ────────────────────────────────────────────
const { mockExecFileAsync, mockOpenclawExecEnv, mockBuildGatewayBaseArgs } = vi.hoisted(() => ({
  mockExecFileAsync: vi.fn(),
  mockOpenclawExecEnv: vi.fn(() => ({ PATH: "/usr/bin" })),
  mockBuildGatewayBaseArgs: vi.fn(() => [
    "--url",
    "ws://127.0.0.1:18789",
    "--token",
    "test-gateway-token",
    "--json",
    "--timeout",
    "35000",
  ]),
}));

// pairing.ts does `const execFileAsync = promisify(execFile)` itself; attach
// mockExecFileAsync via util.promisify.custom so the REAL promisify() (not
// mocked) resolves to our mock — mirrors bird-skill.test.ts.
vi.mock("node:child_process", async () => {
  const util = await import("node:util");
  const stub = vi.fn();
  (stub as any)[util.promisify.custom] = mockExecFileAsync;
  return { execFile: stub };
});

// Reused gateway-CLI helper sourcing (plan Option A): pairing.ts imports
// openclawExecEnv/buildGatewayBaseArgs from gateway-rpc.js — mock only those
// two plus no-op stubs for the other named exports admin.ts also pulls in.
vi.mock("../services/gateway-rpc.js", () => ({
  openclawExecEnv: mockOpenclawExecEnv,
  buildGatewayBaseArgs: mockBuildGatewayBaseArgs,
  relayConfigPatch: vi.fn(),
  installSkillFromClawHub: vi.fn(),
  removeSkillFromWorkspace: vi.fn(),
  getSkillsStatus: vi.fn(),
  updateSkill: vi.fn(),
  installSkillDependencyWithFallback: vi.fn(),
}));

import {
  generateSetupCode,
  listDevices,
  revokeDevice,
  toPairingErrorCode,
  PairingDomainError,
  PAIRING_SETUP_CODE_TTL_MS,
} from "../services/pairing.js";

// Mirrors the LIVE gateway device.pair.list shape (verified on a real
// instance, 2026-07-03): `{ pending, paired }` wrapper, `deviceId` identity,
// `displayName` label — NOT the PoC-era `id`/`label`/`connectedAt` keys.
// Unlike node.list, the paired list INCLUDES the sidecar's own
// `clientMode === "cli"` identity, so the cli filter/guard is exercised
// against a shape that actually occurs in production.
const DEVICE_PAIR_LIST_STDOUT = JSON.stringify({
  pending: [],
  paired: [
    {
      deviceId: "cli-identity-abc",
      clientMode: "cli",
      clientId: "cli",
      platform: "linux",
      role: "operator",
      scopes: ["operator.admin", "operator.pairing"],
      lastSeenAtMs: 1783063911886,
    },
    {
      deviceId: "node-device-1",
      clientMode: "node",
      displayName: "iPhone",
      platform: "ios",
      role: "node",
      lastSeenAtMs: 1782918734516,
    },
    {
      deviceId: "node-device-2",
      clientMode: "node",
      displayName: "Pixel",
      platform: "android",
      role: "node",
      lastSeenAtMs: 1782918734516,
    },
    // Malformed entry with no usable id — must never surface in results.
    { clientMode: "node", displayName: "ghost-no-id" },
  ],
});

describe("pairing.ts — sidecar mobile-pairing service", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockBuildGatewayBaseArgs.mockReturnValue([
      "--url",
      "ws://127.0.0.1:18789",
      "--token",
      "test-gateway-token",
      "--json",
      "--timeout",
      "35000",
    ]);
  });

  // ── generateSetupCode ──────────────────────────────────────────────────

  describe("generateSetupCode", () => {
    it("parses only the bare setup-code line, ignoring the Gateway: token line and approval hints", async () => {
      mockExecFileAsync.mockResolvedValueOnce({
        stdout: [
          "Gateway: abc123def456",
          "Setup code ready. Scan or paste:",
          "ZGVhZGJlZWZkZWFkYmVlZi1zZXR1cC1jb2Rl",
          "Approve within 5 minutes.",
        ].join("\n"),
        stderr: "",
      });

      const code = await generateSetupCode("wss://openclaw-x.zeabur.app");
      expect(code).toBe("ZGVhZGJlZWZkZWFkYmVlZi1zZXR1cC1jb2Rl");
      expect(mockExecFileAsync).toHaveBeenCalledWith(
        "openclaw",
        ["qr", "--setup-code-only", "--url", "wss://openclaw-x.zeabur.app", "--timeout", "35000"],
        expect.objectContaining({ env: expect.any(Object) }),
      );
    });

    it("collapses a CLI execution failure (old image, unsupported flag) to setup_code_unsupported", async () => {
      mockExecFileAsync.mockRejectedValueOnce(new Error("unknown option --setup-code-only"));

      await expect(generateSetupCode("wss://x")).rejects.toBeInstanceOf(PairingDomainError);
      try {
        await generateSetupCode("wss://x");
        expect.unreachable();
      } catch (err) {
        expect((err as PairingDomainError).code).toBe("setup_code_unsupported");
      }
    });

    it("collapses malformed stdout (no bare code-shaped line) to setup_code_unsupported", async () => {
      mockExecFileAsync.mockResolvedValue({
        stdout: "Gateway: abc\nOnly hints here.\n",
        stderr: "",
      });

      try {
        await generateSetupCode("wss://x");
        expect.unreachable();
      } catch (err) {
        expect((err as PairingDomainError).code).toBe("setup_code_unsupported");
      }
    });
  });

  // ── PAIRING_SETUP_CODE_TTL_MS (DEC-1) ──────────────────────────────────

  it("PAIRING_SETUP_CODE_TTL_MS mirrors the gateway-hardcoded 10-min bootstrapToken TTL (display only)", () => {
    expect(PAIRING_SETUP_CODE_TTL_MS).toBe(10 * 60 * 1000);
  });

  // ── listDevices ─────────────────────────────────────────────────────────

  describe("listDevices", () => {
    it("maps live deviceId/displayName fields, filters the clientMode==='cli' identity, and drops id-less entries", async () => {
      mockExecFileAsync.mockResolvedValueOnce({ stdout: DEVICE_PAIR_LIST_STDOUT, stderr: "" });

      const devices = await listDevices();
      expect(devices).toEqual([
        { id: "node-device-1", label: "iPhone", connectedAt: undefined },
        { id: "node-device-2", label: "Pixel", connectedAt: undefined },
      ]);
      expect(devices.some((d) => d.id === "cli-identity-abc")).toBe(false);
    });

    it("still accepts the PoC-era id/label entry shape as a fallback", async () => {
      mockExecFileAsync.mockResolvedValueOnce({
        stdout: JSON.stringify({
          nodes: [{ id: "legacy-device", clientMode: "node", label: "Legacy" }],
        }),
        stderr: "",
      });

      const devices = await listDevices();
      expect(devices).toEqual([{ id: "legacy-device", label: "Legacy", connectedAt: undefined }]);
    });

    it("calls the reused buildGatewayBaseArgs() helper (never re-derives the gateway token)", async () => {
      mockExecFileAsync.mockResolvedValueOnce({ stdout: DEVICE_PAIR_LIST_STDOUT, stderr: "" });

      await listDevices();
      expect(mockBuildGatewayBaseArgs).toHaveBeenCalledWith(35_000);
      expect(mockExecFileAsync).toHaveBeenCalledWith(
        "openclaw",
        expect.arrayContaining(["gateway", "call", "device.pair.list"]),
        expect.any(Object),
      );
    });

    it("propagates the real 'No gateway token available' throw from buildGatewayBaseArgs without wrapping it", async () => {
      mockBuildGatewayBaseArgs.mockImplementationOnce(() => {
        throw new Error("No gateway token available");
      });

      try {
        await listDevices();
        expect.unreachable();
      } catch (err) {
        expect(err).not.toBeInstanceOf(PairingDomainError);
        expect((err as Error).message).toBe("No gateway token available");
      }
      expect(mockExecFileAsync).not.toHaveBeenCalled();
    });
  });

  // ── revokeDevice ────────────────────────────────────────────────────────

  describe("revokeDevice", () => {
    it("refuses to remove the clientMode==='cli' device identity", async () => {
      mockExecFileAsync.mockResolvedValueOnce({ stdout: DEVICE_PAIR_LIST_STDOUT, stderr: "" });

      try {
        await revokeDevice("cli-identity-abc");
        expect.unreachable();
      } catch (err) {
        expect((err as PairingDomainError).code).toBe("cli_device_protected");
      }
      // Only the list call happened — never proceeds to device.pair.remove.
      expect(mockExecFileAsync).toHaveBeenCalledTimes(1);
    });

    it("removes a node-mode device via device.pair.remove", async () => {
      mockExecFileAsync
        .mockResolvedValueOnce({ stdout: DEVICE_PAIR_LIST_STDOUT, stderr: "" })
        .mockResolvedValueOnce({ stdout: "{}", stderr: "" });

      await revokeDevice("node-device-1");

      expect(mockExecFileAsync).toHaveBeenCalledTimes(2);
      const [, revokeArgs] = mockExecFileAsync.mock.calls[1];
      // Live-gateway-verified (2026-07-03): device.pair.remove requires the
      // `deviceId` param name; `id`/`nodeId` are schema-rejected.
      expect(revokeArgs).toEqual(
        expect.arrayContaining(["gateway", "call", "device.pair.remove", "--params", JSON.stringify({ deviceId: "node-device-1" })]),
      );
    });

    it("maps a scope-missing gateway error to revoke_scope_missing (AC-6.4)", async () => {
      mockExecFileAsync
        .mockResolvedValueOnce({ stdout: DEVICE_PAIR_LIST_STDOUT, stderr: "" })
        .mockRejectedValueOnce(new Error("forbidden: missing operator.pairing scope"));

      try {
        await revokeDevice("node-device-1");
        expect.unreachable();
      } catch (err) {
        expect((err as PairingDomainError).code).toBe("revoke_scope_missing");
      }
    });

    it("maps other device.pair.remove failures to pairing_failed", async () => {
      mockExecFileAsync
        .mockResolvedValueOnce({ stdout: DEVICE_PAIR_LIST_STDOUT, stderr: "" })
        .mockRejectedValueOnce(new Error("boom"));

      try {
        await revokeDevice("node-device-1");
        expect.unreachable();
      } catch (err) {
        expect((err as PairingDomainError).code).toBe("pairing_failed");
      }
    });
  });

  // ── toPairingErrorCode ─────────────────────────────────────────────────

  describe("toPairingErrorCode", () => {
    it("returns the domain error's code", () => {
      expect(toPairingErrorCode(new PairingDomainError("revoke_scope_missing"))).toBe(
        "revoke_scope_missing",
      );
    });

    it("collapses any non-domain error to pairing_failed", () => {
      expect(toPairingErrorCode(new Error("No gateway token available"))).toBe("pairing_failed");
    });
  });
});

// ---------------------------------------------------------------------------
// Route-level tests — /admin/pairing/* handlers on adminRouter.
// Domain failures MUST respond HTTP 200 with { ok: false, code } so the code
// survives the Zeabur exec relay (Error-propagation contract).
// ---------------------------------------------------------------------------

describe("/admin/pairing/* routes — envelope contract", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockBuildGatewayBaseArgs.mockReturnValue([
      "--url",
      "ws://127.0.0.1:18789",
      "--token",
      "test-gateway-token",
      "--json",
      "--timeout",
      "35000",
    ]);
  });

  it("POST /admin/pairing/setup-code returns { ok: true, setupCode, expiresAt, baselineNodeIds } from a single handler call (mint + baseline folded together)", async () => {
    const { adminRouter } = await import("../routes/admin.js");
    mockExecFileAsync
      .mockResolvedValueOnce({ stdout: "SOME-BASE64URL-SETUP-CODE-VALUE", stderr: "" }) // qr
      .mockResolvedValueOnce({ stdout: DEVICE_PAIR_LIST_STDOUT, stderr: "" }); // device.pair.list baseline

    const res = await adminRouter.request("/admin/pairing/setup-code", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ publicWssUrl: "wss://openclaw-x.zeabur.app" }),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      setupCode: string;
      baselineNodeIds: string[];
    };
    expect(body.ok).toBe(true);
    expect(body.setupCode).toBe("SOME-BASE64URL-SETUP-CODE-VALUE");
    expect(body.baselineNodeIds).toEqual(["node-device-1", "node-device-2"]);
    expect(mockExecFileAsync).toHaveBeenCalledTimes(2);
  });

  it("POST /admin/pairing/setup-code returns HTTP 200 { ok: false, code: 'setup_code_unsupported' } on an old-image failure (never a non-2xx)", async () => {
    const { adminRouter } = await import("../routes/admin.js");
    mockExecFileAsync.mockRejectedValueOnce(new Error("unknown method secrets.resolve"));

    const res = await adminRouter.request("/admin/pairing/setup-code", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ publicWssUrl: "wss://openclaw-x.zeabur.app" }),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; code: string };
    expect(body).toEqual({ ok: false, code: "setup_code_unsupported" });
  });

  it("GET /admin/pairing/devices filters clientMode==='cli' from the response", async () => {
    const { adminRouter } = await import("../routes/admin.js");
    mockExecFileAsync.mockResolvedValueOnce({ stdout: DEVICE_PAIR_LIST_STDOUT, stderr: "" });

    const res = await adminRouter.request("/admin/pairing/devices");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; devices: { id: string }[] };
    expect(body.ok).toBe(true);
    expect(body.devices.map((d) => d.id)).toEqual(["node-device-1", "node-device-2"]);
  });

  it("POST /admin/pairing/revoke returns HTTP 200 { ok: false, code: 'cli_device_protected' } — never removes the CLI identity", async () => {
    const { adminRouter } = await import("../routes/admin.js");
    mockExecFileAsync.mockResolvedValueOnce({ stdout: DEVICE_PAIR_LIST_STDOUT, stderr: "" });

    const res = await adminRouter.request("/admin/pairing/revoke", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deviceId: "cli-identity-abc" }),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; code: string };
    expect(body).toEqual({ ok: false, code: "cli_device_protected" });
    expect(mockExecFileAsync).toHaveBeenCalledTimes(1);
  });

  it("no /admin/pairing/* response ever logs the setup-code (exec-log hygiene)", async () => {
    const { adminRouter } = await import("../routes/admin.js");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    mockExecFileAsync
      .mockResolvedValueOnce({ stdout: "TOP-SECRET-BOOTSTRAP-SETUP-CODE", stderr: "" })
      .mockResolvedValueOnce({ stdout: DEVICE_PAIR_LIST_STDOUT, stderr: "" });

    await adminRouter.request("/admin/pairing/setup-code", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ publicWssUrl: "wss://openclaw-x.zeabur.app" }),
    });

    const allLoggedText = [...errorSpy.mock.calls, ...logSpy.mock.calls].flat().join(" ");
    expect(allLoggedText).not.toContain("TOP-SECRET-BOOTSTRAP-SETUP-CODE");
    errorSpy.mockRestore();
    logSpy.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// Route-collision invariant — /admin/pairing/* must resolve inside adminRouter
// and never fall through to a catch-all. Reconstructs index.ts's real mounting
// order (adminAuth on "/admin/*" -> adminRouter -> catch-all) directly against
// the real adminRouter/adminAuth, without pulling in proxy.js/internal.js's
// unrelated env dependencies (mirrors the intent of openrouter-relay.test.ts
// case (f) with a narrower, self-contained blast radius).
// ---------------------------------------------------------------------------

describe("/admin/pairing/* route-collision invariant", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("resolves inside adminRouter — mounting order (adminAuth -> adminRouter -> catch-all) never falls through to a downstream relay", async () => {
    const { Hono } = await import("hono");
    const { adminRouter } = await import("../routes/admin.js");
    const { adminAuth } = await import("../middleware/admin-auth.js");
    mockExecFileAsync.mockResolvedValueOnce({ stdout: DEVICE_PAIR_LIST_STDOUT, stderr: "" });

    const mockCatchAll = vi.fn();
    const app = new Hono();
    app.use("/admin/*", adminAuth("test-token"));
    app.route("/", adminRouter);
    app.all("*", async (c) => {
      mockCatchAll();
      return c.json({ error: "gateway_unreachable" }, 502);
    });

    const res = await app.request("/admin/pairing/devices", {
      headers: { "X-Admin-Token": "test-token" },
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean };
    expect(body.ok).toBe(true);
    expect(mockCatchAll).not.toHaveBeenCalled();
  });

  it("without X-Admin-Token, adminAuth rejects with 401 before adminRouter is ever reached", async () => {
    const { Hono } = await import("hono");
    const { adminRouter } = await import("../routes/admin.js");
    const { adminAuth } = await import("../middleware/admin-auth.js");

    const app = new Hono();
    app.use("/admin/*", adminAuth("test-token"));
    app.route("/", adminRouter);

    const res = await app.request("/admin/pairing/devices");
    expect(res.status).toBe(401);
    expect(mockExecFileAsync).not.toHaveBeenCalled();
  });
});
