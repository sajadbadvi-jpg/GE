const assert = require("assert");

const baseUrl = process.env.TEST_BASE_URL || "http://localhost:3000";

async function chat(message, mode = "safe", history = []) {
  const response = await fetch(`${baseUrl}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message, mode, history }),
  });
  if (!response.ok) {
    throw new Error(`Chat request failed: ${response.status} ${await response.text()}`);
  }
  return response.json();
}

async function watchlist(items, mode = "safe") {
  const response = await fetch(`${baseUrl}/api/watchlist`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ items, mode }),
  });
  if (!response.ok) {
    throw new Error(`Watchlist request failed: ${response.status} ${await response.text()}`);
  }
  return response.json();
}

async function main() {
  const vial = await chat("should i flip vials of blood right now");
  assert.match(vial.reply, /Vial of blood/i);
  assert.doesNotMatch(vial.reply, /Pointed blood/i);

  const ely = await chat("should i flip elysian");
  assert.match(ely.reply, /Elysian spirit shield/i);
  assert.doesNotMatch(ely.reply, /Catalyst|Leagues|official OSRS post/i);
  assert.strictEqual(ely.recommendations.length, 1, "specific item prompt should only return the focused item");
  assert.match(ely.recommendations[0].name, /Elysian spirit shield/i);
  assert.ok(ely.recommendations[0].verdict, "specific item should include a verdict tier");
  assert.ok(ely.recommendations[0].tax <= 5_000_000, "GE tax should be capped at 5m per item");
  assert.ok(ely.recommendations[0].confidence, "specific item should include a confidence label");
  assert.ok(ely.recommendations[0].fillSpeed, "specific item should include a fill-speed label");
  assert.ok(Number.isFinite(ely.recommendations[0].netSell), "specific item should include net sell price");

  const shadow = await chat("should i flip shadow");
  assert.match(shadow.reply, /Tumeken's shadow/i);

  const scythe = await chat("should i flip scythe");
  assert.match(scythe.reply, /Scythe of vitur/i);

  const tbow = await chat("should i flip tbow");
  assert.match(tbow.reply, /Twisted bow/i);
  assert.strictEqual(tbow.recommendations.length, 1, "tbow should only return Twisted bow");

  const bgs = await chat("should i flip bgs");
  assert.match(bgs.reply, /Bandos godsword/i);

  const ranc = await chat("should i flip ranc");
  assert.match(ranc.reply, /Amulet of rancour/i);

  const bloodRune = await chat("what about blood rune");
  assert.match(bloodRune.reply, /Blood rune/i);
  assert.doesNotMatch(bloodRune.reply, /Leechfin Fishing Proposal Revised/i);
  assert.doesNotMatch(bloodRune.reply, /Catalyst|official OSRS post/i);

  const spectral = await chat("what about spectral spirit shield");
  assert.match(spectral.reply, /Spectral spirit shield/i);
  assert.doesNotMatch(spectral.reply.split("\n")[0], /^- .*Spirit shield\./i);

  const followUpHistory = [
    { role: "user", content: "should i flip elysian spirit shield" },
    { role: "assistant", content: "yes or no" },
  ];
  const followUp = await chat("what about it", "safe", followUpHistory);
  assert.match(followUp.reply, /Elysian spirit shield/i);

  const compareHistory = [
    { role: "user", content: "should i flip elysian" },
    { role: "assistant", content: "Elysian spirit shield" },
    { role: "user", content: "what about shadow" },
    { role: "assistant", content: "Tumeken's shadow" },
  ];
  const compareFollowUp = await chat("which one is safer", "safe", compareHistory);
  assert.match(compareFollowUp.reply, /Elysian spirit shield/i);
  assert.match(compareFollowUp.reply, /Tumeken's shadow/i);

  const watched = await watchlist("elysian, shadow, tbow");
  assert.match(watched.reply, /Watchlist read/i);
  assert.ok(watched.recommendations.length >= 2, "watchlist should return multiple tracked items when present");
  assert.ok(watched.recommendations.some((item) => /Elysian spirit shield/i.test(item.name)), "watchlist should resolve elysian to the shield");
  assert.ok(!watched.recommendations.some((item) => /Elysian sigil/i.test(item.name)), "watchlist elysian should not include Elysian sigil");
  assert.doesNotMatch(watched.reply, /Catalyst|Leagues|official OSRS post/i);

  const rightNow = await chat("give me the best item to merch right now with 500k cash stack");
  assert.doesNotMatch(rightNow.reply, /Right eye patch/i);
  assert.match(rightNow.reply, /500,000 gp cash stack/i);

  const oneB = await chat("what should i merch with 1b cash");
  assert.match(oneB.reply, /1,000,000,000 gp cash stack/i);
  assert.ok(oneB.recommendations.some((item) => item.low >= 10_000_000), "1b stack should include high-value items");

  const safe = await chat("give me flips", "safe");
  const bulk = await chat("give me flips", "bulk");
  const roi = await chat("give me flips", "roi");
  assert.notStrictEqual(safe.summary.topPick, roi.summary.topPick, "safe and ROI should rank differently");
  assert.ok(bulk.recommendations[0].volume >= safe.recommendations[0].volume, "bulk should prefer higher volume");

  console.log("Regression checks passed");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
