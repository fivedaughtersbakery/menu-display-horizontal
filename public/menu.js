/**
 * menu.js — Five Daughters Bakery Digital Menu Board
 *
 * Fetches ../output/menu.json, renders the menu, and refreshes every 60s.
 * On fetch failure, keeps the last successful menu and shows a warning banner.
 * No framework dependencies — plain ES2020 JavaScript.
 */

(function () {
  "use strict";

  // ── Config ────────────────────────────────────────────────────────────────

  const params         = new URLSearchParams(window.location.search);
  const LOC            = params.get("loc") || "the-factory";
  const MENU_JSON_PATH = `./data/${LOC}.json`;
  const REFRESH_INTERVAL = 60 * 1000; // 60 seconds

  // ── Element refs ──────────────────────────────────────────────────────────

  const menuRoot         = document.getElementById("menu-root");
  const locationNameEl   = document.getElementById("location-name");
  const connectionWarn   = document.getElementById("connection-warning");
  const footerLocationEl = document.getElementById("footer-location");
  const footerUpdatedEl  = document.getElementById("footer-updated");

  // ── State ─────────────────────────────────────────────────────────────────

  let lastGoodMenu   = null;
  let isFirstLoad    = true;

  // ── Time-based availability overrides ─────────────────────────────────────
  // Applied client-side on every fetch so the display reacts at the exact
  // cutoff time without waiting for a data rebuild.
  function applyTimeOverrides(data) {
    const hour = new Date().getHours(); // device local time
    for (const section of (data.sections || [])) {
      // Breakfast is only available until 12:00 pm
      if (section.name === 'Breakfast' && hour >= 12) {
        for (const item of (section.items || [])) {
          item.sold_out = true;
        }
      }
    }
  }

  // ── Staff override support ────────────────────────────────────────────────
  // Fetches pastry-overrides-{loc}.json written by the iPad admin app and marks
  // items in the sold_out array as sold out.  Runs on every 60-second refresh
  // cycle.  Failures are logged but never break the display.
  async function applyStaffOverrides(data, loc) {
    try {
      const url = `https://raw.githubusercontent.com/fivedaughtersbakery/menu-display-horizontal/main/public/pastry-overrides-${loc}.json?t=${Date.now()}`;
      const res = await fetch(url);
      if (!res.ok) return;
      const overrides = await res.json();

      // Only apply if overrides haven't expired (resets at midnight local time)
      const expiresAt = overrides.expires_at ? new Date(overrides.expires_at).getTime() : 0;
      if (!expiresAt || Date.now() >= expiresAt) return;

      const soldOutSet = new Set(Array.isArray(overrides.sold_out) ? overrides.sold_out : []);
      if (!soldOutSet.size) return;

      for (const section of (data.sections || [])) {
        for (const item of (section.items || [])) {
          if (soldOutSet.has(item.name)) item.sold_out = true;
        }
      }
    } catch (e) {
      console.warn('[menu] Could not apply staff overrides:', e.message);
    }
  }

  // ── Utilities ─────────────────────────────────────────────────────────────

  function formatTimestamp(isoString) {
    if (!isoString) return "";
    const d = new Date(isoString);
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }

  function formatFullTimestamp(isoString) {
    if (!isoString) return "";
    const d = new Date(isoString);
    return d.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" })
      + " · " + d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }

  function setWarning(visible) {
    if (visible) {
      connectionWarn.classList.remove("hidden");
      document.body.classList.add("has-warning");
    } else {
      connectionWarn.classList.add("hidden");
      document.body.classList.remove("has-warning");
    }
  }

  // ── DOM builders ─────────────────────────────────────────────────────────

  /**
   * Convert a Dropbox share URL (?dl=0) to a direct image URL (?raw=1).
   * Other URLs are passed through unchanged.
   */
  function resolveImageUrl(url) {
    if (!url) return null;
    if (url.includes("dropbox.com")) {
      // Parse existing query params, keep rlkey (required for /scl/fi/ links), drop dl and st
      const [base, query] = url.split("?");
      const params = new URLSearchParams(query || "");
      params.delete("dl");
      params.delete("st");
      params.set("raw", "1");
      const qs = params.toString();
      return base + (qs ? "?" + qs : "");
    }
    return url;
  }

  /**
   * Build a single item row (<li>).
   * Handles sold-out display: strikethrough + label vs normal price.
   * Shows a thumbnail image if image_url is present.
   */
  function buildItemRow(item) {
    const li = document.createElement("li");
    li.className = "item-row" + (item.sold_out ? " sold-out" : "");

    // ── Thumbnail (if image_url present) ──
    const imageUrl = resolveImageUrl(item.image_url);
    if (imageUrl) {
      li.classList.add("has-image");
      const img = document.createElement("img");
      img.className = "item-thumb";
      img.src = imageUrl;
      img.alt = item.name;
      img.loading = "lazy";
      img.onerror = () => {
        // Hide broken images gracefully
        img.style.display = "none";
        li.classList.remove("has-image");
      };
      li.appendChild(img);
    }

    // ── Text content wrapper ──
    const textWrap = document.createElement("span");
    textWrap.className = "item-text";

    const nameEl = document.createElement("span");
    nameEl.className = "item-name";
    nameEl.textContent = item.name;

    const dotsEl = document.createElement("span");
    dotsEl.className = "item-dots";
    dotsEl.setAttribute("aria-hidden", "true");

    const priceEl = document.createElement("span");
    if (item.sold_out) {
      priceEl.className = "item-sold-out-label";
      priceEl.textContent = "Sold Out";
    } else {
      priceEl.className = "item-price";
      priceEl.textContent = item.price ?? "";
    }

    textWrap.appendChild(nameEl);
    textWrap.appendChild(dotsEl);
    textWrap.appendChild(priceEl);
    li.appendChild(textWrap);

    // If item has multiple variations, append them as sub-rows
    if (Array.isArray(item.variations) && item.variations.length > 1) {
      li.classList.add("has-variations");

      // Remove dot leader from parent row when showing variations
      dotsEl.style.display = "none";
      priceEl.style.display = "none";

      const varList = document.createElement("ul");
      varList.className = "item-variations";

      for (const v of item.variations) {
        const varLi = document.createElement("li");
        varLi.className = "variation-row" + (v.sold_out ? " sold-out" : "");

        const vName = document.createElement("span");
        vName.className = "variation-name";
        vName.textContent = v.variation_name ?? "";

        const vDots = document.createElement("span");
        vDots.className = "variation-dots";
        vDots.setAttribute("aria-hidden", "true");

        const vPrice = document.createElement("span");
        if (v.sold_out) {
          vPrice.className = "variation-sold-out-label";
          vPrice.textContent = "Sold Out";
        } else {
          vPrice.className = "variation-price";
          vPrice.textContent = v.price ?? "";
        }

        varLi.appendChild(vName);
        varLi.appendChild(vDots);
        varLi.appendChild(vPrice);
        varList.appendChild(varLi);
      }

      li.appendChild(varList);
    }

    return li;
  }

  /**
   * Build a section card (<div.section-card>).
   */
  function buildSectionCard(section) {
    const card = document.createElement("div");
    card.className = "section-card";
    if (section.name === "Build Your Own Boxes") {
      card.classList.add("section-card--highlight");
    }

    const header = document.createElement("div");
    header.className = "section-header";

    const title = document.createElement("h2");
    title.className = "section-name";
    title.textContent = section.name;

    header.appendChild(title);
    card.appendChild(header);

    const list = document.createElement("ul");
    list.className = "item-list";
    list.setAttribute("aria-label", section.name + " items");

    const items = section.items ?? [];
    if (items.length === 0) {
      // Show empty state instead of skipping — keeps the section visible
      const empty = document.createElement("p");
      empty.className = "section-empty";
      empty.textContent = "Nothing available right now";
      card.appendChild(empty);
      return card;
    }

    for (const item of items) {
      list.appendChild(buildItemRow(item));
    }

    card.appendChild(list);
    return card;
  }

  /**
   * Render the full menu from a menu.json data object.
   */
  function renderMenu(data) {
    // Update header and footer meta
    const locName = data.location_name ?? "";
    const ts      = data.generated_at ?? "";
    const title   = locName ? 'Five Daughters Bakery | ' + locName : '';
    locationNameEl.textContent  = title;
    if (footerLocationEl) footerLocationEl.textContent = title;
    if (footerUpdatedEl)  footerUpdatedEl.textContent  = ts ? "Last updated " + formatFullTimestamp(ts) : "";

    // Build section grid
    const grid = document.createElement("div");
    grid.className = "sections-grid";

    const sections = data.sections ?? [];
    let renderedCount = 0;
    const skipIdx = new Set();

    for (let i = 0; i < sections.length; i++) {
      if (skipIdx.has(i)) continue;

      const section = sections[i];

      // Stack Paleo directly below Rolls in one grid cell
      if (section.name === "Rolls") {
        const paleoIdx = sections.findIndex((s, j) => j > i && s.name === "Paleo");
        if (paleoIdx !== -1) {
          const stack = document.createElement("div");
          stack.className = "section-stack";
          stack.appendChild(buildSectionCard(section));
          stack.appendChild(buildSectionCard(sections[paleoIdx]));
          grid.appendChild(stack);
          skipIdx.add(paleoIdx);
          renderedCount++;
          continue;
        }
      }

      const card = buildSectionCard(section);
      if (card) {
        grid.appendChild(card);
        renderedCount++;
      }
    }

    if (renderedCount === 0) {
      const empty = document.createElement("div");
      empty.className = "loading-state";
      empty.textContent = "No menu items available.";
      menuRoot.innerHTML = "";
      menuRoot.appendChild(empty);
      return;
    }

    // Build left content area
    const content = document.createElement("div");
    content.className = "menu-content";
    content.appendChild(grid);

    // Build right promo sidebar
    const promo = document.createElement("div");
    promo.className = "promo-panel";
    const promoImg = document.createElement("img");
    promoImg.className = "promo-img";
    promoImg.src = resolveImageUrl("https://www.dropbox.com/scl/fi/7jomjwnpcaedyyxfh2vpn/Box-Design_Vertical.png?rlkey=sfx0dbr7r8tbgcvouik319926&dl=0");
    promoImg.alt = "Build Your Own Box";
    promo.appendChild(promoImg);

    // Swap in (avoids flash — build off-DOM first)
    menuRoot.innerHTML = "";
    menuRoot.appendChild(content);
    menuRoot.appendChild(promo);
  }

  // ── Data fetching ─────────────────────────────────────────────────────────

  async function fetchMenu() {
    // Show pulse on the timestamp during refresh (after first load)
    if (!isFirstLoad) {
      document.body.classList.add("refreshing");
    }

    try {
      // Cache-bust so the browser always fetches the latest file
      const url      = MENU_JSON_PATH + "?t=" + Date.now();
      const response = await fetch(url);

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }

      const data = await response.json();
      applyTimeOverrides(data);
      await applyStaffOverrides(data, LOC);

      lastGoodMenu = data;
      renderMenu(data);
      setWarning(false);
      isFirstLoad = false;

    } catch (err) {
      console.warn("[menu.js] Failed to load menu.json:", err.message);

      if (lastGoodMenu) {
        // Keep showing the last good menu; show warning
        setWarning(true);
      } else {
        // Very first load failed — show an error state
        menuRoot.innerHTML = "";
        const errEl = document.createElement("div");
        errEl.className = "loading-state";
        errEl.textContent = "Unable to load menu. Retrying…";
        menuRoot.appendChild(errEl);
        setWarning(true);
      }
    } finally {
      document.body.classList.remove("refreshing");
    }
  }

  // ── Promo Panel ───────────────────────────────────────────────────────────

  const promoPanel  = document.getElementById("promo-panel");
  const PROMO_PATH  = `./data/${LOC}-promo.json`;

  function renderPromo(data) {
    if (!promoPanel) return;
    const active = data && data.type && data.type !== "hidden";
    document.body.classList.toggle("has-promo", active);
    promoPanel.innerHTML = "";
    if (!active) return;

    if (data.type === "image" && data.image_url) {
      const img = document.createElement("img");
      img.src = data.image_url;
      img.alt = data.alt || "";
      promoPanel.appendChild(img);
    } else if (data.type === "html" && data.content) {
      const div = document.createElement("div");
      div.className = "promo-html";
      div.innerHTML = data.content; // trusted — our own JSON
      promoPanel.appendChild(div);
    } else {
      document.body.classList.remove("has-promo");
    }
  }

  async function fetchPromo() {
    try {
      const res = await fetch(PROMO_PATH + "?t=" + Date.now());
      if (res.ok) renderPromo(await res.json());
    } catch (_) { /* silently keep existing panel on error */ }
  }

  // ── Boot ──────────────────────────────────────────────────────────────────

  fetchMenu();
  fetchPromo();
  setInterval(fetchMenu,  REFRESH_INTERVAL);
  setInterval(fetchPromo, REFRESH_INTERVAL);

})();
