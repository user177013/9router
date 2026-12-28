import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const torSetup = require("../../cli/src/cli/commands/torSetup.js");

describe("cli tor setup helpers", () => {
  it("maps platforms to Expert Bundle naming", () => {
    expect(torSetup.getPlatformTarget("win32", "x64")).toMatchObject({
      os: "windows",
      arch: "x86_64",
      executableExtension: ".exe",
    });
    expect(torSetup.getPlatformTarget("darwin", "arm64")).toMatchObject({
      os: "macos",
      arch: "aarch64",
      executableExtension: "",
    });
    expect(torSetup.getPlatformTarget("linux", "x64")).toMatchObject({
      os: "linux",
      arch: "x86_64",
      executableExtension: "",
    });
  });

  it("rejects unsupported platforms and architectures", () => {
    expect(() => torSetup.getPlatformTarget("aix", "x64")).toThrow(/Unsupported operating system/);
    expect(() => torSetup.getPlatformTarget("linux", "riscv64")).toThrow(/Unsupported architecture/);
  });

  it("parses escaped checksum lines like the server installer", () => {
    const checksums = torSetup.parseChecksums(
      `${"a".repeat(64)}  tor-expert-bundle-linux-x86\\_64-16.0.4.tar.gz`
    );
    expect(checksums.get("tor-expert-bundle-linux-x86_64-16.0.4.tar.gz")).toBe("a".repeat(64));
  });

  it("points the bundle at <DATA_DIR>/tor/bundle/tor/tor", () => {
    process.env.DATA_DIR = "/tmp/9router-test-data";
    const binPath = torSetup.getBundleBinaryPath({ os: "linux", arch: "x86_64", executableExtension: "" });
    expect(binPath.replaceAll("\\", "/")).toContain("/tor/bundle/tor/tor");
  });
});
