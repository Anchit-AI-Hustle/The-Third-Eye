// FFmpeg's signalstats are used only as an automated blank-frame sanity
// check; they cannot prove that every OAuth screen is readable.
export function parseSignalStats(output) {
  const val = (key) => {
    const m = String(output).match(new RegExp(`lavfi\\.signalstats\\.${key}=([0-9]+(?:\\.[0-9]+)?)`));
    return m ? Number(m[1]) : NaN;
  };
  return { yavg: val("YAVG"), ymin: val("YMIN"), ymax: val("YMAX") };
}
export function usableCaptureFrame(stats) {
  return Number.isFinite(stats.yavg) &&
    Number.isFinite(stats.ymin) &&
    Number.isFinite(stats.ymax) &&
    stats.yavg > 4 && stats.yavg < 251 &&
    stats.ymax > 65 &&
    (stats.ymax - stats.ymin) > 35;
}
