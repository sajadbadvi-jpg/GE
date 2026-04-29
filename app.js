const marketUrl = "/api/market";
const chatUrl = "/api/chat";
const watchlistUrl = "/api/watchlist";

const state = {
  mode: "safe",
  ready: false,
  messages: [],
  summary: null,
  recommendations: [],
};

const els = {
  promptInput: document.getElementById("promptInput"),
  askBtn: document.getElementById("askBtn"),
  refreshBtn: document.getElementById("refreshBtn"),
  cashStackInput: document.getElementById("cashStackInput"),
  minVolumeInput: document.getElementById("minVolumeInput"),
  minRoiInput: document.getElementById("minRoiInput"),
  maxBuyInput: document.getElementById("maxBuyInput"),
  watchlistInput: document.getElementById("watchlistInput"),
  watchlistBtn: document.getElementById("watchlistBtn"),
  watchlistResults: document.getElementById("watchlistResults"),
  watchlistMeta: document.getElementById("watchlistMeta"),
  status: document.getElementById("status"),
  marketBlurb: document.getElementById("marketBlurb"),
  topPick: document.getElementById("topPick"),
  bestMargin: document.getElementById("bestMargin"),
  bestVolume: document.getElementById("bestVolume"),
  chatLog: document.getElementById("chatLog"),
  allocation: document.getElementById("allocation"),
  results: document.getElementById("results"),
  resultsMeta: document.getElementById("resultsMeta"),
  template: document.getElementById("resultTemplate"),
};

const fmt = new Intl.NumberFormat("en-GB");
const fmtCompact = new Intl.NumberFormat("en-GB", {
  notation: "compact",
  maximumFractionDigits: 1,
});

function formatGp(value) {
  return `${fmt.format(Math.round(value))} gp`;
}

function renderModeButtons() {
  document.querySelectorAll(".mode-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.mode === state.mode);
  });
}

function appendMessage(role, text) {
  state.messages.push({ role, content: text });
  renderChat();
}

function renderChat() {
  els.chatLog.innerHTML = "";

  if (!state.messages.length) {
    const empty = document.createElement("div");
    empty.className = "chat-empty";
    empty.textContent = "Ask about OSRS flips, item checks, ROI, GE tax, volume, limits, or merch strategy.";
    els.chatLog.appendChild(empty);
    return;
  }

  for (const message of state.messages) {
    const bubble = document.createElement("article");
    bubble.className = `chat-msg ${message.role}`;

    const role = document.createElement("div");
    role.className = "chat-role";
    role.textContent = message.role === "user" ? "You" : "Merchant";

    const text = document.createElement("div");
    text.className = "chat-text";
    text.textContent = message.content;

    bubble.append(role, text);
    els.chatLog.appendChild(bubble);
  }
}

function renderItemCards(container, recommendations, emptyText) {
  container.innerHTML = "";
  if (!recommendations || !recommendations.length) {
    container.innerHTML = `<div class="empty">${emptyText}</div>`;
    return;
  }

  for (const item of recommendations) {
    const node = els.template.content.firstElementChild.cloneNode(true);
    const icon = node.querySelector(".item-icon");
    icon.src = item.icon
      ? `https://oldschool.runescape.wiki/images/${encodeURIComponent(item.icon.replace(/ /g, "_"))}`
      : "";
    icon.alt = item.name;
    node.querySelector(".item-name").textContent = item.name;
    node.querySelector(".item-meta").textContent = `ID ${item.id} - ${item.limit ? `limit ${fmt.format(item.limit)}` : "no limit listed"} - tax-adjusted spread`;
    node.querySelector(".badge").textContent = `${item.roi.toFixed(2)}% ROI`;
    node.querySelector(".buy-price").textContent = formatGp(item.low);
    node.querySelector(".sell-price").textContent = formatGp(item.high);
    node.querySelector(".profit").textContent = formatGp(item.profit);
    node.querySelector(".roi").textContent = `${item.roi.toFixed(2)}%`;
    node.querySelector(".volume").textContent = `${fmtCompact.format(item.volume)} /h`;
    node.querySelector(".limit").textContent = item.limit ? fmt.format(item.limit) : "Unknown";
    node.querySelector(".profit-limit").textContent = item.profitPerLimit ? formatGp(item.profitPerLimit) : "Unknown";
    node.querySelector(".risk").textContent = item.risk || "Unrated";
    node.querySelector(".flip-type").textContent = item.flipType || "General";
    node.querySelector(".verdict").textContent = item.verdict || "Test small";
    const trendParts = [];
    if (item.history && Number.isFinite(item.history.change5mPct)) {
      trendParts.push(`${item.history.change5mPct >= 0 ? "+" : ""}${item.history.change5mPct.toFixed(1)}% 5m`);
    }
    if (item.history && Number.isFinite(item.history.change24hPct)) {
      trendParts.push(`${item.history.change24hPct >= 0 ? "+" : ""}${item.history.change24hPct.toFixed(1)}% 24h`);
    }
    node.querySelector(".trend").textContent = trendParts.join(" / ") || "No history";
    node.querySelector(".tax").textContent = Number.isFinite(item.tax) ? formatGp(item.tax) : "Unknown";
    node.querySelector(".net-sell").textContent = Number.isFinite(item.netSell) ? formatGp(item.netSell) : "Unknown";
    node.querySelector(".confidence").textContent = item.confidence || "Unknown";
    node.querySelector(".fill-speed").textContent = item.fillSpeed || "Unknown";
    node.querySelector(".test-qty").textContent = Number.isFinite(item.testQuantity) && item.testQuantity > 0 ? fmt.format(item.testQuantity) : "Avoid";
    node.querySelector(".tax-mode").textContent = item.taxMode || "Unknown";
    node.querySelector(".spread-pct").textContent = Number.isFinite(item.spreadPct) ? `${item.spreadPct.toFixed(2)}%` : "Unknown";
    node.querySelector(".confidence-score").textContent = Number.isFinite(item.confidenceScore) ? `${item.confidenceScore}/100` : "Unknown";
    node.querySelector(".formula").textContent =
      Number.isFinite(item.high) && Number.isFinite(item.tax) && Number.isFinite(item.low)
        ? `${fmt.format(item.high)} - ${fmt.format(item.tax)} - ${fmt.format(item.low)} = ${fmt.format(item.profit)} gp`
        : "Unknown";
    const why = item.whyChosen ? ` Chosen because: ${item.whyChosen}.` : "";
    node.querySelector(".reason").textContent = `${item.reason}${why}`;
    node.querySelector(".warnings").textContent =
      item.warnings && item.warnings.length ? `Warnings: ${item.warnings.join(", ")}.` : "";
    node.classList.toggle("risk-avoid", item.risk === "Avoid");
    node.classList.toggle("risk-warn", ["Risky", "Very risky", "Medium risk"].includes(item.risk));
    node.classList.toggle("confidence-low", item.confidence === "Low confidence");
    node.classList.toggle("confidence-high", item.confidence === "High confidence");
    const details = node.querySelector(".details-panel");
    const toggle = node.querySelector(".details-toggle");
    toggle.addEventListener("click", () => {
      const isHidden = details.hidden;
      details.hidden = !isHidden;
      toggle.textContent = isHidden ? "Hide details" : "Show details";
    });
    container.appendChild(node);
  }
}

function renderRecommendations(recommendations) {
  if (!recommendations || !recommendations.length) {
    els.resultsMeta.textContent = "Waiting for live market data.";
  } else {
    els.resultsMeta.textContent = `Showing ${fmt.format(recommendations.length)} flips from the latest market snapshot.`;
  }
  renderItemCards(els.results, recommendations, "No live recommendations to show yet.");
}

function renderWatchlist(recommendations) {
  if (!recommendations || !recommendations.length) {
    els.watchlistMeta.textContent = "Track specific items without adding them to chat.";
  } else {
    els.watchlistMeta.textContent = `Showing ${fmt.format(recommendations.length)} tracked items from the latest market snapshot.`;
  }
  renderItemCards(els.watchlistResults, recommendations, "No watchlist items loaded.");
}

function renderAllocation(allocation) {
  els.allocation.innerHTML = "";
  if (!allocation || !allocation.length) return;

  const title = document.createElement("h3");
  title.textContent = "Suggested stack split";
  els.allocation.appendChild(title);

  const grid = document.createElement("div");
  grid.className = "allocation-grid";
  for (const bucket of allocation) {
    const card = document.createElement("article");
    card.className = "allocation-card";
    const picks = (bucket.picks || []).map((item) => item.name).join(", ") || "No clean pick";
    const amount = document.createElement("span");
    amount.textContent = `${bucket.ratio}% / ${formatGp(bucket.budget)}`;
    const label = document.createElement("strong");
    label.textContent = bucket.label;
    const note = document.createElement("p");
    note.textContent = bucket.note;
    const pickText = document.createElement("small");
    pickText.textContent = picks;
    card.append(amount, label, note, pickText);
    grid.appendChild(card);
  }
  els.allocation.appendChild(grid);
}

function updateSummary(summary) {
  state.summary = summary;
  if (!summary) return;

  els.marketBlurb.textContent = `Tracked ${fmt.format(summary.totalProfitableItems)} profitable items from the current GE feeds.`;
  els.topPick.textContent = summary.topPick || "-";
  els.bestMargin.textContent = summary.bestMargin
    ? `${summary.bestMargin.name} (${fmtCompact.format(summary.bestMargin.profit)} gp)`
    : "-";
  els.bestVolume.textContent = summary.bestVolume
    ? `${summary.bestVolume.name} (${fmtCompact.format(summary.bestVolume.volume)} /h)`
    : "-";
}

async function fetchJson(url, options) {
  const response = await fetch(url, options);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error || `Request failed for ${url}`);
  }
  return data;
}

async function loadMarket() {
  els.status.textContent = "Loading live GE feeds...";
  try {
    const data = await fetchJson(marketUrl);
    state.ready = true;
    state.recommendations = data.recommendations || [];
    updateSummary(data.summary);
    renderRecommendations(state.recommendations);
    renderWatchlist([]);
    renderAllocation([]);
    els.status.textContent = "Live market snapshot loaded.";
    if (!state.messages.length) {
      state.messages.push({
        role: "assistant",
        content: "Ask me any OSRS merching question: item checks, flip comparisons, GE tax, ROI, volume, limits, strategy, or live opportunities.",
      });
    }
    renderChat();
  } catch (error) {
    state.ready = false;
    els.status.textContent = "Could not load live GE feeds.";
    els.marketBlurb.textContent = "The advisor could not reach the live market snapshot.";
    els.results.innerHTML = '<div class="empty error">Live market request failed. Check the server console, then press Refresh market.</div>';
    els.chatLog.innerHTML = '<div class="empty error">Unable to start the chat because live GE data did not load.</div>';
    console.error(error);
  }
}

function setMode(mode) {
  state.mode = mode;
  renderModeButtons();
}

function buildEnhancedMessage(message) {
  const filters = [];
  const cashStack = els.cashStackInput.value.trim();
  const minVolume = els.minVolumeInput.value.trim();
  const minRoi = els.minRoiInput.value.trim();
  const maxBuy = els.maxBuyInput.value.trim();

  if (cashStack) filters.push(`cash stack ${cashStack}`);
  if (minVolume) filters.push(`minimum ${minVolume} hourly volume`);
  if (minRoi) filters.push(`minimum ${minRoi}% ROI`);
  if (maxBuy) filters.push(`max buy ${maxBuy}`);

  if (!filters.length) return message;
  return `${message}\n\nAdvanced filters: ${filters.join(", ")}.`;
}

async function updateWatchlist() {
  const items = els.watchlistInput.value.trim();
  if (!items || !state.ready) return;

  els.watchlistBtn.disabled = true;
  els.watchlistMeta.textContent = "Updating watchlist...";
  try {
    const data = await fetchJson(watchlistUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        items,
        mode: state.mode,
      }),
    });
    renderWatchlist(data.recommendations || []);
  } catch (error) {
    els.watchlistMeta.textContent = "Watchlist request failed.";
    els.watchlistResults.innerHTML = '<div class="empty error">Unable to load watchlist. Check item spelling or retry after the next market refresh.</div>';
    console.error(error);
  } finally {
    els.watchlistBtn.disabled = false;
  }
}

async function sendMessage() {
  const message = els.promptInput.value.trim();
  if (!message || !state.ready) return;
  const enhancedMessage = buildEnhancedMessage(message);

  els.askBtn.disabled = true;
  els.status.textContent = "Thinking...";
  appendMessage("user", message);
  els.promptInput.value = "";

  try {
    const data = await fetchJson(chatUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        message: enhancedMessage,
        mode: state.mode,
        history: state.messages.slice(0, -1),
      }),
    });

    appendMessage("assistant", data.reply || "No reply returned.");
    state.recommendations = data.recommendations || [];
    updateSummary(data.summary);
    renderRecommendations(state.recommendations);
    renderAllocation(data.allocation || []);
    els.status.textContent = data.fallback ? "Using local ranking fallback." : `Reply generated with ${data.model}.`;
  } catch (error) {
    appendMessage("assistant", "I could not answer that right now. The live GE request failed, so avoid acting on stale data and try again in a moment.");
    els.status.textContent = "Chat request failed.";
    console.error(error);
  } finally {
    els.askBtn.disabled = false;
  }
}

els.askBtn.addEventListener("click", sendMessage);
els.refreshBtn.addEventListener("click", loadMarket);
els.watchlistBtn.addEventListener("click", updateWatchlist);
els.watchlistInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    event.preventDefault();
    updateWatchlist();
  }
});
els.promptInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    sendMessage();
  }
});
els.promptInput.addEventListener("input", () => {
  if (state.ready && !els.promptInput.value.trim()) {
    els.status.textContent = "Ask for a new flip brief.";
  }
});

document.querySelectorAll(".mode-btn").forEach((btn) => {
  btn.addEventListener("click", () => setMode(btn.dataset.mode));
});

els.promptInput.value = "";
renderModeButtons();
renderChat();
loadMarket();

setInterval(() => {
  if (document.visibilityState === "visible") {
    loadMarket();
  }
}, 60_000);
