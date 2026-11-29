// Full deobfuscation of the carved CCode bundle: resolve every
// javascript-obfuscator string array (rotation included) and rewrite
// DECODER(n) / alias(n) call sites to the decoded literal. Aliases are chained
// and resolved from the nearest preceding assignment, because the same short
// name means different decoders in different modules.
//
//   node deob2.cjs [bundle] [out]
const fs = require("fs");
const SRC = process.argv[2] ?? "/tmp/ccode-bundle.js";
const OUT = process.argv[3] ?? "/tmp/ccode-deob.js";
const src = fs.readFileSync(SRC, "latin1");
const ALPHA = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789+/";

function decode(s) {
  const o = []; let u = 0, b = 0;
  for (const ch of s) { if (ch === "=") break; const v = ALPHA.indexOf(ch); if (v < 0) return null; u = (u << 6) | v; b += 6; if (b >= 8) { b -= 8; o.push((u >> b) & 255); } }
  let p = ""; for (const x of o) p += "%" + x.toString(16).padStart(2, "0");
  try { return decodeURIComponent(p); } catch { return Buffer.from(o).toString("latin1"); }
}

// ---- 1. decoders and their arrays -----------------------------------------
const decoders = new Map();
const decRe = /function ([A-Za-z_$][\w$]*)\(e(?:,\w+)?\)\{e=e-(\d+);let (\w+)=([A-Za-z_$][\w$]*)\(\),r=\w+\[e\]/g;
let m;
while ((m = decRe.exec(src))) decoders.set(m[1], { off: Number(m[2]), arrName: m[4] });

function loadArray(arrName) {
  const ai = src.indexOf("function " + arrName + "(){let e=[");
  if (ai < 0) return null;
  const close = src.indexOf("];return", ai);
  if (close < 0) return null;
  return { arr: src.slice(src.indexOf("[", ai), close + 1).match(/"[^"]*"/g).map((s) => s.slice(1, -1)), ai };
}

function rotate(arr, off, arrName, ai) {
  const tail = src.slice(ai, ai + 600000);
  const hit = new RegExp("\\(function\\(e,t\\)\\{[\\s\\S]{0,2000}?\\}\\)\\(" + arrName + ",(\\d+)\\)").exec(tail);
  if (!hit) return false;
  const win = tail.slice(0, hit.index + hit[0].length);
  const expr = /try\{if\(([\s\S]*?)===t\)/.exec(win)?.[1];
  if (!expr) return false;
  const checksum = Number(hit[1]);
  const n = (i) => decode(arr[i - off]);
  for (let k = 0; k <= arr.length; k++) {
    const e = expr.replace(/\bn\((\d+)\)/g, (_, i) => JSON.stringify(n(Number(i))));
    let v; try { v = Function("return " + e)(); } catch { v = NaN; }
    if (v === checksum) return true;
    arr.push(arr.shift());
  }
  return false;
}

const table = new Map();
for (const [name, d] of decoders) {
  const loaded = loadArray(d.arrName);
  if (!loaded) continue;
  rotate(loaded.arr, d.off, d.arrName, loaded.ai);
  const map = new Map();
  loaded.arr.forEach((raw, i) => {
    const s = decode(raw);
    if (s !== null) map.set(i + d.off, s);
  });
  table.set(name, { off: d.off, map, size: loaded.arr.length });
}
console.error("decoders", table.size);

// ---- 2. assignment index: name -> [{pos, rhs}] ------------------------------
const assigns = new Map();
const asgRe = /\b([A-Za-z_$][\w$]*)=([A-Za-z_$][\w$]*)\b/g;
let am;
while ((am = asgRe.exec(src))) {
  const [, lhs, rhs] = am;
  if (lhs === rhs) continue;
  if (!assigns.has(lhs)) assigns.set(lhs, []);
  assigns.get(lhs).push({ pos: am.index, rhs });
}
for (const list of assigns.values()) list.sort((a, b) => a.pos - b.pos);

// resolve the decoder a name refers to at a call site
function decoderAt(name, pos, depth = 0) {
  if (depth > 5) return null;
  if (table.has(name)) {
    // a decoder's own name may also be shadowed locally; check the nearest def
    const list = assigns.get(name);
    if (list) {
      const near = list.filter((a) => a.pos < pos).pop();
      if (near) {
        const via = near.rhs;
        const d = via === name ? null : decoderAt(via, near.pos, depth + 1);
        if (d) return d;
      }
    }
    return name;
  }
  const list = assigns.get(name);
  if (!list) return null;
  const before = list.filter((a) => a.pos < pos).pop();
  const near = before ?? list[0];
  if (!near) return null;
  return decoderAt(near.rhs, near.pos, depth + 1);
}

// ---- 3. rewrite ------------------------------------------------------------
let rewrote = 0, missed = 0;
const out = src.replace(/\b([A-Za-z_$][\w$]*)\((\d{2,4})\)/g, (whole, name, num, offset) => {
  if (!assigns.has(name) && !table.has(name)) return whole;
  const d = decoderAt(name, offset);
  if (!d) return whole;
  const s = table.get(d).map.get(Number(num));
  if (s === undefined) { missed++; return whole; }
  rewrote++;
  return JSON.stringify(s);
});
console.error("rewrote", rewrote, "missed", missed);
fs.writeFileSync(OUT, out, "latin1");
console.error("out size", out.length);
