import { describe, expect, it } from "vitest";
import { jsonParse } from "./decode.js";

describe("jsonParse", () => {
  it("parses valid JSON values", () => {
    expect(jsonParse('{"a":1}')).toEqual({ a: 1 });
    expect(jsonParse("[1,2,3]")).toEqual([1, 2, 3]);
    expect(jsonParse('"hi"')).toBe("hi");
    expect(jsonParse("42")).toBe(42);
  });

  it("falls back to the raw string when input is not valid JSON", () => {
    expect(jsonParse("plain text")).toBe("plain text");
    expect(jsonParse("{broken")).toBe("{broken");
    expect(jsonParse("")).toBe("");
  });
});
