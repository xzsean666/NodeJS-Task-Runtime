import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { VERSION } from "../src/index.js";

describe("Smoke Test", () => {
  it("should have valid VERSION matching package.json", () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), "package.json"), "utf-8")
    );
    expect(VERSION).toBe(pkg.version);
  });
});
