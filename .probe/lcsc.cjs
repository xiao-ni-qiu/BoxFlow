"use strict";
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// src/main/modules/sources/lcsc.ts
var lcsc_exports = {};
__export(lcsc_exports, {
  byCode: () => byCode,
  normalizePart: () => normalizePart,
  scoreCandidate: () => scoreCandidate,
  search: () => search
});
module.exports = __toCommonJS(lcsc_exports);
var SEARCH_URL = "https://pro.lceda.cn/api/eda/product/search";
var ITEM_URL = (id) => `https://item.szlcsc.com/${id}.html`;
var ATTACHMENT_ORIGIN = "https://atta.szlcsc.com";
var USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
var SEARCH_TIMEOUT_MS = 8e3;
var PAGE_LIMIT = 20;
async function request(url, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      signal: controller.signal,
      headers: {
        "user-agent": USER_AGENT,
        accept: "application/json, text/plain, */*"
      }
    });
  } finally {
    clearTimeout(timer);
  }
}
function normalizePart(value) {
  return (value ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}
function brandCore(value) {
  const upper = (value ?? "").toUpperCase().replace(/（/g, "(");
  const core = upper.split("(")[0].replace(/[^A-Z0-9\u4e00-\u9fa5]/g, "");
  const full = upper.replace(/[^A-Z0-9\u4e00-\u9fa5]/g, "");
  return { core, full };
}
function scoreCandidate(partNumber, manufacturer, pkg, candidate) {
  const wanted = normalizePart(partNumber);
  const found = normalizePart(candidate.model);
  if (!wanted || !found) return 0;
  let score;
  if (wanted === found) {
    score = 100;
  } else if (found.startsWith(wanted) || wanted.startsWith(found)) {
    const gap = Math.abs(wanted.length - found.length);
    score = gap <= 2 ? 88 : 76;
  } else if (found.includes(wanted) || wanted.includes(found)) {
    score = 66;
  } else {
    return 0;
  }
  const want = brandCore(manufacturer ?? "");
  const got = brandCore(candidate.brand);
  if (want.core && got.core) {
    if (want.core === got.core) score += 10;
    else if (want.full.includes(got.core) || got.full.includes(want.core)) score += 5;
    else score -= 15;
  }
  const wantPkg = normalizePart(pkg ?? "");
  if (wantPkg && normalizePart(candidate.spec ?? "").includes(wantPkg)) score += 5;
  return Math.max(0, Math.min(100, score));
}
function firstPrice(raw) {
  const tiers = (raw.priceList ?? []).filter(
    (tier) => typeof tier.price === "number"
  );
  if (tiers.length === 0) return null;
  const sorted = [...tiers].sort((a, b) => (a.startNumber ?? 0) - (b.startNumber ?? 0));
  return sorted[0].price;
}
function firstImage(raw) {
  const first = (raw.image ?? "").split("<$>")[0].trim();
  return /^https:\/\//.test(first) ? first : null;
}
function datasheetUrl(raw) {
  const path = (raw.pdfFileUrl ?? "").trim();
  if (!path) return null;
  if (/^https:\/\//.test(path)) return path;
  return `${ATTACHMENT_ORIGIN}${path.startsWith("/") ? "" : "/"}${path}`;
}
function toCandidate(raw, score) {
  const code = (raw.code ?? "").trim().toUpperCase();
  if (!code) return null;
  const stock = Number(raw.stockNumber);
  const pdf = datasheetUrl(raw);
  const id = typeof raw.id === "number" ? raw.id : null;
  return {
    productCode: code,
    model: (raw.model ?? "").trim(),
    brand: (raw.brandName ?? "").trim(),
    spec: (raw.standard ?? "").trim() || null,
    productUrl: id ? ITEM_URL(id) : `https://so.szlcsc.com/global.html?k=${encodeURIComponent(code)}`,
    imageUrl: firstImage(raw),
    datasheetUrl: pdf,
    datasheetPdfUrl: pdf,
    stock: Number.isFinite(stock) ? stock : null,
    price: firstPrice(raw),
    moq: raw.priceList?.[0]?.startNumber ?? null,
    currency: "CNY",
    score
  };
}
async function fetchList(keyword, pageSize) {
  const url = `${SEARCH_URL}?keyword=${encodeURIComponent(keyword)}&page=1&pageSize=${pageSize}`;
  const response = await request(url, SEARCH_TIMEOUT_MS);
  if (!response.ok) throw new Error(`\u7ACB\u521B\u5546\u57CE\u68C0\u7D22\u5931\u8D25\uFF08HTTP ${response.status}\uFF09`);
  const payload = await response.json();
  const list = payload?.result?.productList;
  if (!Array.isArray(list)) return [];
  return list;
}
async function search(partNumber, context) {
  const keyword = partNumber.trim();
  if (!keyword) return [];
  const list = await fetchList(keyword, PAGE_LIMIT);
  const seen = /* @__PURE__ */ new Set();
  const out = [];
  for (const raw of list) {
    const score = scoreCandidate(partNumber, context.manufacturer, context.package, {
      model: raw.model ?? "",
      brand: raw.brandName ?? "",
      spec: raw.standard ?? null
    });
    if (score <= 0) continue;
    const candidate = toCandidate(raw, score);
    if (!candidate || seen.has(candidate.productCode)) continue;
    seen.add(candidate.productCode);
    out.push(candidate);
  }
  const wanted = normalizePart(partNumber);
  const exact = (candidate) => normalizePart(candidate.model) === wanted ? 1 : 0;
  return out.sort((a, b) => b.score - a.score || exact(b) - exact(a));
}
async function byCode(code, context) {
  const cleaned = code.trim().toUpperCase();
  if (!/^C\d{3,}$/.test(cleaned)) return null;
  const list = await fetchList(cleaned, 5);
  const hit = list.find((item) => (item.code ?? "").trim().toUpperCase() === cleaned);
  if (!hit) return null;
  const score = scoreCandidate(context.partNumber, context.manufacturer, context.package, {
    model: hit.model ?? "",
    brand: hit.brandName ?? "",
    spec: hit.standard ?? null
  });
  const candidate = toCandidate(hit, score);
  if (!candidate) return null;
  candidate.score = score;
  return candidate;
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  byCode,
  normalizePart,
  scoreCandidate,
  search
});
