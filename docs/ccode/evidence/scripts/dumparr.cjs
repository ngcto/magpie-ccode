// Dump a rotated string array for one decoder: node dumparr.cjs <arrName> <decoderOff> <checksum> <exprSrcFile>
const fs = require("fs");
const src = fs.readFileSync("/tmp/ccode-bundle.js", "utf8");
const ALPHA = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789+/";
function decode(s) {
  const o = []; let u = 0, b = 0;
  for (const ch of s) { if (ch === "=") break; const v = ALPHA.indexOf(ch); if (v < 0) return null; u = (u << 6) | v; b += 6; if (b >= 8) { b -= 8; o.push((u >> b) & 255); } }
  let p = ""; for (const x of o) p += "%" + x.toString(16).padStart(2, "0");
  try { return decodeURIComponent(p); } catch { return Buffer.from(o).toString("utf8"); }
}
const [, , arrName, offArg, cksArg] = process.argv;
const off = Number(offArg), cks = Number(cksArg);
const ai = src.indexOf("function " + arrName + "(){let e=[");
const close = src.indexOf("];return", ai);
const arr = src.slice(src.indexOf("[", ai), close + 1).match(/"[^"]*"/g).map((s) => s.slice(1, -1));
// the rotation expression that follows this array's IIFE
const after = src.indexOf(")(" + arrName + "," + cks + ")", ai);
const win = src.slice(Math.max(0, after - 1200), after);
const expr = /try\{if\(([\s\S]*?)===t\)/.exec(win)?.[1];
if (!expr) { console.error("no expr"); process.exit(1); }
const n = (i) => decode(arr[i - off]);
let rotated = false;
for (let k = 0; k < arr.length + 2; k++) {
  const e = expr.replace(/\bn\((\d+)\)/g, (_, i) => JSON.stringify(n(Number(i))));
  let v; try { v = Function("return " + e)(); } catch { v = NaN; }
  if (v === cks) { rotated = true; console.error("rotated by", k); break; }
  arr.push(arr.shift());
}
if (!rotated) console.error("rotation NOT found");
const rows = arr.map((r, i) => `${i + off}\t${JSON.stringify(decode(r))}`);
fs.writeFileSync("/tmp/array-" + arrName + ".rot.tsv", rows.join("\n"));
console.error("len", arr.length);
