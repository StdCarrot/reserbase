import { expect, test } from "vitest";

import { commonContentionIds, runContentionCase } from "../src/release/contention.js";

test("maps every common contention case to its applicable vertical", () => {
  const ordinary = [
    "CC-01", "CC-02", "CC-03", "CC-04", "CC-05", "CC-06",
    "CC-07", "CC-08", "CC-09", "CC-10", "CC-12",
  ];
  const academy = [
    "CC-01", "CC-03", "CC-04", "CC-05", "CC-06", "CC-07",
    "CC-08", "CC-09", "CC-10", "CC-11", "CC-12",
  ];
  for (const vertical of ["meeting-room", "auto-service", "salon", "clinic", "museum"] as const) {
    expect(commonContentionIds(vertical)).toEqual(ordinary);
  }
  expect(commonContentionIds("academy")).toEqual(academy);
});

test("requires distinct application origins for a network-database contender", async () => {
  await expect(runContentionCase({
    implementation: "meeting-room",
    target: "postgres",
    id: "CC-01",
    origins: ["http://127.0.0.1:3001", "http://127.0.0.1:3001"],
    record() { throw new Error("invalid evidence was recorded"); },
  }, () => {
    throw new Error("invalid process topology reached fixture setup");
  })).rejects.toThrow(/independent application origins/iu);
});
