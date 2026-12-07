import { describe, expect, it } from "vitest";
import { canonicalPath, EMPTY_SHA256, keyOf, sha256Hex, signV4 } from "./s3.ts";

// The signer against the examples AWS publishes: the Signature Version 4 test suite ("get-vanilla") and the S3 documentation's
// "Examples: Signature Calculations" (GET with a Range, PUT with a body and a storage class, a bucket subresource, a listing).

const s3 = { accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", region: "us-east-1", now: new Date("2013-05-24T00:00:00Z") };
const sign = (method: string, url: string, headers: Record<string, string>, payloadHash = EMPTY_SHA256) =>
  signV4({ ...s3, method, url: new URL(url), headers: { "x-amz-content-sha256": payloadHash, ...headers }, payloadHash }).authorization;
const signature = (auth: string) => auth.split("Signature=")[1];

describe("signV4", () => {
  it("get-vanilla, from AWS's Signature Version 4 test suite", () => {
    const { authorization, "x-amz-date": date } = signV4({
      method: "GET", url: new URL("https://example.amazonaws.com/"), payloadHash: EMPTY_SHA256, service: "service", region: "us-east-1",
      accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY", now: new Date("2015-08-30T12:36:00Z"),
    });
    expect(date).toBe("20150830T123600Z");
    expect(authorization).toBe("AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31");
  });

  it("S3 GET Object with a Range header", () => {
    const a = sign("GET", "https://examplebucket.s3.amazonaws.com/test.txt", { range: "bytes=0-9" });
    expect(a).toContain("SignedHeaders=host;range;x-amz-content-sha256;x-amz-date,");
    expect(signature(a)).toBe("f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41");
  });

  it("S3 PUT Object with a body, a Date header, a storage class, and a key that needs encoding (test$file.text)", () => {
    const body = "Welcome to Amazon S3.";
    const a = sign("PUT", "https://examplebucket.s3.amazonaws.com/test$file.text", { date: "Fri, 24 May 2013 00:00:00 GMT", "x-amz-storage-class": "REDUCED_REDUNDANCY" }, sha256Hex(body));
    expect(sha256Hex(body)).toBe("44ce7dd67c959e0d3524ffac1771dfbba87d2b6b4b4e99e42034a8b803f8b072");
    expect(signature(a)).toBe("98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd");
  });

  it("S3 GET Bucket Lifecycle (a subresource with no value)", () => {
    expect(signature(sign("GET", "https://examplebucket.s3.amazonaws.com/?lifecycle", {}))).toBe("fea454ca298b7da1c68078a5d1bdbfbbe0d65c699e0f91ac7a200a0136783543");
  });

  it("S3 GET Bucket (List Objects) with a sorted query", () => {
    expect(signature(sign("GET", "https://examplebucket.s3.amazonaws.com/?prefix=J&max-keys=2", {}))).toBe("34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7");
  });

  it("signs the port when the address has one", () => {
    const a = signV4({ ...s3, method: "GET", url: new URL("http://127.0.0.1:3900/b/k"), payloadHash: EMPTY_SHA256 }).authorization;
    const b = signV4({ ...s3, method: "GET", url: new URL("http://127.0.0.1:3901/b/k"), payloadHash: EMPTY_SHA256 }).authorization;
    expect(a).not.toBe(b);
  });
});

describe("keys", () => {
  it("encodes each path segment once and keeps the slashes", () => {
    expect(canonicalPath("/b/a b/c+d/é.dump")).toBe("/b/a%20b/c%2Bd/%C3%A9.dump");
    expect(canonicalPath("/b/a%20b")).toBe("/b/a%20b");
  });
  it("puts the prefix in front, once", () => {
    expect(keyOf({ prefix: "" }, "x")).toBe("x");
    expect(keyOf({ prefix: "nomad/one/" }, "x")).toBe("nomad/one/x");
  });
});
