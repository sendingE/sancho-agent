import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { DIAGNOSTIC_REDACTION_FAILURE, REDACTED, redactLogText, redactLogValue, safeDiagnostic } from "../src/security/log-redaction.js";
import { forwardDiagnosticLines } from "../src/security/diagnostic-stream.js";
import { errorResponse, JsonRpcError, notification, serializeJsonRpc, successResponse } from "../src/runtime-host/protocol.js";

describe("A03 approved field / explicit-text / URL rules", () => {
  it.each(["Authorization", "Proxy-Authorization", "Cookie", "Set-Cookie", "password", "api_key", "X-Api-Key", "token", "access_token", "refresh_token", "client_secret", "API_KEY", "apiKey", "accessToken", "CLIENT-SECRET"])("redacts the exact field %s", (key) => {
    expect(redactLogValue({ nested: [{ [key]: "fake-secret" }] })).toEqual({ nested: [{ [key]: REDACTED }] });
  });
  it("does not mutate input or overmatch ordinary keys and code", () => {
    const input = { PATH: "/usr/bin", HOME: "/home/demo", input_tokens: 1024, outputTokens: 50, tokenCount: 4,
      secretName: "github", code: 'const passwordLength = 8; const tokenCount = 0;', path: "/workspace/api_keys.ts" };
    expect(redactLogValue(input)).toEqual(input);
    const secret = { api_key: "fake" }; redactLogValue(secret);
    expect(secret.api_key).toBe("fake");
  });
  it.each([String.raw`Read "C:\path\file.txt"`, String.raw`Use "\d+"`, String.raw`const pattern = "\w+";`])("keeps non-JSON quotes in ordinary code: %s", (input) => {
    expect(redactLogText(input)).toBe(input);
  });
  it.each([
    ["request failed Bearer fake-secret at server", "request failed Bearer [REDACTED] at server"],
    ["Basic ZmFrZTpwYXNz failed", "Basic [REDACTED] failed"],
    ["password='fake secret' then retry", "password='[REDACTED]' then retry"],
    ['prefix API_KEY="fake secret" suffix', 'prefix API_KEY="[REDACTED]" suffix'],
    ["Authorization: Bearer fake-secret", "Authorization: [REDACTED]"],
    ["Cookie: a=fake; b=fake2\nnext line", "Cookie: a=[REDACTED]; b=[REDACTED]\nnext line"],
    ["Set-Cookie: session=fake; HttpOnly", "Set-Cookie: session=[REDACTED]; HttpOnly"],
    ["HTTP error Cookie: a=fake-one; b=fake-two\nnext", "HTTP error Cookie: a=[REDACTED]; b=[REDACTED]\nnext"],
    ['error Cookie: "a=fake; b=fake" done', 'error Cookie: "[REDACTED]" done'],
  ])("filters explicit syntax %s and remains idempotent", (input, expected) => {
    expect(redactLogText(input)).toBe(expected);
    expect(redactLogText(expected)).toBe(expected);
  });
  it.each(["Basic usage is shown below", "basic authentication needs a header", "Basic dXNlcg== is only a username", "Basic ===invalid", "There are token: 12 items", "There are token: 12.", "token: 12.5!", "(token: 12)", "const token = 4;", 'const tokenCount = 12;'])
    ("keeps approved ordinary-text boundary: %s", (input) => { expect(redactLogText(input)).toBe(input); });
  it("preserves numeric token counts without exempting credential strings or URL parameters", () => {
    expect(redactLogValue({ token: 12, TOKEN: 3, tokens: 8, api_key: 123, access_token: 123, inner: { token: "12" } }))
      .toEqual({ token: 12, TOKEN: 3, tokens: 8, api_key: REDACTED, access_token: REDACTED, inner: { token: REDACTED } });
    const json = '{"token":9007199254740993,"token":1e999,"token":"12"}';
    expect(redactLogText(json)).toBe('{"token":9007199254740993,"token":1e999,"token":"[REDACTED]"}');
    expect(redactLogText('error {"token":12,"token":"12"}')).toBe('error {"token":12,"token":"[REDACTED]"}');
    expect(redactLogText("https://example.com?token=12")).toBe("https://example.com?token=[REDACTED]");
  });
  it.each(["ZmFrZTpwYXNz", "dTpw", "dTpwYQ==", "dTpwYQ"])("recognizes bare valid Basic encoding %s", (encoded) => {
    expect(redactLogText(`Basic ${encoded} failed`)).toBe("Basic [REDACTED] failed");
  });
  it.each([".", "!", "?", ")", ":"])("preserves prose punctuation after a valid Basic value: %s", (suffix) => {
    const output = `Header Basic [REDACTED]${suffix} Request failed.`;
    expect(redactLogText(`Header Basic dTpw${suffix} Request failed.`)).toBe(output);
    expect(redactLogText(output)).toBe(output);
  });
  it("still hides labeled Authorization fields containing malformed Basic values", () => {
    expect(redactLogText("Authorization: Basic invalid!")).toBe("Authorization: [REDACTED]");
  });
  it.each([
    ["Cookie: a=one; b=two, request failed", "Cookie: a=[REDACTED]; b=[REDACTED], request failed"],
    ["HTTP error Cookie: a=one; b=two request failed", "HTTP error Cookie: a=[REDACTED]; b=[REDACTED] request failed"],
    ["Cookie: a=one; request failed", "Cookie: a=[REDACTED]; request failed"],
    ["Cookie: empty=; sid=fake-second, failed", "Cookie: empty=[REDACTED]; sid=[REDACTED], failed"],
    ["Cookie: first=fake-first; empty=; sid=fake-second, failed", "Cookie: first=[REDACTED]; empty=[REDACTED]; sid=[REDACTED], failed"],
    ['Cookie: a="one two"; b=two, failure', 'Cookie: a="[REDACTED]"; b=[REDACTED], failure'],
    ["Set-Cookie: sid=one; Expires=Wed, 21 Oct 2015 07:28:00 GMT; Secure; other=two, failed", "Set-Cookie: sid=[REDACTED]; Expires=[REDACTED]; Secure; other=[REDACTED], failed"],
    ["Cookie: ordinary explanation", "Cookie: ordinary explanation"],
  ])("filters cookie value segments and keeps trailing prose: %s", (input, expected) => {
    expect(redactLogText(input)).toBe(expected);
    expect(redactLogText(expected)).toBe(expected);
  });
  it("filters URL userinfo and repeated/case/encoded query names, keeps ordinary encoding", () => {
    const input = "open https://fake-user:fake-pass@example.com/p?api_key=one&API_KEY=two&%74oken=three&q=a%20b#anchor now";
    expect(redactLogText(input)).toBe("open https://example.com/p?api_key=[REDACTED]&API_KEY=[REDACTED]&%74oken=[REDACTED]&q=a%20b#anchor now");
    expect(redactLogText("https://example.com/p?q=a%20b")).toBe("https://example.com/p?q=a%20b");
  });
  it("decodes nested/escaped JSON rather than matching the escaped bytes", () => {
    const secret = 'fake-"quoted"-\\value';
    const input = JSON.stringify({ payload: JSON.stringify({ password: secret }), array: [{ accessToken: secret }], note: "keep" });
    const output = JSON.parse(redactLogText(input));
    expect(JSON.parse(output.payload)).toEqual({ password: REDACTED });
    expect(output.array).toEqual([{ accessToken: REDACTED }]);
    expect(redactLogText(`error ${input} done`)).not.toContain("fake-");
    expect(output.note).toBe("keep");
  });
  it("filters every duplicate key without rounding numbers or changing ordinary JSON formatting", () => {
    const input = '{ "note":"password=fake-secret", "note":"ordinary", "password":"fake", "counter":9007199254740993, "huge":1e999 }';
    expect(redactLogText(input)).toBe('{ "note":"password=[REDACTED]", "note":"ordinary", "password":"[REDACTED]", "counter":9007199254740993, "huge":1e999 }');
  });
  it("filters escaped field names and whole sensitive JSON arrays/objects", () => {
    expect(redactLogText(String.raw`{"\u0070assword":{"value":"fake"},"token":["fake",3],"keep":[1,{"api_key":"fake"}]}`))
      .toBe(String.raw`{"\u0070assword":"[REDACTED]","token":"[REDACTED]","keep":[1,{"api_key":"[REDACTED]"}]}`);
  });
  it("states the limit: bare values, vendor formats, arbitrary encodings and URL paths remain", () => {
    const input = "fake-secret sk-fake-vendor https://example.com/fake-secret#fake-secret cGFzc3dvcmQ9ZmFrZQ==";
    expect(redactLogText(input)).toBe(input);
  });
  it("uses a fixed fallback when formatting itself fails, with no cause dump", () => {
    expect(safeDiagnostic({ toString() { throw new Error("password=fake"); } })).toBe(DIAGNOSTIC_REDACTION_FAILURE);
    expect(safeDiagnostic(new Error("password=fake", { cause: new Error("bare-hidden-cause") }))).toBe("password=[REDACTED]");
  });
  it("buffers split diagnostic chunks, including UTF-8 and an EOF without newline", async () => {
    const input = new PassThrough(); const output: string[] = [];
    forwardDiagnosticLines(input, (line) => output.push(line));
    const bytes = Buffer.from("错误 Authorization: Bearer fake-secret\npassword=last-secret");
    for (const byte of bytes) input.write(Buffer.from([byte]));
    expect(output).toEqual(["错误 Authorization: [REDACTED]"]);
    input.end(); await new Promise<void>((resolve) => input.once("end", resolve));
    expect(output).toEqual(["错误 Authorization: [REDACTED]", "password=[REDACTED]"]);
  });
  it("filters RPC diagnostics without changing success or credential-save RPC payloads", () => {
    const diagnostic = errorResponse("request-id", new JsonRpcError(-1, "password=fake", { api_key: "fake" }));
    expect(diagnostic).toEqual({ jsonrpc: "2.0", id: "request-id", error: { code: -1, message: "password=[REDACTED]", data: { api_key: REDACTED } } });
    const result = { password: "fake-business-value" };
    expect(successResponse("id", result).result).toBe(result);
    expect(serializeJsonRpc(notification("credential/save", result))).toContain("fake-business-value");
  });
});
