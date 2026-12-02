import test from "node:test";
import assert from "node:assert/strict";
import { parseSignalStats, usableCaptureFrame } from "./capture-quality.mjs";

test("detects FFmpeg black frames and accepts normal Chrome screen content", () => {
  const black = parseSignalStats("lavfi.signalstats.YMIN=0\nlavfi.signalstats.YAVG=0\nlavfi.signalstats.YMAX=0");
  assert.equal(usableCaptureFrame(black), false);
  const browser = parseSignalStats("[Parsed_metadata_1] lavfi.signalstats.YMIN=16\nlavfi.signalstats.YAVG=54.7\nlavfi.signalstats.YMAX=235");
  assert.deepEqual(browser, { ymin: 16, yavg: 54.7, ymax: 235 });
  assert.equal(usableCaptureFrame(browser), true);
});

test("unknown or flat video statistics fail closed", () => {
  assert.equal(usableCaptureFrame(parseSignalStats("FFmpeg unsupported filter")), false);
  assert.equal(usableCaptureFrame(parseSignalStats("lavfi.signalstats.YMIN=40\nlavfi.signalstats.YAVG=40\nlavfi.signalstats.YMAX=40")), false);
});
