import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { assertSigningContext, readSigningInputs, selectIdentity } from "../scripts/sign-local-preview.mjs";

const sha = "a".repeat(40);
const context = {
  GITHUB_ACTIONS: "true",
  GITHUB_REPOSITORY: "sendingE/sancho-agent",
  GITHUB_REF: "refs/heads/main",
  GITHUB_EVENT_NAME: "workflow_dispatch",
  GITHUB_SHA: sha,
  SANCHO_PREVIEW_SHA: sha,
  RUNNER_TEMP: "/tmp/runner",
  RUNNER_ENVIRONMENT: "github-hosted",
};

describe("public preview signing policy", () => {
  it("allows the matching default-branch dispatch on the supported hosted runner", () => {
    expect(() => assertSigningContext(context, "darwin", "arm64", "24.6.0")).not.toThrow();
  });

  it.each([
    { GITHUB_EVENT_NAME: "pull_request_target" },
    { GITHUB_EVENT_NAME: "push" },
    { GITHUB_REF: "refs/heads/candidate" },
    { SANCHO_PREVIEW_SHA: "b".repeat(40) },
    { GITHUB_REPOSITORY: "example/fork" },
    { RUNNER_ENVIRONMENT: "self-hosted" },
  ])("rejects a mismatched signing context %o", override => {
    expect(() => assertSigningContext({ ...context, ...override }, "darwin", "arm64", "24.6.0")).toThrow();
  });

  it("parses the required certificate and raw P-256 key formats", () => {
    const privateKey = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey;
    const valid = {
      CSC_LINK: Buffer.from("certificate fixture").toString("base64"),
      CSC_KEY_PASSWORD: "fixture",
      APPLE_API_KEY_P8: privateKey.export({ format: "pem", type: "pkcs8" }),
      APPLE_API_KEY_ID: "KEY0000001",
      APPLE_API_ISSUER: "00000000-0000-0000-0000-000000000001",
      APPLE_TEAM_ID: "TEAM000001",
    };
    expect(readSigningInputs(valid).p12.toString()).toBe("certificate fixture");
    expect(() => readSigningInputs({ ...valid, CSC_LINK: "/tmp/certificate.p12" })).toThrow(/Base64/);
    expect(() => readSigningInputs({ ...valid, APPLE_API_KEY_P8: "" })).toThrow(/missing/);
    expect(() => readSigningInputs({ ...valid, APPLE_TEAM_ID: "different" })).toThrow(/format/);
  });

  it("selects exactly one valid Developer ID Application identity for the expected team", () => {
    const fingerprint = "A".repeat(40);
    const match = `  1) ${fingerprint} "Developer ID Application: Fixture (TEAM000001)"`;
    const other = `  2) ${"B".repeat(40)} "Developer ID Application: Other Fixture (TEAM000002)"`;
    expect(selectIdentity(`${match}\n${other}`, "TEAM000001")).toBe(fingerprint);
    expect(() => selectIdentity(`${match}\n${match}`, "TEAM000001")).toThrow(/exactly|one/);
    expect(() => selectIdentity(other, "TEAM000001")).toThrow(/exactly|one/);
  });
});
