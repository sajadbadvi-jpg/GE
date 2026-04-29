const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");
const { URL } = require("url");

const root = __dirname;
const port = process.env.PORT || 3000;
const openAiKey = (process.env.OPENAI_API_KEY || "").trim();
const openAiModel = process.env.OPENAI_MODEL || "gpt-5.2";
const marketTtlMs = 30_000;

const apiTargets = {
  "/api/mapping": "https://prices.runescape.wiki/api/v1/osrs/mapping",
  "/api/latest": "https://prices.runescape.wiki/api/v1/osrs/latest",
  "/api/1h": "https://prices.runescape.wiki/api/v1/osrs/1h",
  "/api/5m": "https://prices.runescape.wiki/api/v1/osrs/5m",
  "/api/24h": "https://prices.runescape.wiki/api/v1/osrs/24h",
};

const geTaxRate = 0.02;
const geTaxCap = 5_000_000;
const geTaxExemptItems = new Set(
  [
    "Old school bond",
    "Energy potion",
    "Bronze arrow",
    "Bronze dart",
    "Iron arrow",
    "Iron dart",
    "Mind rune",
    "Steel arrow",
    "Steel dart",
    "Bass",
    "Bread",
    "Cake",
    "Cooked chicken",
    "Cooked meat",
    "Herring",
    "Lobster",
    "Mackerel",
    "Meat pie",
    "Pike",
    "Salmon",
    "Shrimps",
    "Tuna",
    "Ardougne teleport",
    "Camelot teleport",
    "Civitas illa fortis teleport",
    "Falador teleport",
    "Games necklace (8)",
    "Kourend castle teleport",
    "Lumbridge teleport",
    "Ring of dueling (8)",
    "Teleport to house",
    "Varrock teleport",
    "Chisel",
    "Gardening trowel",
    "Glassblowing pipe",
    "Hammer",
    "Needle",
    "Pestle and mortar",
    "Rake",
    "Saw",
    "Secateurs",
    "Seed dibber",
    "Shears",
    "Spade",
    "Watering can (0)",
  ].map(normalizeItemText)
);

let marketCache = null;
let marketPromise = null;

function loadAliasOverrides() {
  const aliasPath = path.join(root, "aliases.json");
  try {
    const raw = fs.readFileSync(aliasPath, "utf8");
    const data = JSON.parse(raw);
    return new Map(
      Object.entries(data).map(([name, aliases]) => [
        normalizeItemText(name),
        Array.isArray(aliases) ? aliases.map(normalizeItemText).filter(Boolean) : [],
      ])
    );
  } catch {
    return new Map();
  }
}

function contentType(filePath) {
  switch (path.extname(filePath)) {
    case ".html":
      return "text/html; charset=utf-8";
    case ".css":
      return "text/css; charset=utf-8";
    case ".js":
      return "application/javascript; charset=utf-8";
    case ".json":
      return "application/json; charset=utf-8";
    case ".svg":
      return "image/svg+xml";
    default:
      return "application/octet-stream";
  }
}

function send(res, status, body, type) {
  res.writeHead(status, {
    "Content-Type": type || "text/plain; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(raw ? JSON.parse(raw) : {});
      } catch (error) {
        reject(error);
      }
    });
    req.on("error", reject);
  });
}

function requestJson(targetUrl, options) {
  const config = options || {};
  const method = config.method || "GET";
  const headers = config.headers || {};
  const body = config.body || null;

  return new Promise((resolve, reject) => {
    const parsedUrl = new URL(targetUrl);
    const transport = parsedUrl.protocol === "http:" ? http : https;
    const req = transport.request(
      parsedUrl,
      {
        method,
        headers: Object.assign(
          {
            "User-Agent": "GE Alchemist",
            Accept: "application/json",
          },
          headers
        ),
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          if (res.statusCode && res.statusCode >= 400) {
            reject(new Error(text || `Request failed with status ${res.statusCode}`));
            return;
          }
          try {
            resolve(text ? JSON.parse(text) : {});
          } catch (error) {
            reject(error);
          }
        });
      }
    );

    req.on("error", reject);
    if (body) {
      req.write(body);
    }
    req.end();
  });
}

function proxyJson(targetUrl, req, res) {
  const upstream = https.request(
    new URL(targetUrl),
    {
      headers: {
        "User-Agent": "GE Alchemist",
        Accept: "application/json",
      },
    },
    (stream) => {
      const chunks = [];
      stream.on("data", (chunk) => chunks.push(chunk));
      stream.on("end", () => {
        const body = Buffer.concat(chunks);
        res.writeHead(stream.statusCode || 502, {
          "Content-Type": "application/json; charset=utf-8",
          "Access-Control-Allow-Origin": "*",
          "Cache-Control": "no-store",
        });
        if (req.method === "HEAD") {
          res.end();
          return;
        }
        res.end(body);
      });
    }
  );

  upstream.on("error", (error) => {
    send(res, 502, JSON.stringify({ error: error.message }), "application/json; charset=utf-8");
  });

  upstream.end();
}

function parseGp(text) {
  const normalized = String(text || "").toLowerCase();
  const unitMatch = normalized.match(/(\d+(?:\.\d+)?)\s*(b|bil|bill|billion|m|mil|mill|million|k|thousand)\b/);
  if (unitMatch) {
    const amount = Number(unitMatch[1]);
    const suffix = unitMatch[2];
    if (["b", "bil", "bill", "billion"].includes(suffix)) return Math.round(amount * 1_000_000_000);
    if (["m", "mil", "mill", "million"].includes(suffix)) return Math.round(amount * 1_000_000);
    if (["k", "thousand"].includes(suffix)) return Math.round(amount * 1_000);
  }

  const moneyContext = /(budget|cheap|stack|gp|coins|buy|under|below|max|cap|limit)/.test(normalized);
  const plainMatch = normalized.match(/\b(\d{1,3}(?:,\d{3})+|\d{4,})\b/);
  if (moneyContext && plainMatch) {
    return Number(plainMatch[1].replace(/,/g, ""));
  }

  return null;
}

function parseMinVolume(text) {
  const normalized = String(text || "").toLowerCase();
  const match = normalized.match(/minimum\s+(\d+(?:,\d{3})*|\d+)\s+(?:hourly\s+)?volume|(?:min|minimum)\s+volume\s+(\d+(?:,\d{3})*|\d+)/);
  const value = match ? match[1] || match[2] : null;
  return value ? Number(value.replace(/,/g, "")) : null;
}

function parseMinRoi(text) {
  const normalized = String(text || "").toLowerCase();
  const match = normalized.match(/(?:minimum|min)\s+(\d+(?:\.\d+)?)\s*%\s*roi|(?:minimum|min)\s+roi\s+(\d+(?:\.\d+)?)\s*%?/);
  const value = match ? match[1] || match[2] : null;
  return value ? Number(value) : null;
}

function hasCashStackIntent(prompt) {
  const text = String(prompt || "").toLowerCase();
  if (/(cash stack|stack|bank|spend|afford|cash|coins)/.test(text)) return true;
  if (/\bwith\s+\d+(?:\.\d+)?\s*(?:b|bil|bill|billion|m|mil|mill|million|k|thousand|gp)\b/.test(text)) return true;
  return /\bbudget\b/.test(text) && !/(max buy|under|below|cap|limit)/.test(text);
}

function cashStackMinBuy(cashStack) {
  if (!cashStack) return null;
  if (cashStack >= 1_000_000_000) return 10_000_000;
  if (cashStack >= 250_000_000) return 5_000_000;
  if (cashStack >= 100_000_000) return 1_000_000;
  if (cashStack >= 25_000_000) return 250_000;
  if (cashStack >= 10_000_000) return 25_000;
  return null;
}

function cashStackMinVolume(cashStack) {
  if (!cashStack) return 0;
  if (cashStack >= 500_000_000) return 1;
  if (cashStack >= 100_000_000) return 5;
  if (cashStack >= 25_000_000) return 25;
  if (cashStack >= 10_000_000) return 100;
  return 250;
}

function classifyPrompt(prompt, mode) {
  const promptText = String(prompt || "").toLowerCase();
  const modeText = String(mode || "").toLowerCase();
  const text = `${promptText} ${modeText}`;
  const budget = /\b(budget|cheap|small stack|low stack|cash stack|stack|bank|under|below|max|cap|afford)\b|low cost/.test(text);
  const risky = /(risky|risk|speculat|gamble|low volume|low-volume|volatile|high margin|big margin)/.test(promptText);
  const expensive = /(expensive|big ticket|high tier|high end|high-end|large bank|big bank|high value)/.test(text);
  return {
    safe: !risky && (promptText.includes("safe") || (!promptText && modeText.includes("safe"))),
    bulk: text.includes("bulk") || text.includes("liquid") || text.includes("churn"),
    roi: text.includes("roi") || text.includes("percentage"),
    budget,
    expensive,
    risky,
    speculative: /speculat|future|volatile/.test(text),
  };
}

function buildFilters(prompt, mode) {
  const flags = classifyPrompt(prompt, mode);
  const budget = parseGp(prompt);
  const minVolumeOverride = parseMinVolume(prompt);
  const minRoiOverride = parseMinRoi(prompt);
  const cashStack = budget && hasCashStackIntent(prompt) ? budget : null;
  const modeSafe = mode === "safe" && !cashStack && !flags.risky;
  const modeBulk = mode === "bulk" && !cashStack && !flags.risky;
  const modeRoi = mode === "roi" && !cashStack && !flags.risky;
  const modeBudget = mode === "budget" && !cashStack;
  const modeCapital = mode === "capital" && !cashStack;
  const modeSpeculative = mode === "speculative";
  let minVolume = 0;
  let maxBuy = null;
  let minBuy = null;

  if (flags.safe || modeSafe) minVolume = 2_500;
  if (flags.bulk || modeBulk) minVolume = Math.max(minVolume, 10_000);
  if (flags.roi || modeRoi) minVolume = Math.max(minVolume, 500);
  if ((flags.budget || modeBudget) && !cashStack) minVolume = Math.max(minVolume, 500);
  if (flags.budget || modeBudget || cashStack) maxBuy = cashStack || budget || 5_000_000;
  if (flags.expensive) {
    minVolume = flags.risky ? Math.max(minVolume, 1) : Math.max(minVolume, 10);
    minBuy = cashStack ? Math.min(20_000_000, Math.max(1, Math.floor(cashStack * 0.2))) : budget || 20_000_000;
  }
  if (modeCapital) {
    minVolume = Math.max(minVolume, 1);
    minBuy = Math.max(minBuy || 0, 10_000_000);
  }
  if (modeSpeculative || flags.speculative) {
    minVolume = Math.max(minVolume, 1);
  }
  if (cashStack) {
    maxBuy = cashStack;
    minVolume = Math.max(minVolume, cashStackMinVolume(cashStack));
    minBuy = Math.max(minBuy || 0, cashStackMinBuy(cashStack) || 0) || null;
  }
  if (minVolumeOverride != null) minVolume = Math.max(minVolume, minVolumeOverride);
  return {
    safe: flags.safe || modeSafe,
    bulk: flags.bulk || modeBulk,
    roi: flags.roi || modeRoi,
    budget: flags.budget || modeBudget,
    expensive: flags.expensive,
    risky: flags.risky,
    highCapital: modeCapital,
    speculative: flags.speculative || modeSpeculative,
    cashStack,
    minVolume,
    maxBuy,
    minBuy,
    minRoi: minRoiOverride != null ? minRoiOverride : modeRoi || flags.roi ? 0.5 : null,
  };
}

function itemCategory(name) {
  const lower = String(name || "").toLowerCase();
  if (/(bolt|arrow|dart|bow|blowpipe|crossbow|ranged|masori|armadyl)/.test(lower)) return "ranged";
  if (/(staff|wand|orb|book|ancestral|virtus|sanguinesti|harmonised|mage|magic)/.test(lower)) return "magic";
  if (/(sword|halberd|mace|whip|bludgeon|rapier|scythe|claw|fang|warhammer|melee)/.test(lower)) return "melee";
  if (/(seed|potion|rune|ore|bar|logs|herb|shark|bone|page|fish|lure|tips)/.test(lower)) return "consumable";
  if (/(helm|body|plate|legs|skirt|tassets|boots|gloves|cape|amulet|ring|bracelet|shield|hood|chaps)/.test(lower)) return "gear";
  return "other";
}

function promptProfile(prompt) {
  const text = String(prompt || "").toLowerCase();
  return {
    ranged: /(range|ranged|ranger|bow|blowpipe|crossbow|dart|bolt|ammo)/.test(text),
    magic: /(magic|mage|ancient|staff|wand|orb|harmonised|sang|ancestral|virtus)/.test(text),
    melee: /(melee|melee gear|sword|scythe|whip|rapier|claw|halberd|mace|fang)/.test(text),
    consumable: /(bulk|stack|consumable|potion|seed|rune|bar|bolt tips|arrow|dart)/.test(text),
    gear: /(gear|armor|armour|wear|equip|helmet|helm|boots|body|legs|shield|amulet|ring|bracelet)/.test(text),
    budget: /(budget|cheap|low budget|small stack|under|below|max|cap|limit)/.test(text),
    expensive: /(big ticket|high tier|high end|high-end|expensive|large bank|big bank|high value)/.test(text),
    risky: /(risky|risk|speculat|gamble|low volume|low-volume|volatile|high margin|big margin)/.test(text),
    roi: /(roi|percentage|percent|return)/.test(text),
    bulk: /(bulk|liquid|churn|volume|fast flip|quick flip)/.test(text),
  };
}

function semanticMultiplier(item, prompt, filters) {
  const category = itemCategory(item.name);
  const profile = promptProfile(prompt);
  const promptText = String(prompt || "").toLowerCase();
  const itemName = String(item.name || "").toLowerCase();
  let multiplier = 1;

  if (profile.bulk && item.volume >= 1_000) multiplier += 0.35;
  if (profile.roi && item.roi >= 0.015) multiplier += 0.25;
  if (profile.budget && item.low <= (filters.maxBuy || 5_000_000)) multiplier += 0.25;
  if (profile.expensive && item.low >= 20_000_000) multiplier += 0.7;
  if (profile.risky && item.profit >= 100_000 && item.volume < 1_000) multiplier += 0.5;
  if (profile.ranged && category === "ranged") multiplier += 0.45;
  if (profile.magic && category === "magic") multiplier += 0.45;
  if (profile.melee && category === "melee") multiplier += 0.45;
  if (profile.consumable && category === "consumable") multiplier += 0.3;
  if (profile.gear && category === "gear") multiplier += 0.25;
  if (containsPhrase(normalizeItemText(promptText), normalizeItemText(itemName))) {
    multiplier += 8;
  }

  const tokens = String(prompt || "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  for (const token of tokens) {
    if (token.length < 4) continue;
    if (itemName.includes(token)) {
      multiplier += 0.12;
    }
  }

  return multiplier;
}

function normalizeItemText(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function geTax(itemName, sellPrice) {
  const price = Number(sellPrice);
  if (!Number.isFinite(price) || price <= 0) return 0;
  if (geTaxExemptItems.has(normalizeItemText(itemName))) return 0;
  return Math.min(Math.floor(price * geTaxRate), geTaxCap);
}

function containsPhrase(haystack, phrase) {
  if (!haystack || !phrase) return false;
  return haystack === phrase || haystack.startsWith(`${phrase} `) || haystack.endsWith(` ${phrase}`) || haystack.includes(` ${phrase} `);
}

function itemNameTokens(name) {
  const stopwords = new Set(["and", "the", "for", "with", "from", "into", "about", "right", "now", "best", "item", "items"]);
  return normalizeItemText(name)
    .split(/\s+/)
    .filter((token) => token.length >= 3 && !stopwords.has(token));
}

function singularizeWord(word) {
  const normalized = normalizeItemText(word);
  if (normalized.endsWith("ies") && normalized.length > 4) return `${normalized.slice(0, -3)}y`;
  if (normalized.endsWith("s") && !normalized.endsWith("ss") && normalized.length > 3) return normalized.slice(0, -1);
  return normalized;
}

function pluralizeLastWord(phrase) {
  const words = normalizeItemText(phrase).split(/\s+/).filter(Boolean);
  if (!words.length) return "";
  const last = words[words.length - 1];
  if (last.endsWith("s")) return words.join(" ");
  if (last.endsWith("y")) {
    words[words.length - 1] = `${last.slice(0, -1)}ies`;
    return words.join(" ");
  }
  words[words.length - 1] = `${last}s`;
  return words.join(" ");
}

const itemAliasOverrides = loadAliasOverrides();

function itemSearchAliases(item) {
  const nameText = normalizeItemText(item.name);
  if (!nameText) return [];

  const aliases = new Set([nameText, pluralizeLastWord(nameText)]);
  const overrideAliases = itemAliasOverrides.get(nameText);
  if (overrideAliases) {
    for (const alias of overrideAliases) aliases.add(normalizeItemText(alias));
  }

  const words = nameText.split(/\s+/).filter(Boolean);
  const last = words[words.length - 1] || "";

  if (nameText.includes(" of ")) {
    const ofMatch = nameText.match(/^(.+?) of (.+)$/);
    if (ofMatch) {
      const subject = ofMatch[1].trim();
      const object = ofMatch[2].trim();
      aliases.add(`${subject} ${object}`.trim());
      aliases.add(`${object} ${subject}`.trim());
      aliases.add(`${subject} of ${object}`.trim());
      aliases.add(`${pluralizeLastWord(subject)} of ${object}`.trim());
    }
  }

  if (last === "bow" && words[0]) {
    aliases.add(`${words[0].charAt(0)}bow`);
  }

  if (words.includes("shadow")) aliases.add("shadow");
  if (words.includes("scythe")) aliases.add("scythe");
  if (words.includes("elysian")) aliases.add("elysian");
  if (words.includes("rancour")) aliases.add("rancour");

  return Array.from(aliases).filter((alias) => alias.length >= 3);
}

function betterCanonicalName(current, candidate) {
  if (!current) return true;
  const currentVariant = /[()]/.test(current);
  const candidateVariant = /[()]/.test(candidate);
  if (currentVariant !== candidateVariant) return currentVariant && !candidateVariant;
  if (candidate.length !== current.length) return candidate.length < current.length;
  return candidate.localeCompare(current) < 0;
}

const shorthandCanonicalLookup = (() => {
  const lookup = new Map();
  for (const [rawName, aliases] of itemAliasOverrides.entries()) {
    const canonical = String(rawName || "").trim();
    if (!canonical) continue;
    const candidates = [canonical, ...(Array.isArray(aliases) ? aliases : [])];
    for (const alias of candidates) {
      const key = normalizeItemText(alias);
      if (!key || key.length < 3) continue;
      const existing = lookup.get(key);
      if (!existing || betterCanonicalName(existing, canonical)) {
        lookup.set(key, canonical);
      }
    }
  }
  return lookup;
})();

const manualShorthandHints = new Map([
  ["ely", "Elysian spirit shield"],
  ["elysian", "Elysian spirit shield"],
  ["ess", "Elysian spirit shield"],
  ["shadow", "Tumeken's shadow"],
  ["tshadow", "Tumeken's shadow"],
  ["t-shadow", "Tumeken's shadow"],
  ["tbow", "Twisted bow"],
  ["bowfa", "Bow of faerdhinen"],
  ["bp", "Toxic blowpipe"],
  ["ranc", "Amulet of rancour"],
  ["rancour", "Amulet of rancour"],
  ["bgs", "Bandos godsword"],
  ["sgs", "Saradomin godsword"],
  ["zgs", "Zaros godsword"],
  ["ags", "Armadyl godsword"],
  ["dhcb", "Dragon hunter crossbow"],
  ["dhl", "Dragon hunter lance"],
  ["zcb", "Zaryte crossbow"],
  ["acb", "Armadyl crossbow"],
  ["vw", "Voidwaker"],
  ["bcp", "Torva platebody"],
  ["torva", "Torva platebody"],
  ["inq", "Inquisitor's armour set"],
  ["sang", "Sanguinesti staff"],
  ["faceguard", "Neitiznot faceguard"],
  ["prim", "Primordial boots"],
  ["peg", "Pegasian boots"],
  ["eternals", "Eternal boots"],
  ["occult", "Occult necklace"],
  ["torture", "Amulet of torture"],
  ["dex", "Dexterous prayer scroll"],
]);

function resolveKnownItemHint(prompt) {
  const promptText = normalizeItemText(prompt);
  if (!promptText) return null;

  const promptTokens = new Set(promptText.split(/\s+/).filter(Boolean));
  let best = null;

  const directTextHints = [
    ["tbow", "Twisted bow"],
    ["shadow", "Tumeken's shadow"],
    ["tshadow", "Tumeken's shadow"],
    ["t-shadow", "Tumeken's shadow"],
    ["elysian", "Elysian spirit shield"],
    ["ely", "Elysian spirit shield"],
    ["ess", "Elysian spirit shield"],
    ["scythe", "Scythe of vitur"],
    ["bowfa", "Bow of faerdhinen"],
    ["bp", "Toxic blowpipe"],
    ["rancour", "Amulet of rancour"],
    ["ranc", "Amulet of rancour"],
  ];

  for (const [needle, canonical] of directTextHints) {
    if (promptText.includes(needle)) {
      return canonical;
    }
  }

  const explicitRegexHints = [
    [/\bely\b|\belysian\b|\bess\b/, "Elysian spirit shield"],
    [/\bshadow\b|\btshadow\b|\bt-shadow\b/, "Tumeken's shadow"],
    [/\btbow\b/, "Twisted bow"],
    [/\bscythe\b/, "Scythe of vitur"],
    [/\bbowfa\b/, "Bow of faerdhinen"],
    [/\bbp\b/, "Toxic blowpipe"],
    [/\branc\b|\brancour\b/, "Amulet of rancour"],
    [/\bbgs\b/, "Bandos godsword"],
    [/\bsgs\b/, "Saradomin godsword"],
    [/\bzgs\b/, "Zaros godsword"],
    [/\bags\b/, "Armadyl godsword"],
  ];

  for (const [pattern, canonical] of explicitRegexHints) {
    if (pattern.test(promptText)) {
      return canonical;
    }
  }

  for (const [alias, canonical] of manualShorthandHints.entries()) {
    const key = normalizeItemText(alias);
    if (!key) continue;
    if (!containsPhrase(promptText, key) && !promptTokens.has(key)) continue;
    const score = key.length * 100 + (/[()]/.test(canonical) ? 0 : 50);
    if (!best || score > best.score) {
      best = { canonical, score };
    }
  }

  for (const [alias, canonical] of shorthandCanonicalLookup.entries()) {
    if (!alias) continue;
    const matched = containsPhrase(promptText, alias) || promptTokens.has(alias);
    if (!matched) continue;

    const score = alias.length * 10 + (/[()]/.test(canonical) ? 0 : 25);
    if (!best || score > best.score || (score === best.score && betterCanonicalName(best.canonical, canonical))) {
      best = { canonical, score };
    }
  }

  return best ? best.canonical : null;
}

function findItemByCanonicalName(items, canonicalName) {
  const target = normalizeItemText(canonicalName);
  if (!target) return null;
  const normalizedItems = items || [];
  const exact = normalizedItems.find((item) => normalizeItemText(item.name) === target);
  if (exact) return exact;
  const targetTokens = target.split(/\s+/).filter(Boolean);
  const partial = normalizedItems
    .map((item) => ({ item, text: normalizeItemText(item.name) }))
    .filter(({ text }) => targetTokens.every((token) => text.includes(token)))
    .sort((a, b) => a.text.length - b.text.length)[0];
  return partial ? partial.item : null;
}

function canonicalizeShorthandPrompt(prompt) {
  const text = String(prompt || "");
  const normalized = normalizeItemText(prompt);
  const hints = [
    [/\btbow\b/, "Twisted bow"],
    [/\bt-shadow\b|\btshadow\b|\bshadow\b/, "Tumeken's shadow"],
    [/\belysian\b|\bely\b|\bess\b/, "Elysian spirit shield"],
    [/\bscythe\b/, "Scythe of vitur"],
    [/\bbowfa\b/, "Bow of faerdhinen"],
    [/\bbp\b/, "Toxic blowpipe"],
    [/\brancour\b|\branc\b/, "Amulet of rancour"],
    [/\bbgs\b/, "Bandos godsword"],
    [/\bsgs\b/, "Saradomin godsword"],
    [/\bzgs\b/, "Zaros godsword"],
    [/\bags\b/, "Armadyl godsword"],
  ];

  for (const [pattern, canonical] of hints) {
    if (pattern.test(normalized)) return `${text} ${canonical}`;
  }

  return text;
}

function resolveMentionedItems(items, prompt) {
  const promptText = normalizeItemText(prompt);
  if (!promptText) return [];

  const promptTokens = new Set(promptText.split(/\s+/).filter(Boolean));
  const directMatches = [];

  for (const item of items) {
    const aliases = itemSearchAliases(item);
    if (!aliases.length) continue;

    const directAlias = aliases.find((alias) => containsPhrase(promptText, alias) || promptTokens.has(alias));
    if (directAlias) {
      directMatches.push({
        item,
        aliasLength: directAlias.length,
        tokenCount: itemNameTokens(item.name).length,
      });
    }
  }

  if (directMatches.length) {
    directMatches.sort((a, b) => {
      if (b.aliasLength !== a.aliasLength) return b.aliasLength - a.aliasLength;
      if (b.tokenCount !== a.tokenCount) return b.tokenCount - a.tokenCount;
      return a.item.name.localeCompare(b.item.name);
    });
    return directMatches.slice(0, 3).map((match) => match.item);
  }

  const matches = [];

  for (const item of items) {
    const nameText = normalizeItemText(item.name);
    const tokens = itemNameTokens(item.name);
    const aliases = itemSearchAliases(item);
    if (!tokens.length) continue;

    let score = 0;
    if (aliases.some((alias) => containsPhrase(promptText, alias))) {
      score += 1000 + tokens.length * 20;
    }
    if (aliases.some((alias) => promptTokens.has(alias))) {
      score += 500;
    }

    let matchedTokens = 0;
    for (const token of tokens) {
      if (promptTokens.has(token) || promptTokens.has(pluralizeLastWord(token)) || promptTokens.has(singularizeWord(token))) {
        matchedTokens += 1;
        score += 40;
      }
    }

    if (matchedTokens >= 2) {
      score += matchedTokens * 80 + tokens.length * 40;
    }

    if ((tokens.length === 1 || aliases.some((alias) => promptTokens.has(alias))) && promptTokens.has(tokens[0])) {
      score += 80;
    }

    if (matchedTokens === tokens.length && tokens.length > 1) {
      score += 200 + tokens.length * 50;
    }

    if (tokens.length > 1 && matchedTokens < 2 && !aliases.some((alias) => promptTokens.has(alias)) && score < 1000) {
      score = 0;
    }

    if (score > 0) {
      matches.push({ item, score, matchedTokens, tokenCount: tokens.length });
    }
  }

  matches.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.matchedTokens !== a.matchedTokens) return b.matchedTokens - a.matchedTokens;
    return b.tokenCount - a.tokenCount;
  });

  const best = matches[0];
  if (!best) return [];

  const threshold = best.score >= 1000 ? 1000 : best.score;
  const bestTokens = new Set(itemNameTokens(best.item.name));
  return matches
    .filter((match) => match.score >= threshold)
    .filter((match) => {
      if (match.item.id === best.item.id) return true;
      const tokens = itemNameTokens(match.item.name);
      if (tokens.length < bestTokens.size && tokens.every((token) => bestTokens.has(token))) {
        return false;
      }
      return true;
    })
    .slice(0, 3)
    .map((match) => match.item);
}

function isShorterSubsetItem(candidate, mentionedItems) {
  const candidateTokens = itemNameTokens(candidate.name);
  if (!candidateTokens.length) return false;

  return mentionedItems.some((mentioned) => {
    if (mentioned.id === candidate.id) return false;
    const mentionedTokens = new Set(itemNameTokens(mentioned.name));
    if (mentionedTokens.size <= candidateTokens.length) return false;
    return candidateTokens.every((token) => mentionedTokens.has(token));
  });
}

function affordableUnits(item, cashStack) {
  if (!cashStack || !item.low || item.low <= 0) return 1;
  const byCash = Math.floor(cashStack / item.low);
  const byLimit = item.limit ? Math.min(byCash, item.limit) : byCash;
  const byVolume = item.volume ? Math.min(byLimit, Math.max(1, Math.floor(item.volume * 0.25))) : byLimit;
  return Math.max(0, byVolume);
}

function budgetProfitPotential(item, cashStack) {
  return Math.max(0, item.profit) * affordableUnits(item, cashStack);
}

function deployedCapital(item, cashStack) {
  if (!cashStack) return 0;
  return affordableUnits(item, cashStack) * item.low;
}

function profitPerLimit(item) {
  if (item.profit <= 0) return 0;
  if (!item.limit) return Math.round(item.profit);
  return Math.round(item.profit * item.limit);
}

function spreadPercent(item) {
  if (!item || !item.low || item.low <= 0) return 0;
  return ((item.high - item.low) / item.low) * 100;
}

function taxMode(item) {
  const tax = geTax(item.name, item.high);
  if (tax === 0) return "Exempt";
  if (tax >= geTaxCap) return "Capped";
  return "Normal 2%";
}

function netSellPrice(item) {
  return Math.round(item.high - geTax(item.name, item.high));
}

function fillSpeedLabel(item) {
  if (item.profit <= 0) return "No flip";
  if (item.volume >= 50_000) return "Very fast";
  if (item.volume >= 5_000) return "Fast";
  if (item.volume >= 500) return "Medium";
  if (item.volume >= 50) return "Slow";
  return "Very slow";
}

function suggestedTestQuantity(item) {
  if (item.profit <= 0) return 0;
  if (item.low >= 100_000_000 || item.volume < 25) return 1;
  const volumeCap = Math.max(1, Math.floor(item.volume * 0.03));
  const limitCap = item.limit ? Math.max(1, Math.floor(item.limit * 0.05)) : volumeCap;
  if (item.low >= 10_000_000) return Math.min(2, volumeCap, limitCap);
  if (item.low >= 1_000_000) return Math.min(5, volumeCap, limitCap);
  if (item.volume >= 100_000) return Math.min(1_000, volumeCap, limitCap);
  if (item.volume >= 10_000) return Math.min(250, volumeCap, limitCap);
  return Math.min(25, volumeCap, limitCap);
}

function suspiciousWarnings(item) {
  const warnings = [];
  const roiPct = item.roi * 100;
  const spreadPct = spreadPercent(item);
  if (item.volume <= 0) warnings.push("no 1h volume");
  else if (item.volume < 5) warnings.push("extremely thin 1h volume");
  else if (item.volume < 100) warnings.push("thin 1h volume");
  if (item.profit <= 0) warnings.push("negative after GE tax");
  if (spreadPct >= 500) warnings.push("extreme spread likely stale or manipulated");
  if (roiPct >= 100 && item.volume < 1_000) warnings.push("very high ROI may be stale");
  if (spreadPct >= 20 && item.volume < 250) warnings.push("wide spread with weak volume");
  if (item.low >= 100_000_000 && item.volume < 25) warnings.push("high-value item with slow fills");
  if (item.low >= 10_000_000 && spreadPct >= 5 && item.volume < 50) warnings.push("big-ticket spread may not fill cleanly");
  if (item.low <= 5 && item.high >= 1_000) warnings.push("suspicious low-price spread");
  if (item.history && item.history.fiveMinute && item.history.fiveMinute.volume <= 0 && item.volume < 500) {
    warnings.push("no recent 5m volume confirmation");
  }
  if (item.history && Number.isFinite(item.history.change5mPct) && Math.abs(item.history.change5mPct) >= 3) {
    warnings.push(`${item.history.change5mPct > 0 ? "up" : "down"} ${Math.abs(item.history.change5mPct).toFixed(1)}% vs 5m average`);
  }
  if (item.history && Number.isFinite(item.history.change24hPct) && Math.abs(item.history.change24hPct) >= 8) {
    warnings.push(`${item.history.change24hPct > 0 ? "up" : "down"} ${Math.abs(item.history.change24hPct).toFixed(1)}% vs 24h average`);
  }
  if (!item.limit) warnings.push("unknown GE limit");
  return warnings;
}

function isSeverelySuspicious(item) {
  if (item.volume <= 0) return true;
  if (item.low <= 5 && item.high >= 1_000) return true;
  if (item.profit <= 0 && item.volume < 100) return true;
  if (spreadPercent(item) >= 500) return true;
  if (spreadPercent(item) >= 50 && item.volume < 100) return true;
  return item.roi >= 10 && item.volume < 25;
}

function confidenceProfile(item) {
  let score = 100;
  const warnings = suspiciousWarnings(item);
  const spreadPct = spreadPercent(item);

  if (item.profit <= 0) score -= 60;
  if (item.volume <= 0) score -= 55;
  else if (item.volume < 5) score -= 45;
  else if (item.volume < 25) score -= 35;
  else if (item.volume < 100) score -= 25;
  else if (item.volume < 500) score -= 14;
  else if (item.volume >= 5_000) score += 8;
  else if (item.volume >= 50_000) score += 12;

  if (item.low >= 100_000_000 && item.volume < 25) score -= 22;
  if (item.low >= 10_000_000 && item.volume < 50) score -= 12;
  if (spreadPct >= 500) score -= 60;
  if (spreadPct >= 20 && item.volume < 250) score -= 22;
  else if (spreadPct >= 10 && item.volume < 500) score -= 12;
  if (item.roi >= 1 && item.volume < 1_000) score -= 20;
  if (item.history && Number.isFinite(item.history.change5mPct) && Math.abs(item.history.change5mPct) >= 3) score -= 8;
  if (item.history && Number.isFinite(item.history.change24hPct) && Math.abs(item.history.change24hPct) >= 8) score -= 10;
  if (warnings.includes("no recent 5m volume confirmation")) score -= 8;

  score = Math.max(0, Math.min(100, Math.round(score)));
  let label = "High confidence";
  if (score < 40) label = "Low confidence";
  else if (score < 70) label = "Medium confidence";

  return {
    label,
    score,
    fillSpeed: fillSpeedLabel(item),
    testQuantity: suggestedTestQuantity(item),
    spreadPct: Number(spreadPct.toFixed(2)),
    netSell: netSellPrice(item),
    taxMode: taxMode(item),
  };
}

function riskLabel(item) {
  if (item.profit <= 0) return "Avoid";
  if (isSeverelySuspicious(item)) return "Avoid";
  if (confidenceProfile(item).score < 35) return "Very risky";
  if (item.volume < 25) return "Very risky";
  if (item.volume < 250) return "Risky";
  if (item.volume < 1_000 || item.roi >= 0.15) return "Medium risk";
  return "Safer";
}

function flipType(item, filters) {
  if ((filters && filters.highCapital) || item.low >= 10_000_000) return "High capital";
  if (item.volume >= 100_000) return "Bulk churn";
  if (item.roi >= 0.05) return "High ROI";
  if (item.low <= 5_000_000) return "Low budget";
  return "Safe";
}

function whyChosen(item, filters) {
  const parts = [];
  const confidence = confidenceProfile(item);
  parts.push(`${riskLabel(item)} ${flipType(item, filters).toLowerCase()} flip`);
  parts.push(`${confidence.label.toLowerCase()}`);
  parts.push(`${formatNumber(item.profit)} gp/item after tax`);
  parts.push(`${(item.roi * 100).toFixed(2)}% ROI`);
  parts.push(`${formatNumber(item.volume)} vol/h`);
  parts.push(`${formatNumber(profitPerLimit(item))} gp per 4h limit`);
  if (filters && filters.cashStack) {
    parts.push(`${formatNumber(deployedCapital(item, filters.cashStack))} gp deployable from stack`);
  }
  const warnings = suspiciousWarnings(item).filter((warning) => warning !== "unknown GE limit");
  if (warnings.length) parts.push(`warning: ${warnings[0]}`);
  return parts.join(", ");
}

function scoreItem(item, filters, prompt) {
  const volumeBoost = Math.log10(item.volume + 10);
  const profitBoost = Math.max(item.profit, 0);
  const roiBoost = item.roi * 100;
  const confidence = confidenceProfile(item);
  const confidenceFactor = Math.max(0.25, confidence.score / 100);
  const liquidityPenalty = item.volume < filters.minVolume ? 0.6 : 1;
  const stackPotential = budgetProfitPotential(item, filters.cashStack);
  const deploymentBoost = deployedCapital(item, filters.cashStack) * 0.003;
  const budgetStack = filters.cashStack || (filters.budget ? filters.maxBuy : null);
  const budgetPotential = budgetProfitPotential(item, budgetStack);
  const safePotential = budgetProfitPotential(item, 10_000_000);

  let score;
  if (filters.risky && filters.expensive) score = profitBoost * 2.2 + roiBoost * 450 + volumeBoost * 90;
  else if (filters.risky) score = profitBoost * 1.6 + roiBoost * 650 + volumeBoost * 120;
  else if (filters.speculative) score = profitBoost * 1.1 + roiBoost * 280 + volumeBoost * 110;
  else if (filters.highCapital) score = profitBoost * 2 + volumeBoost * 160 + roiBoost * 180;
  else if (filters.bulk) score = profitBoost * volumeBoost * 0.7 + item.volume * 12;
  else if (filters.roi) score = roiBoost * 1000 + volumeBoost * 150 + profitBoost * 0.03;
  else if (filters.cashStack) score = stackPotential * 1.8 + deploymentBoost + profitBoost * 1.1 + roiBoost * 250 + volumeBoost * 120;
  else if (filters.budget) score = budgetPotential * 1.5 + profitBoost * 0.8 + volumeBoost * 220 + Math.min(roiBoost, 15) * 180;
  else if (filters.expensive) score = profitBoost * 1.3 + volumeBoost * 180;
  else if (filters.safe) score = safePotential * 1.1 + profitBoost * 0.8 + volumeBoost * 260 + Math.min(item.volume, 25_000) * 0.08 + Math.min(roiBoost, 10) * 160;
  else score = profitBoost * 0.9 + volumeBoost * 220;

  if (filters.safe || filters.bulk) score *= 0.55 + confidenceFactor;
  if (filters.roi && confidence.score < 40) score *= 0.45;
  if (filters.cashStack && deployedCapital(item, filters.cashStack) < filters.cashStack * 0.02) score *= 0.65;
  if (confidence.label === "Low confidence" && !filters.risky && !filters.speculative) score *= 0.45;

  return score * liquidityPenalty * semanticMultiplier(item, prompt, filters);
}

function describeItem(item, filters) {
  const reasons = [];
  if (item.profit <= 0) {
    return "Why it is risky: the current tax-adjusted margin is negative, so this is not a clean flip right now.";
  }

  if (item.volume >= 10_000) reasons.push("very deep 1h volume");
  else if (item.volume >= 1_000) reasons.push("solid hourly turnover");
  else reasons.push("limited but usable liquidity");

  if (item.roi >= 0.02) reasons.push("strong ROI for the GE");
  else if (item.roi >= 0.01) reasons.push("clean margin after tax");
  else reasons.push("thin edge, but still positive after tax");

  if (item.profit >= 1_000_000) reasons.push("big per-item gp");
  else if (item.profit >= 100_000) reasons.push("respectable per-item gp");
  else reasons.push("best suited to bulk churn");

  if (filters.maxBuy && item.low <= filters.maxBuy) reasons.push("fits your budget");
  if (filters.cashStack) {
    const units = affordableUnits(item, filters.cashStack);
    const potential = budgetProfitPotential(item, filters.cashStack);
    if (units > 0) reasons.push(`about ${formatNumber(potential)} gp potential if ${formatNumber(units)} buy`);
  }
  if (filters.minBuy && item.low >= filters.minBuy) reasons.push("high-end buy-in");
  if (filters.risky) reasons.push("higher-risk low-volume merch");
  reasons.push(`${riskLabel(item)} risk label`);
  reasons.push(`${formatNumber(profitPerLimit(item))} gp per 4h limit`);
  const warnings = suspiciousWarnings(item).filter((warning) => warning !== "unknown GE limit");
  if (warnings.length) reasons.push(`warning: ${warnings[0]}`);

  return `Why it is good: ${reasons.join(", ")}.`;
}

function analyzeItem(item, filters) {
  return {
    ...item,
    reason: item.reason || describeItem(item, filters || {}),
    analysis: item.analysis || {
      risk: riskLabel(item),
      flipType: flipType(item, filters || {}),
      warnings: suspiciousWarnings(item),
      profitPerLimit: profitPerLimit(item),
      whyChosen: whyChosen(item, filters || {}),
    },
  };
}

function historyPoint(historyData, sid) {
  const entry = historyData && (historyData.data || historyData)[sid];
  if (!entry) return null;
  const high = Number(entry.avgHighPrice || entry.high || 0);
  const low = Number(entry.avgLowPrice || entry.low || 0);
  const highVolume = Number(entry.highPriceVolume || 0);
  const lowVolume = Number(entry.lowPriceVolume || 0);
  const average = high > 0 && low > 0 ? (high + low) / 2 : high || low || null;
  return {
    high: high || null,
    low: low || null,
    average,
    volume: highVolume + lowVolume,
  };
}

function pctChange(current, previous) {
  if (!Number.isFinite(current) || !Number.isFinite(previous) || previous <= 0) return null;
  return ((current - previous) / previous) * 100;
}

function buildMarketItems(mapping, latest, volume, fiveMinute, day) {
  const mappingById = new Map();
  for (const entry of mapping) {
    mappingById.set(Number(entry.id), entry);
  }

  const latestData = latest.data || latest;
  const volumeData = volume.data || volume;
  const items = [];

  for (const [sid, entry] of Object.entries(latestData)) {
    const mappingEntry = mappingById.get(Number(sid));
    if (!mappingEntry) continue;
    if (entry.high == null || entry.low == null || entry.low <= 0) continue;

    const tax = geTax(mappingEntry.name, entry.high);
    const profit = entry.high - tax - entry.low;

    const volEntry = volumeData[sid] || {};
    const traded = (volEntry.highPriceVolume || 0) + (volEntry.lowPriceVolume || 0);
    const currentAverage = (entry.high + entry.low) / 2;
    const fiveMinutePoint = historyPoint(fiveMinute, sid);
    const dayPoint = historyPoint(day, sid);

    items.push({
      id: Number(mappingEntry.id),
      name: mappingEntry.name,
      icon: mappingEntry.icon || "",
      limit: mappingEntry.limit == null ? null : mappingEntry.limit,
      high: entry.high,
      low: entry.low,
      tax,
      profit,
      roi: profit / entry.low,
      volume: traded,
      history: {
        fiveMinute: fiveMinutePoint,
        day: dayPoint,
        change5mPct: fiveMinutePoint ? pctChange(currentAverage, fiveMinutePoint.average) : null,
        change24hPct: dayPoint ? pctChange(currentAverage, dayPoint.average) : null,
      },
    });
  }

  return items;
}

async function loadMarketData(force) {
  const now = Date.now();
  if (!force && marketCache && now - marketCache.fetchedAt < marketTtlMs) {
    return marketCache;
  }
  if (marketPromise) {
    return marketPromise;
  }

  marketPromise = Promise.all([
    requestJson(apiTargets["/api/mapping"]),
    requestJson(apiTargets["/api/latest"]),
    requestJson(apiTargets["/api/1h"]),
    requestJson(apiTargets["/api/5m"]).catch(() => ({})),
    requestJson(apiTargets["/api/24h"]).catch(() => ({})),
  ])
    .then(async ([mapping, latest, volume, fiveMinute, day]) => {
      const items = buildMarketItems(mapping, latest, volume, fiveMinute, day);
      const latestTs = latest.timestamp || null;
      const volumeTs = volume.timestamp || null;
      marketCache = {
        fetchedAt: Date.now(),
        timestamp: latestTs || volumeTs,
        items,
        articles: [],
      };
      return marketCache;
    })
    .finally(() => {
      marketPromise = null;
    });

  return marketPromise;
}

function rankItems(items, prompt, mode, limit) {
  const filters = buildFilters(prompt, mode);
  const mentionedItems = resolveMentionedItems(items, prompt);
  const exactSet = new Set(mentionedItems.map((item) => item.id));

  const ranked = items
    .filter((item) => item.profit > 0 || exactSet.has(item.id))
    .filter((item) => exactSet.has(item.id) || !isSeverelySuspicious(item))
    .filter((item) => item.volume >= filters.minVolume || exactSet.has(item.id))
    .filter((item) => (filters.minRoi != null ? item.roi * 100 >= filters.minRoi || exactSet.has(item.id) : true))
    .filter((item) => (filters.maxBuy ? item.low <= filters.maxBuy : true))
    .filter((item) => (filters.minBuy ? item.low >= filters.minBuy : true))
    .map((item) => ({
      ...analyzeItem(item, filters),
      score: scoreItem(item, filters, prompt),
    }))
    .sort((a, b) => b.score - a.score);

  const rankedById = new Map(ranked.map((item) => [item.id, item]));
  const exactMatches = mentionedItems
    .map((item) => rankedById.get(item.id))
    .filter(Boolean);
  const exactIds = new Set(exactMatches.map((item) => item.id));
  const prioritized = [
    ...exactMatches,
    ...ranked.filter((item) => !exactIds.has(item.id) && !isShorterSubsetItem(item, exactMatches)),
  ];

  return {
    filters,
    ranked: typeof limit === "number" ? prioritized.slice(0, limit) : prioritized,
  };
}

function summarizeMarket(items, recommendations) {
  const profitable = items.filter((item) => item.profit > 0);
  const bestMargin = profitable.slice().sort((a, b) => b.profit - a.profit)[0] || null;
  const bestVolume = profitable.slice().sort((a, b) => b.volume - a.volume)[0] || null;

  return {
    totalProfitableItems: profitable.length,
    topPick: recommendations[0] ? recommendations[0].name : null,
    bestMargin: bestMargin
      ? {
          name: bestMargin.name,
          profit: Math.round(bestMargin.profit),
          roi: Number((bestMargin.roi * 100).toFixed(2)),
          volume: bestMargin.volume,
        }
      : null,
    bestVolume: bestVolume
      ? {
          name: bestVolume.name,
          profit: Math.round(bestVolume.profit),
          roi: Number((bestVolume.roi * 100).toFixed(2)),
          volume: bestVolume.volume,
        }
      : null,
  };
}

function serializeRecommendation(item) {
  const analysis = item.analysis || {
    risk: riskLabel(item),
    flipType: flipType(item, null),
    warnings: suspiciousWarnings(item),
    profitPerLimit: profitPerLimit(item),
    whyChosen: whyChosen(item, null),
  };
  const confidence = confidenceProfile(item);
  return {
    id: item.id,
    name: item.name,
    icon: item.icon,
    limit: item.limit,
    high: item.high,
    low: item.low,
    tax: geTax(item.name, item.high),
    taxMode: confidence.taxMode,
    netSell: confidence.netSell,
    profit: Math.round(item.profit),
    roi: Number((item.roi * 100).toFixed(2)),
    roiPct: Number((item.roi * 100).toFixed(2)),
    volume: item.volume,
    history: item.history || null,
    reason: item.reason,
    risk: analysis.risk,
    confidence: confidence.label,
    confidenceScore: confidence.score,
    fillSpeed: confidence.fillSpeed,
    testQuantity: confidence.testQuantity,
    spreadPct: confidence.spreadPct,
    flipType: analysis.flipType,
    warnings: analysis.warnings,
    profitPerLimit: analysis.profitPerLimit,
    whyChosen: analysis.whyChosen,
    verdict: itemVerdictTier(item),
  };
}

function formatNumber(value) {
  return Math.round(value).toLocaleString("en-GB");
}

function roiPercent(item) {
  const serializedRoi = Number(item && item.roiPct);
  if (Number.isFinite(serializedRoi)) return serializedRoi;

  const profit = Number(item && item.profit);
  const low = Number(item && item.low);
  if (Number.isFinite(profit) && Number.isFinite(low) && low > 0) {
    return (profit / low) * 100;
  }
  const value = Number(item && item.roi);
  if (!Number.isFinite(value)) return 0;
  return Math.abs(value) > 1 ? value : value * 100;
}

function formatItemLine(item) {
  const limitProfit = item.profitPerLimit || profitPerLimit(item);
  const risk = item.risk || riskLabel(item);
  const confidence = item.confidence || confidenceProfile(item).label;
  return `${item.name}: buy ${formatNumber(item.low)} gp, sell ${formatNumber(item.high)} gp, profit ${formatNumber(item.profit)} gp/item after tax, ROI ${roiPercent(item).toFixed(2)}%, ${formatNumber(item.volume)} vol/h, ${formatNumber(limitProfit)} gp/limit, ${risk}, ${confidence}.`;
}

function itemFlipVerdict(item) {
  const confidence = confidenceProfile(item);
  if (item.profit <= 0) return "avoid for now; the GE tax wipes out the spread";
  if (confidence.score < 35) return "avoid full-size offers; the spread looks low-confidence";
  if (item.low >= 100_000_000 && item.volume < 25 && item.roi < 0.01) return "test 1 first; high-value gear can fill slowly and the ROI is thin";
  if (item.low >= 100_000_000 && item.volume < 25) return "test 1 first; the margin is high-capital but liquidity is slow";
  if (item.volume < 5) return "very risky; the margin is real but liquidity is extremely thin";
  if (item.volume < 100) return "risky; use conservative offers and expect slow fills";
  if (roiPercent(item) >= 2 && item.volume >= 250) return "strong candidate; good ROI with usable liquidity";
  if (item.volume >= 5_000 && item.profit > 0) return "safe churn candidate; low edge but fast turnover";
  return "usable flip; test the spread before committing a full buy limit";
}

function itemVerdictTier(item) {
  const confidence = confidenceProfile(item);
  if (item.profit <= 0) return "Avoid for now";
  if (confidence.score < 35) return "Low confidence";
  if (item.volume < 5) return "Too thin";
  if (item.low >= 100_000_000 || item.volume < 250) return "Test 1 first";
  if (roiPercent(item) >= 1 && item.volume >= 1_000) return "Flip now";
  return "Test small";
}

function historyLine(item) {
  const parts = [];
  if (item.history && Number.isFinite(item.history.change5mPct)) {
    parts.push(`${item.history.change5mPct >= 0 ? "+" : ""}${item.history.change5mPct.toFixed(2)}% vs 5m avg`);
  }
  if (item.history && Number.isFinite(item.history.change24hPct)) {
    parts.push(`${item.history.change24hPct >= 0 ? "+" : ""}${item.history.change24hPct.toFixed(2)}% vs 24h avg`);
  }
  return parts.length ? `- History read: ${parts.join(", ")}.` : "";
}

function warningLine(item) {
  const warnings = item.warnings || suspiciousWarnings(item);
  return warnings && warnings.length ? `- Warning: ${warnings.slice(0, 3).join(", ")}.` : "";
}

function parseQuestionIntent(prompt) {
  const text = String(prompt || "").toLowerCase();
  return {
    tax: /(tax|ge tax|1%|one percent)/.test(text),
    roi: /\broi\b|return on investment|percentage|percent/.test(text),
    margin: /margin|spread|profit/.test(text),
    volume: /volume|liquid|liquidity|turnover|traded|sell fast|buy fast/.test(text),
    limit: /limit|buy limit|ge limit|four hour|4 hour|4h/.test(text),
    strategy: /how|teach|explain|what is|what are|tips|strategy|method|beginner|start|learn/.test(text),
    liveRequest: /what should i|should i flip|should i merch|best item|best items|best flip|best flips|give me|recommend|find me|show me|what to merch|should merch|flip with|merch with|is it worth|worth flipping|worth merching/.test(text),
    compare: /compare|better|versus|\bvs\b|which one/.test(text),
    directAdvice: /should i|worth|good flip|bad flip|check|opinion|thoughts|would you|do i buy|buy now|sell now/.test(text),
  };
}

function hasWatchlistIntent(prompt) {
  return /\bwatchlist\b|tracked items|watch list/.test(String(prompt || "").toLowerCase());
}

function resolveWatchlistItems(prompt, marketItems, rankedItems, filters) {
  const text = String(prompt || "");
  const listText = text.replace(/.*?\b(?:watchlist|watch list|tracked items)\b[:\s-]*/i, "");
  const chunks = listText
    .split(/,|\n|;/)
    .map((chunk) => chunk.trim())
    .filter(Boolean);
  const candidates = chunks.length ? chunks : [text];
  const byId = new Map();

  for (const chunk of candidates) {
    const focus = resolveChatFocus(canonicalizeShorthandPrompt(chunk), [], marketItems);
    const item = focus.item || resolveMentionedItems(marketItems, chunk)[0];
    if (!item || byId.has(item.id)) continue;
    const rankedItem = rankedItems.find((entry) => entry.id === item.id);
    byId.set(
      item.id,
      rankedItem || analyzeItem(item, filters)
    );
  }

  return Array.from(byId.values());
}

function buildWatchlistReply(items) {
  if (!items.length) {
    return "- I could not match any watchlist items in the live GE feed.";
  }
  const lines = ["- Watchlist read from the current GE snapshot:"];
  for (const item of items.slice(0, 8)) {
    lines.push(`- ${formatItemLine(item)} Verdict: ${itemVerdictTier(item)} - ${itemFlipVerdict(item)}.`);
  }
  return lines.join("\n");
}

function isFollowUpPrompt(prompt) {
  const text = normalizeItemText(prompt);
  return /^(what about|how about|and what about|what about it|how about it|what about that|how about that|and it|and that|what of it|what of that)/.test(text);
}

function extractConversationFocus(history, marketItems) {
  if (!Array.isArray(history) || !history.length) return null;
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const entry = history[index];
    if (!entry || typeof entry.content !== "string") continue;
    const mentioned = resolveMentionedItems(marketItems || [], entry.content);
    if (mentioned[0]) return mentioned[0];
  }
  return null;
}

function extractConversationItems(history, marketItems, limit) {
  const byId = new Map();
  if (!Array.isArray(history)) return [];
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const entry = history[index];
    if (!entry || entry.role !== "user" || typeof entry.content !== "string") continue;
    const focus = resolveChatFocus(canonicalizeShorthandPrompt(entry.content), [], marketItems);
    const items = focus.item ? [focus.item] : resolveMentionedItems(marketItems || [], entry.content).slice(0, 1);
    for (const item of items) {
      if (!byId.has(item.id)) byId.set(item.id, item);
      if (byId.size >= limit) return Array.from(byId.values());
    }
  }
  return Array.from(byId.values());
}

function comparisonItems(prompt, history, marketItems) {
  const byId = new Map();
  for (const item of resolveMentionedItems(marketItems || [], prompt)) {
    if (!byId.has(item.id)) byId.set(item.id, item);
  }
  for (const item of extractConversationItems(history, marketItems, 4)) {
    if (!byId.has(item.id)) byId.set(item.id, item);
    if (byId.size >= 4) break;
  }
  return Array.from(byId.values()).slice(0, 4);
}

function resolveChatFocus(prompt, history, marketItems) {
  const hintedName = resolveKnownItemHint(prompt);
  if (hintedName) {
    const hintedItem = findItemByCanonicalName(marketItems || [], hintedName);
    if (hintedItem) {
      return {
        item: hintedItem,
        source: "alias",
      };
    }
    return {
      item: null,
      source: "alias-only",
      aliasName: hintedName,
    };
  }

  const direct = resolveMentionedItems(marketItems || [], prompt);
  if (direct[0]) {
    return {
      item: direct[0],
      source: "direct",
    };
  }

  const prior = extractConversationFocus(history, marketItems);
  if (prior && isFollowUpPrompt(prompt)) {
    return {
      item: prior,
      source: "followup",
    };
  }

  return {
    item: null,
    source: null,
  };
}

function extractFocusItem(prompt, recommendations, history, marketItems) {
  const direct = resolveMentionedItems(recommendations, prompt);
  if (direct[0]) return direct[0];
  const context = resolveChatFocus(prompt, history, marketItems || recommendations);
  return context.item;
}

function buildKnowledgeReply(prompt, recommendations, marketSummary, marketItems, history) {
  const intent = parseQuestionIntent(prompt);
  const focus = resolveChatFocus(prompt, history, marketItems);
  const mentionedItems = resolveMentionedItems(marketItems || [], prompt).slice(0, 3);
  const compareItems = comparisonItems(prompt, history, marketItems);
  const lines = [];

  if (compareItems.length >= 2 && intent.compare) {
    lines.push("- Comparison from the live GE snapshot:");
    for (const item of compareItems) {
      const confidence = confidenceProfile(item);
      lines.push(`- ${formatItemLine(item)} Fill: ${confidence.fillSpeed}. Verdict: ${itemFlipVerdict(item)}.`);
    }
    const best = compareItems.slice().sort((a, b) => {
      if ((b.profit > 0) !== (a.profit > 0)) return b.profit - a.profit;
      return confidenceProfile(b).score + b.profit * Math.log10(b.volume + 10) - (confidenceProfile(a).score + a.profit * Math.log10(a.volume + 10));
    })[0];
    lines.push(`- Pick: ${best.name}, because it has the best tax-adjusted profit/liquidity balance from those items.`);
    return lines.join("\n");
  }

  if (focus.item) {
    const item = focus.item;
    const confidence = confidenceProfile(item);
    lines.push(`- ${formatItemLine(item)}`);
    lines.push(`- Verdict: ${itemVerdictTier(item)} - ${itemFlipVerdict(item)}.`);
    lines.push(`- Confidence: ${confidence.label} (${confidence.score}/100), fill speed ${confidence.fillSpeed}, test offer ${formatNumber(confidence.testQuantity)} first.`);
    lines.push(`- Tax read: ${formatNumber(geTax(item.name, item.high))} gp (${confidence.taxMode}); net sell price ${formatNumber(confidence.netSell)} gp.`);
    const trend = historyLine(item);
    if (trend) lines.push(trend);
    const warning = warningLine(item);
    if (warning) lines.push(warning);
    if (intent.limit) lines.push(`- GE limit: ${item.limit ? formatNumber(item.limit) : "unknown from the mapping feed"}.`);
    if (intent.volume) lines.push(`- Volume read: ${formatNumber(item.volume)} traded in the last hour; higher volume means safer fills, lower volume means wider but slower merch.`);
    if (intent.tax) lines.push("- Tax read: profit already includes the current GE tax using High Price - tax - Low Price.");
    if (focus.source === "followup") lines.push("- Follow-up read: I carried forward the last item you were discussing.");
    return lines.join("\n");
  }

  if (focus.source === "alias-only" && focus.aliasName) {
    lines.push(`- You mean ${focus.aliasName}.`);
    lines.push("- I do not see a live GE record for that exact shorthand in the current snapshot.");
    lines.push("- Try the full item name or ask again after the next price refresh.");
    return lines.join("\n");
  }

  if (intent.tax) {
    lines.push("- GE tax is currently 2% of the sell price, rounded down and capped at 5,000,000 gp per item, with exempt items showing 0 gp tax.");
    lines.push("- Example: buy 10,000 gp and sell 10,500 gp gives 10,500 - 210 - 10,000 = 290 gp profit.");
    lines.push("- Thin margins can look profitable before tax but become dead flips after tax.");
  }

  if (intent.roi) {
    lines.push("- ROI means profit divided by buy price. A 500 gp profit on a 10,000 gp buy is 5.00% ROI.");
    lines.push("- High ROI is not automatically safe; low volume can trap your cash in slow offers.");
  }

  if (intent.volume) {
    lines.push("- Hourly volume is the liquidity check. High volume is safer for fast buy/sell fills; low volume can have fake-looking margins.");
    lines.push("- For safe flips, prefer 1,000+ vol/h. For risky high-end merch, low volume can be acceptable only with small quantities and patient offers.");
  }

  if (intent.limit) {
    lines.push("- GE limit is how many of that item you can buy per 4 hours. Profit per limit is roughly profit/item multiplied by the item limit.");
    lines.push("- Unknown limits in the feed should be treated cautiously; test small before scaling.");
  }

  if (intent.strategy || !lines.length) {
    lines.push("- Practical merch method: check tax-adjusted spread, check 1h volume, test 1 item or a small stack, then scale only if the offer fills quickly.");
    lines.push("- Safe flips: prioritize volume and modest profit. Risky flips: prioritize high per-item margin but expect slow fills and price swings.");
    lines.push("- Do not chase a listed margin blindly; stale low-volume prices can be bait.");
  }

  if (recommendations.length) {
    lines.push(`- Current live read: ${formatItemLine(recommendations[0])}`);
  } else if (marketSummary && marketSummary.topPick) {
    lines.push(`- Current live read: top pick is ${marketSummary.topPick}.`);
  }

  return lines.join("\n");
}

function stackAdviceLine(item, cashStack) {
  if (!cashStack) return `- ${formatItemLine(item)}`;
  const units = affordableUnits(item, cashStack);
  const potential = budgetProfitPotential(item, cashStack);
  const confidence = confidenceProfile(item);
  return `- ${formatItemLine(item)} Approx buy qty with stack: ${formatNumber(units)}; test ${formatNumber(confidence.testQuantity)} first; approx stack profit if filled: ${formatNumber(potential)} gp.`;
}

function bucketPick(items, budget, predicate, sortFn) {
  return items
    .filter((item) => item.profit > 0)
    .filter((item) => item.low <= budget)
    .filter((item) => !isSeverelySuspicious(item))
    .filter(predicate)
    .sort(sortFn)
    .slice(0, 2)
    .map((item) => {
      const confidence = confidenceProfile(item);
      return {
        name: item.name,
        buy: item.low,
        sell: item.high,
        profit: Math.round(item.profit),
        roi: Number((item.roi * 100).toFixed(2)),
        volume: item.volume,
        risk: riskLabel(item),
        confidence: confidence.label,
        fillSpeed: confidence.fillSpeed,
        profitPerLimit: profitPerLimit(item),
      };
    });
}

function buildAllocationPlan(items, cashStack) {
  if (!cashStack || cashStack < 100_000) return [];
  const largeStack = cashStack >= 100_000_000;
  const hugeStack = cashStack >= 1_000_000_000;
  const buckets = [
    {
      label: "Safe/liquid core",
      ratio: hugeStack ? 0.25 : largeStack ? 0.35 : 0.45,
      note: "stable turnover so the stack does not get stuck",
      predicate: (item) => item.volume >= 1_000 && item.low <= Math.max(5_000_000, cashStack * 0.25),
      sortFn: (a, b) => budgetProfitPotential(b, cashStack * 0.35) - budgetProfitPotential(a, cashStack * 0.35),
    },
    {
      label: "Bulk churn",
      ratio: hugeStack ? 0.2 : largeStack ? 0.25 : 0.35,
      note: "fast GE cycling with lower per-item edge",
      predicate: (item) => item.volume >= 10_000,
      sortFn: (a, b) => b.volume * Math.max(1, b.profit) - a.volume * Math.max(1, a.profit),
    },
    {
      label: "High-capital flips",
      ratio: hugeStack ? 0.4 : largeStack ? 0.25 : 0.1,
      note: "larger buy-in items that can use meaningful capital",
      predicate: (item) => item.low >= Math.max(250_000, cashStack * 0.03) && item.volume >= (hugeStack ? 1 : 5),
      sortFn: (a, b) => budgetProfitPotential(b, cashStack) + b.low * geTaxRate - (budgetProfitPotential(a, cashStack) + a.low * geTaxRate),
    },
    {
      label: "Update watch",
      ratio: hugeStack ? 0.15 : largeStack ? 0.15 : 0.1,
      note: "smaller size because this tier is more volatile",
      predicate: (item) => item.volume < 5_000 && item.roi >= 0.03,
      sortFn: (a, b) => budgetProfitPotential(b, cashStack * 0.15) - budgetProfitPotential(a, cashStack * 0.15),
    },
  ];

  return buckets
    .map((bucket) => {
      const budget = Math.max(1, Math.floor(cashStack * bucket.ratio));
      return {
        label: bucket.label,
        budget,
        ratio: Number((bucket.ratio * 100).toFixed(0)),
        note: bucket.note,
        picks: bucketPick(items, budget, bucket.predicate, bucket.sortFn),
      };
    })
    .filter((bucket) => bucket.picks.length);
}

function allocationLines(allocation) {
  if (!allocation || !allocation.length) return [];
  const lines = ["- Suggested stack split:"];
  for (const bucket of allocation) {
    const picks = bucket.picks.map((item) => item.name).join(", ");
    lines.push(`- ${bucket.label}: ${bucket.ratio}% / ${formatNumber(bucket.budget)} gp. ${bucket.note}. Watch: ${picks}.`);
  }
  return lines;
}

function buildLiveRecommendationReply(prompt, recommendations, allocation) {
  const cashStack = hasCashStackIntent(prompt) ? parseGp(prompt) : null;
  const lines = [];
  if (cashStack) {
    lines.push(`- With a ${formatNumber(cashStack)} gp cash stack, I would test these live flips first:`);
  } else {
    lines.push("- Best live flips from the current GE snapshot:");
  }

  for (const item of recommendations.slice(0, 5)) {
    lines.push(stackAdviceLine(item, cashStack));
  }

  lines.push(...allocationLines(allocation));

  if (cashStack) {
    lines.push("- Start with a small test offer before using the full stack; the stack profit assumes the listed spread and liquidity hold.");
  }
  return lines.join("\n");
}

function fallbackReply(prompt, recommendations, marketSummary, marketItems, allocation, history) {
  const intent = parseQuestionIntent(prompt);
  const focus = resolveChatFocus(prompt, history, marketItems);
  const mentionedItems = resolveMentionedItems(marketItems || [], prompt);
  const cashStack = hasCashStackIntent(prompt) ? parseGp(prompt) : null;
  if ((intent.liveRequest || cashStack) && !mentionedItems.length && recommendations.length) {
    return buildLiveRecommendationReply(prompt, recommendations, allocation);
  }

  const shouldAnswerAsQuestion =
    mentionedItems.length > 0 ||
    intent.tax ||
    intent.roi ||
    intent.margin ||
    intent.volume ||
    intent.limit ||
    (intent.strategy && !cashStack) ||
    intent.compare ||
    intent.directAdvice;

  if (shouldAnswerAsQuestion || focus.item) {
    return buildKnowledgeReply(prompt, recommendations, marketSummary, marketItems, history);
  }

  if (!recommendations.length) {
    return [
      "- No clean flip found for that brief right now.",
      "- Try widening the budget or lowering the volume threshold.",
    ].join("\n");
  }

  const focusItem = extractFocusItem(prompt, recommendations, history, marketItems);
  const lines = [];
  if (focusItem) {
    lines.push(`- You asked about ${focusItem.name}.`);
    lines.push(`- ${formatItemLine(focusItem)}`);
  }
  lines.push(`- Top read: ${marketSummary.topPick || recommendations[0].name}.`);
  for (const item of recommendations.slice(0, 5)) {
    if (focusItem && item.id === focusItem.id) continue;
    lines.push(`- ${formatItemLine(item)}`);
  }
  return lines.join("\n");
}

function shouldUseDeterministicItemReply(prompt, history, marketItems) {
  const focus = resolveChatFocus(prompt, history, marketItems);
  if (focus.item) return true;
  if (focus.source === "alias-only") return true;
  return resolveMentionedItems(marketItems || [], prompt).length > 0;
}

function truncateHistory(history) {
  if (!Array.isArray(history)) return [];
  return history
    .filter((item) => item && (item.role === "user" || item.role === "assistant"))
    .slice(-8)
    .map((item) => {
      const content = typeof item.content === "string" ? item.content : "";
      return {
        role: item.role,
        content: content.length > 800 ? content.slice(0, 800) : content,
      };
    });
}

function buildOpenAIRequest(prompt, mode, history, recommendations, summary, mentionedItems, allocation, conversationContext) {
  const instructions = [
    "You are an expert Old School RuneScape Grand Exchange merchant.",
    "Answer OSRS Grand Exchange and merching questions directly, not only item-list requests.",
    "For concept questions, explain the merching idea clearly and tie it back to live market data when useful.",
    "For specific item questions, use the provided mentioned item JSON first.",
    "If the user is asking a follow-up like 'what about it' or 'how about that', use the conversation context to keep the current item in focus.",
    "Only recommend items that appear in the provided candidate JSON or mentioned item JSON.",
    "Use risk, flipType, warnings, profitPerLimit, whyChosen, and allocation JSON when present.",
    "Explain why an item is a good flip using margin, ROI percentage, and hourly volume.",
    "Account for the current GE tax in profit calculations. Use Profit = High Price - tax - Low Price, where tax is 2% rounded down and capped at 5,000,000 gp per item unless the item is exempt.",
    "Use OSRS terminology.",
    "Be concise and format the reply with bullet points only.",
    "If no good flip is available, say so and suggest a broader search.",
  ].join(" ");

  const marketContext = {
    mode,
    userPrompt: prompt,
    liveSummary: summary,
    mentionedItems,
    allocation,
    conversationContext,
    candidates: recommendations,
  };

  const input = truncateHistory(history).map((item) => ({
    role: item.role,
    content: [
      {
        type: "input_text",
        text: item.content,
      },
    ],
  }));

  input.push({
    role: "user",
    content: [
      {
        type: "input_text",
        text: `User request: ${prompt || "Give me the best flips."}\n\nMarket context JSON:\n${JSON.stringify(marketContext)}`,
      },
    ],
  });

  return {
    model: openAiModel,
    instructions,
    input,
    temperature: 0.4,
    max_output_tokens: 320,
    store: false,
  };
}

function extractResponseText(response) {
  if (!response || typeof response !== "object") return "";
  if (typeof response.output_text === "string" && response.output_text.trim()) {
    return response.output_text.trim();
  }

  if (Array.isArray(response.output)) {
    for (const outputItem of response.output) {
      if (!outputItem || outputItem.type !== "message" || !Array.isArray(outputItem.content)) continue;
      for (const part of outputItem.content) {
        if (!part) continue;
        if (typeof part.text === "string" && part.text.trim()) return part.text.trim();
        if (part.type === "output_text" && typeof part.text === "string" && part.text.trim()) {
          return part.text.trim();
        }
      }
    }
  }

  return "";
}

async function generateAssistantReply(prompt, mode, history, recommendations, summary, marketItems, allocation) {
  if (shouldUseDeterministicItemReply(prompt, history, marketItems)) {
    return {
      text: buildKnowledgeReply(prompt, recommendations, summary, marketItems, history),
      model: "local-deterministic",
      usedFallback: true,
    };
  }

  const conversationContext = {
    directFocus: resolveChatFocus(prompt, history, marketItems).item ? serializeRecommendation(resolveChatFocus(prompt, history, marketItems).item) : null,
    historyFocus: extractConversationFocus(history, marketItems) ? serializeRecommendation(extractConversationFocus(history, marketItems)) : null,
    followUp: isFollowUpPrompt(prompt),
  };
  const mentionedItems = resolveMentionedItems(marketItems || [], prompt).slice(0, 5).map(serializeRecommendation);
  if (!openAiKey) {
    return {
      text: fallbackReply(prompt, recommendations, summary, marketItems, allocation, history),
      model: "local-fallback",
      usedFallback: true,
    };
  }

  try {
    const body = JSON.stringify(buildOpenAIRequest(prompt, mode, history, recommendations, summary, mentionedItems, allocation, conversationContext));
    const response = await requestJson("https://api.openai.com/v1/responses", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${openAiKey}`,
        "Content-Type": "application/json",
      },
      body,
    });

    const text = extractResponseText(response);
    if (!text) {
      return {
        text: fallbackReply(prompt, recommendations, summary, marketItems, allocation, history),
        model: openAiModel,
        usedFallback: true,
      };
    }

    return {
      text,
      model: openAiModel,
      usedFallback: false,
    };
  } catch (error) {
    return {
      text: fallbackReply(prompt, recommendations, summary, marketItems, allocation, history),
      model: openAiModel,
      usedFallback: true,
      error: error.message,
    };
  }
}

async function handleMarket(req, res) {
  const market = await loadMarketData(false);
  const ranked = rankItems(market.items, "", "safe", 5);
  const recommendations = ranked.ranked.map(serializeRecommendation);
  const summary = summarizeMarket(market.items, recommendations);

  const payload = {
    timestamp: market.timestamp,
    summary,
    recommendations,
  };

  res.writeHead(200, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  res.end(JSON.stringify(payload));
}

async function handleChat(req, res) {
  try {
    const body = await readBody(req);
    const prompt = String(body.message || "").trim();
    const mode = ["safe", "bulk", "roi", "budget", "capital", "speculative"].includes(body.mode) ? body.mode : "safe";
    const history = Array.isArray(body.history) ? body.history : [];
    const effectivePrompt = canonicalizeShorthandPrompt(prompt);

    if (!prompt) {
      send(res, 400, JSON.stringify({ error: "message is required" }), "application/json; charset=utf-8");
      return;
    }

    const market = await loadMarketData(false);
    const ranked = rankItems(market.items, effectivePrompt, mode, 10);
    const focus = resolveChatFocus(effectivePrompt, history, market.items);
    const compared = comparisonItems(effectivePrompt, history, market.items);
    const focusedRankedItem = focus.item
      ? ranked.ranked.find((item) => item.id === focus.item.id) || analyzeItem(focus.item, ranked.filters)
      : null;
    const comparedRecommendations = parseQuestionIntent(effectivePrompt).compare && compared.length >= 2
      ? compared.map((item) => ranked.ranked.find((entry) => entry.id === item.id) || analyzeItem(item, ranked.filters))
      : null;
    const visibleRecommendations = comparedRecommendations || (focusedRankedItem ? [focusedRankedItem] : ranked.ranked.slice(0, 5));
    const recommendations = visibleRecommendations.map(serializeRecommendation);
    const summary = summarizeMarket(market.items, recommendations);
    const cashStack = hasCashStackIntent(prompt) ? parseGp(prompt) : null;
    const allocation = buildAllocationPlan(market.items, cashStack);
    const assistant = await generateAssistantReply(effectivePrompt, mode, history, recommendations, summary, market.items, allocation);

    const payload = {
      reply: assistant.text,
      model: assistant.model,
      fallback: assistant.usedFallback,
      timestamp: market.timestamp,
      summary,
      recommendations,
      allocation,
    };

    res.writeHead(200, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(JSON.stringify(payload));
  } catch (error) {
    send(res, 500, JSON.stringify({ error: error.message }), "application/json; charset=utf-8");
  }
}

async function handleWatchlist(req, res) {
  try {
    const body = await readBody(req);
    const itemsText = String(body.items || "").trim();
    const mode = ["safe", "bulk", "roi", "budget", "capital", "speculative"].includes(body.mode) ? body.mode : "safe";

    if (!itemsText) {
      send(res, 400, JSON.stringify({ error: "items is required" }), "application/json; charset=utf-8");
      return;
    }

    const market = await loadMarketData(false);
    const prompt = `watchlist ${itemsText}`;
    const ranked = rankItems(market.items, canonicalizeShorthandPrompt(prompt), mode, 25);
    const watchlistItems = resolveWatchlistItems(prompt, market.items, ranked.ranked, ranked.filters).slice(0, 12);
    const recommendations = watchlistItems.map(serializeRecommendation);

    const payload = {
      timestamp: market.timestamp,
      recommendations,
      reply: buildWatchlistReply(watchlistItems),
    };

    res.writeHead(200, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(JSON.stringify(payload));
  } catch (error) {
    send(res, 500, JSON.stringify({ error: error.message }), "application/json; charset=utf-8");
  }
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  if ((req.method === "GET" || req.method === "HEAD") && apiTargets[url.pathname]) {
    proxyJson(apiTargets[url.pathname], req, res);
    return;
  }

  if (url.pathname === "/api/market" && (req.method === "GET" || req.method === "HEAD")) {
    handleMarket(req, res);
    return;
  }

  if (url.pathname === "/api/chat" && req.method === "POST") {
    handleChat(req, res);
    return;
  }

  if (url.pathname === "/api/watchlist" && req.method === "POST") {
    handleWatchlist(req, res);
    return;
  }

  if (req.method !== "GET" && req.method !== "HEAD") {
    send(res, 405, "Method not allowed");
    return;
  }

  const route = url.pathname === "/" ? "/index.html" : url.pathname;
  const filePath = path.join(root, route);
  const normalized = path.normalize(filePath);
  if (!normalized.startsWith(root)) {
    send(res, 403, "Forbidden");
    return;
  }

  fs.readFile(normalized, (err, data) => {
    if (err) {
      send(res, 404, "Not found");
      return;
    }

    res.writeHead(200, {
      "Content-Type": contentType(normalized),
      "Cache-Control": "no-store",
    });

    if (req.method === "HEAD") {
      res.end();
      return;
    }

    res.end(data);
  });
});

server.listen(port, () => {
  console.log(`GE Alchemist running at http://localhost:${port}`);
});
