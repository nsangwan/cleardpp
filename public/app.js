const $ = (s) => document.querySelector(s);
function isInternalTraffic() {
  let internal =
    navigator.webdriver === true ||
    document.documentElement?.hasAttribute("data-internal") ||
    /playwright|headlesschrome/i.test(navigator.userAgent || "") ||
    /(?:^|[?&])(?:qa|internal)=1(?:&|$)/.test(location.search);
  try {
    if (internal) sessionStorage.setItem("cleardpp_internal", "1");
    internal ||= sessionStorage.getItem("cleardpp_internal") === "1";
  } catch {}
  try {
    internal ||= localStorage.getItem("pistack_internal") === "1";
  } catch {
    // Storage may be disabled.
  }
  return internal;
}
function track(stage, context) {
  if (!["cleardpp.pistacks.com", "dpp.pistacks.com"].includes(location.hostname) || $("#supplier")) return;
  if (isInternalTraffic()) return;
  fetch("/api/funnel", {
    method: "POST",
    body: JSON.stringify({ stage, route: location.pathname, context }),
    credentials: "omit",
    keepalive: true,
  }).catch(() => {});
}
document.addEventListener("click", (event) => {
  const cta = event.target.closest?.(
    '[data-upgrade-cta], [data-ops-upgrade], .upgrade, a[href*="buy.polar.sh"], a[href*="/pricing"]',
  );
  if (!cta) return;
  // app.js runs before beacon.js. Skip its document listener for this click
  // while preserving the link's default navigation (zero double-counting).
  event.stopImmediatePropagation();
  const href = cta.getAttribute?.("href") || "";
  const path = href.startsWith("https://buy.polar.sh/") ? "/checkout/pro" : href.split("?")[0];
  if (path.startsWith("/checkout/"))
    cta.href = path + (isInternalTraffic() ? "?internal=1" : "");
});
if (isInternalTraffic())
  document.querySelectorAll?.('a[href^="/checkout/"]')?.forEach((el) => {
    el.search = "?internal=1";
  });
let conversionConfigLoaded = false;
function hydrateConversionConfig() {
  if (conversionConfigLoaded || typeof fetch !== "function") return;
  conversionConfigLoaded = true;
  Promise.resolve(fetch("/api/v1/config"))
    .then((resp) => (resp && resp.ok ? resp.json() : null))
    .then((cfg) => {
      if (!cfg) return;
      if (Array.isArray(cfg.currencies) && cfg.currencies.length > 0) {
        document
          .querySelectorAll?.('.wise-form select[name="currency"]')
          ?.forEach((sel) => {
            const current = sel.value;
            sel.replaceChildren();
            for (const ccy of cfg.currencies) {
              const opt = document.createElement("option");
              opt.value = ccy;
              opt.textContent = ccy;
              sel.append(opt);
            }
            if (cfg.currencies.includes(current)) sel.value = current;
          });
      }
    })
    .catch(() => {});
}
function conversionEvent(stage, context) {
  if (isInternalTraffic()) return;
  if (!["cleardpp.pistacks.com", "dpp.pistacks.com"].includes(location.hostname)) return;
  // Ops aggregates funnel events by route and drops context from its daily counts.
  fetch("/api/funnel", {
    method: "POST",
    credentials: "omit",
    keepalive: true,
    referrerPolicy: "no-referrer",
    body: JSON.stringify({
      app: "cleardpp", kind: "funnel", stage, context,
      route: (location.pathname.startsWith("/01/") ? "/01" : location.pathname) + "#" + context,
      isInternal: false,
    }),
  }).catch(() => {});
}
const exitPrompt = $("#checkout-exit");
if (exitPrompt && new URLSearchParams(location.search).get("checkout") === "canceled") {
  exitPrompt.hidden = false;
  exitPrompt.onclick = (event) => {
    const button = event.target.closest("button");
    if (!button || !exitPrompt.contains(button)) return;
    exitPrompt.textContent = "Thanks for the feedback.";
    conversionEvent("checkout_exit_reason", button.value);
  };
}

function summaryCapture(mode, passed, total) {
  const panel = $("#capture-" + mode);
  if (!panel) return;
  panel.hidden = passed === undefined;
  if (panel.hidden) {
    panel.open = false;
    return;
  }
  const form = panel.querySelector("form");
  const button = form.querySelector("button");
  const status = form.querySelector('[role="status"]');
  button.disabled = false;
  status.textContent = "";
  form.onsubmit = async function submit(event) {
    event.preventDefault();
    if (button.disabled) return;
    button.disabled = true;
    status.textContent = "Requesting…";
    try {
      const email = form.elements.email.value.trim();
      const result = await api("/api/v1/summary", { email, mode, passed, total }, null);
      if (!result.dryRun) conversionEvent("email_capture", mode);
      if (form.onsubmit !== submit) return;
      form.reset();
      status.textContent = result.dryRun ? "Test only. No email sent." : "Requested. Our team will reply by email.";
    } catch (error) {
      if (form.onsubmit !== submit) return;
      status.textContent = error.message;
      button.disabled = false;
    }
  };
}
const checkoutBanner = $("#checkout-success-banner");
if (checkoutBanner) {
  if (new URLSearchParams(location.search).get("checkout") === "success") {
    checkoutBanner.hidden = false;
    const keyInput = $("#key");
    if (keyInput) keyInput.focus({ preventScroll: true });
  }
  const dismissBtn = $("#checkout-success-dismiss");
  if (dismissBtn) {
    dismissBtn.onclick = () => {
      checkoutBanner.hidden = true;
    };
  }
}
document.querySelectorAll?.("[data-wise-form]")?.forEach((leadForm) => {
  const statusEl = leadForm.querySelector(".wise-status");
  const submitBtn = leadForm.querySelector('button[type="submit"]');
  leadForm.onsubmit = async (event) => {
    event.preventDefault();
    if (submitBtn?.disabled) return;
    if (submitBtn) submitBtn.disabled = true;
    if (statusEl) {
      statusEl.className = "wise-status";
      statusEl.textContent = "Sending invoice request…";
    }
    try {
      const fd = new FormData(leadForm);
      const body = {
        email: String(fd.get("email") || "").trim(),
        company: String(fd.get("company") || "").trim(),
        plan: String(fd.get("plan") || "pack49"),
        currency: String(fd.get("currency") || "EUR"),
        notes: String(fd.get("notes") || "").trim(),
        website: String(fd.get("website") || ""),
      };
      const headers = { "Content-Type": "application/json" };
      if (isInternalTraffic()) headers["X-PiStack-Internal"] = "1";
      const resp = await fetch("/api/v1/lead", {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });
      const data = await resp.json().catch(() => ({}));
      if (statusEl) statusEl.replaceChildren();
      if (resp.ok && data.ok) {
        if (data.delivered) leadForm.reset();
        if (statusEl) {
          statusEl.className = "wise-status pass";
          statusEl.textContent = data.nextSteps || "Invoice request received.";
        }
        return;
      }
      if (statusEl) {
        statusEl.className = "wise-status fail";
        statusEl.textContent =
          data.error ||
          data.nextSteps ||
          "Could not submit invoice request. Check your entries or email nitin@pistacks.com.";
        if (data.mailtoHref) {
          statusEl.append(" ");
          const fallback = document.createElement("a");
          fallback.href = data.mailtoHref;
          fallback.textContent = "Open pre-filled email to nitin@pistacks.com";
          statusEl.append(fallback);
        }
      }
    } catch {
      if (statusEl) {
        statusEl.className = "wise-status fail";
        statusEl.textContent =
          "Network error sending request. Email nitin@pistacks.com directly.";
      }
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  };
});
if (document.querySelectorAll?.("[data-wise-form]")?.length) {
  hydrateConversionConfig();
}
async function api(path, body, key = sessionStorage.getItem("pro"), preview = false) {
  const response = await fetch(path, {
    method: body ? "POST" : "GET",
    headers: {
      "Content-Type":
        typeof body === "string" ? "text/csv" : "application/json",
      "X-ClearDPP-UI": "1",
      ...(preview ? { "X-ClearDPP-Preview": "1" } : {}),
      ...(isInternalTraffic() ? { "X-PiStack-Internal": "1" } : {}),
      ...(key ? { Authorization: "Bearer " + key } : {}),
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  const result = await response.json();
  // Keep rendering the complete validation report for a rejected resolver.
  if (response.status === 400 && result.error === "DPP-05" &&
      (path === "/api/verify" || path === "/api/check-url")) return result;
  if (!response.ok)
    throw Error(
      [
        result.error,
        result.rowNumber && "Row " + result.rowNumber,
        ...(result.checks || [])
          .filter((x) => x.status === "fail")
          .map((x) => x.id + " " + x.message),
      ]
        .filter(Boolean)
        .join(" "),
    );
  return result;
}
function action(el, handler, target) {
  el.onclick = async () => {
    el.disabled = true;
    try {
      await handler();
    } catch (e) {
      target.textContent = e.message;
    } finally {
      el.disabled = false;
    }
  };
}
function add(parent, tag, text, cls = "") {
  const el = document.createElement(tag);
  el.className = cls;
  el.textContent = text;
  parent.append(el);
  return el;
}
function values(form) {
  return Object.fromEntries(
    [...form.querySelectorAll("input")].map((i) => [
      i.name,
      i.type === "checkbox"
        ? i.checked
        : i.type === "number"
          ? i.value === ""
            ? null
            : Number(i.value)
          : i.value.trim(),
    ]),
  );
}
// Keep one checkout and feedback form, including any partially typed feedback.
function placePack() {
  const pack = $("#pack-offer");
  if (!pack || !$("#pro-result")) return;
  const result = ["#check-offer", "#batch-offer", "#pro-result"]
    .map($).find(el => el && !el.closest("[hidden]"));
  (result || $("#pack-home") || $("#pro-result")).prepend(pack);
}
function download(name, data, format = "application/json") {
  const a = document.createElement("a");
  a.download = name;
  a.href = URL.createObjectURL(
    new Blob([typeof data === "string" ? data : JSON.stringify(data)], {
      type: format,
    }),
  );
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
if ($("#batch")) {
  const modes = document.querySelectorAll(".modes button"),
    input = $("#batch-input"),
    file = $("#batch-file"),
    summary = $("#batch-summary"),
    results = $("#batch-results"),
    offer = $("#batch-offer");
  for (const button of modes)
    button.onclick = () => {
      for (const mode of modes) {
        mode.setAttribute("aria-pressed", String(mode === button));
        document.getElementById(mode.getAttribute("aria-controls")).hidden =
          mode !== button;
      }
      placePack();
    };
  let revision = 0;
  function reset() {
    revision++;
    results.replaceChildren();
    summary.textContent = "";
    summaryCapture("batch");
    offer.hidden = true;
    placePack();
  }
  input.oninput = () => {
    file.value = "";
    reset();
  };
  file.onchange = async () => {
    const selected = file.files[0];
    if (!selected) return;
    reset();
    input.value = "";
    const current = revision;
    try {
      if (selected.size > 500000) throw Error("Input too large");
      const text = await selected.text();
      if (current === revision) input.value = text;
    } catch (e) {
      if (current === revision) summary.textContent = e.message;
    }
  };
  action(
    $("#batch-run"),
    async () => {
      reset();
      const current = revision,
        raw = input.value.trim();
      if (!raw) throw Error("Choose a file or paste battery rows first.");
      summary.textContent = "Checking…";
      try {
        const data = await api(
          "/api/v1/batch-verify",
          raw.startsWith("[") ? JSON.parse(raw) : raw,
        );
        if (current !== revision) return;
        const { total, passed, failed } = data.summary;
        summary.textContent =
          total +
          (total === 1 ? " row · " : " rows · ") +
          passed +
          " passed · " +
          failed +
          " failed";
        summaryCapture("batch", passed, total);
        offer.hidden = false;
        placePack();
        for (const row of data.results) {
          const details = add(results, "details", "");
          add(
            details,
            "summary",
            "Row " +
              row.rowNumber +
              " · " +
              (row.serial || "No serial") +
              (row.valid ? " · PASS" : " · FAIL"),
            row.valid ? "pass" : "fail",
          );
          for (const c of row.checks)
            add(
              details,
              "div",
              c.id +
                " · " +
                c.field.replace(/([a-z])([A-Z])/g, "$1 $2") +
                " · " +
                (c.status === "pass" ? "✓" : c.message),
              "check " + c.status,
            );
        }
      } catch (e) {
        if (current !== revision) return;
        offer.hidden = false;
        placePack();
        throw e;
      }
    },
    summary,
  );
}
if ($("#data")) {
  const form = $("#data"),
    samples = JSON.parse($("#samples").textContent),
    out = $("#output"),
    err = $("#errors"),
    btn = $("#compile");
  let rows = [],
    revision = 0,
    runTracked = false,
    timer;
  function noteExport(label) {
    const offer = $("#pro-result");
    if (!offer) return;
    hydrateConversionConfig();
    const ctx = $("#pro-context");
    if (ctx) {
      ctx.textContent =
        "Exported " +
        label +
        ". The $49 one-time pack covers 25 SKUs with zero auto-renewal.";
      ctx.hidden = false;
    }
    const cta = offer.querySelector("[data-polar-checkout]");
    if (cta?.dataset) cta.dataset.upgradeCta = "post_export_pro";
    offer.hidden = false;
    placePack();
  }
  form.onsubmit = (e) => e.preventDefault();
  const lgm = $("#lgm-data") && JSON.parse($("#lgm-data").textContent);
  if (lgm) $("#lgm").onclick = () => {
    $('.modes button[aria-controls="single"]').click();
    rows = [];
    if (!select.querySelector('option[value="lgm"]'))
      select.add(new Option("LGM50 sample · 13S3P e-bike pack", "lgm"));
    select.value = "lgm";
    $("#raw").value = lgm.csv;
    $("#importMsg").textContent = "LGM50 sample CSV loaded.";
    load(lgm.row, "sample_run");
  };
  function load(row, stage = "real_run") {
    for (const input of form.querySelectorAll("input")) {
      if (input.type === "checkbox") input.checked = row[input.name] === true;
      else input.value = row[input.name] ?? "";
    }
    update(stage, lgm && row === lgm.row);
  }
  function update(stage, quick = false) {
    $("#diagnosis").hidden = true;
    runTracked = false;
    summaryCapture("single");
    $("#pro-result").hidden = true;
    placePack();
    $("#score").textContent = "Checking…";
    $("#checks").replaceChildren();
    const rev = ++revision;
    clearTimeout(timer);
    btn.disabled = true;
    if ($("#svg")) $("#svg").disabled = true;
    out.replaceChildren();
    err.replaceChildren();
    $("#demo").hidden = true;
    $("#qr").replaceChildren();
    timer = setTimeout(
      async () => {
        try {
          const row = values(form);
          const isLgm = lgm && row.serial === lgm.row.serial && row.gtin === lgm.row.gtin;
          if (isLgm) row.isSample = true;
          const request = api("/api/verify", { row }, undefined, stage !== "real_run");
          // The identical server-verified fixture is embedded for slow connections.
          const r = quick ? await Promise.race([
            request.catch(() => lgm.report),
            new Promise(resolve => setTimeout(() => resolve(lgm.report), 350)),
          ]) : await request;
          if (rev !== revision) return;
          if (stage) {
            const sample = isLgm || stage === "sample_run" || samples.some(s => s.gtin === row.gtin && s.serial === row.serial);
            track(sample ? "sample_run" : "real_run");
            if (!sample && r.valid) track("own_data_success");
            runTracked = true;
          }
          $("#pro-result").hidden = !stage;
          placePack();
          const count = r.checks.filter((x) => x.status === "pass").length;
          summaryCapture("single", count, r.checks.length);
          $("#score").textContent = count + " / 26 passed";
          $("#score").className = r.valid ? "" : "fail";
          $("#uri").textContent = r.gs1DigitalLink;
          $("#scope").textContent = r.scope.mandatory
            ? "Article 77 · Mandatory from 18 Feb 2027"
            : row.batteryCategory === "INDUSTRIAL" && row.ratedEnergyKwh > 0
              ? "Article 77 · Industrial packs at or below 2 kWh are outside scope"
              : "Outside mandatory scope or incomplete";

          if (quick) {
            $("#diagnosis").textContent = "LGM50 sample · Add the operator’s EORI and carbon footprint class before publishing.";
            $("#diagnosis").hidden = false;
            $("#verification").scrollIntoView({block:"start", behavior:"instant"});
          } else if (stage === "sample_run" && !r.valid)
            add(
              err,
              "p",
              "To fix DPP-05 in this draft, change the last GTIN digit from 5 to 0. The GS1 link updates as you type.",
            );
          for (const c of r.checks) {
            const el = add(
              $("#checks"),
              "div",
              c.id +
                " · " +
                c.field.replace(/([a-z])([A-Z])/g, "$1 $2") +
                " · " +
                (c.status === "pass" ? "✓" : c.message),
              "check " + c.status,
            );
            if (c.status !== "pass") err.append(el.cloneNode(true));
          }
          if (r.qrSvg) $("#qr").innerHTML = r.qrSvg;
          else $("#qr").textContent = "Fix errors to preview QR";
          const demo =
            r.valid &&
            samples.some((s) => JSON.stringify(s) === JSON.stringify(row));
          $("#demo").hidden = !demo;
          $("#demo").href = new URL(r.gs1DigitalLink, location.href).pathname;
          if ($("#svg")) {
            $("#svg").disabled = !r.qrSvg;
            $("#svg").onclick = () => {
              download(row.serial + ".svg", r.qrSvg, "image/svg+xml");
              noteExport("QR SVG");
            };
          }
          btn.disabled = !r.valid;
          btn.textContent =
            rows.length > 1
              ? "Publish " + rows.length + " passports →"
              : demo
                ? "Compile sample →"
                : "Compile & publish →";
        } catch (e) {
          if (rev === revision) {
            $("#score").textContent = "Check failed";
            err.textContent = e.message;
          }
        }
      },
      stage === "real_run" ? 180 : 0,
    );
  }
  const select = $("#sample");
  form.oninput = () => {
    select.selectedIndex = -1;
    update("real_run");
  };
  function preset(value) {
    select.value = value;
    rows = [];
    load(samples[value] || {}, value ? "sample_run" : null);
    $("#importMsg").textContent = "";
  }
  select.onchange = () => select.value === "lgm" ? $("#lgm").click() : preset(select.value);
  document.querySelectorAll("[data-preset]").forEach((button) => {
    button.onclick = () => {
      preset(button.dataset.preset);
      $("#verification").scrollIntoView({
        block: matchMedia("(max-width: 780px)").matches ? "start" : "nearest",
      });
    };
  });
  $("#importBtn").onclick = () => ($("#import").hidden = !$("#import").hidden);
  $("#file").onchange = async (e) =>
    ($("#raw").value = await e.target.files[0].text());
  for (const id of ["parse", "ai"])
    action(
      $("#" + id),
      async () => {
        rows = (
          await api("/api/extract", { text: $("#raw").value, ai: id === "ai" })
        ).rows;
        $("#sample").selectedIndex = -1;
        load(rows[0]);
        $("#importMsg").textContent =
          rows.length + " record(s) loaded. Editing the first record.";
      },
      $("#importMsg"),
    );
  action(
    btn,
    async () => {
      const row = values(form),
        demo = !$("#demo").hidden && rows.length <= 1;
      if (
        !demo &&
        !confirm(
          "Publish the public fields of " +
            Math.max(1, rows.length) +
            " record(s) at permanent QR URLs? Save the private tokens before leaving.",
        )
      )
        return;
      const result = await api("/api/compile", {
        rows: [row, ...rows.slice(1)],
      });
      if (!runTracked) track(demo ? "sample_run" : "real_run");
      runTracked = true;
      $("#pro-result").hidden = false;
      placePack();
      out.replaceChildren();
      if (result.results) {
        add(out, "button", "Download all records and private keys").onclick =
          () => {
            download("private-batch.json", result);
            noteExport("batch JSON");
          };
        return;
      }
      for (const [name, data, type] of [
        ["Public JSON-LD", result.tiers.public, "application/ld+json"],
        ["Registry JSON", result.registry],
        ["Annex XIII checks", result.annexXIII],
        ["QR SVG", result.qrSvg, "image/svg+xml"],
        ["Repair JSON-LD", result.tiers.legitimate_interest],
        ["Authority JSON-LD", result.tiers.authority],
        ["Private access tokens", result.accessTokens],
      ]) {
        if (data)
          add(out, "button", "↓ " + name, "secondary").onclick = () => {
            download(
              name +
                (type === "image/svg+xml"
                  ? ".svg"
                  : name.endsWith("LD")
                    ? ".jsonld"
                    : ".json"),
              data,
              type,
            );
            noteExport(name);
          };
      }
      add(out, "a", "Open hosted passport ↗").href = result.gs1DigitalLink;
      const link = add(out, "a", "");
      link.href = result.badgeUrl;
      const img = add(link, "img", "");
      img.alt = "Verification badge";
      img.src = new URL(result.badgeUrl).pathname;
      add(
        out,
        "code",
        '<img src="' + result.badgeUrl + '" alt="EU Battery Passport">',
      );
    },
    out,
  );
  const invite = $("#invitation");
  action(
    $("#invite"),
    async () => {
      const { url, receipt, token } = await api("/api/invite", {
        row: values(form),
      });
      invite.replaceChildren();
      add(
        invite,
        "p",
        "Share this single-use link with the supplier. It expires in 7 days. Keep this tab open to collect their response.",
      );
      add(invite, "a", url).href = url;
      const message = add(invite, "p", "");
      action(
        add(invite, "button", "Collect response", "secondary"),
        async () => {
          const result = await api("/api/v1/supplier/" + token, null, receipt);
          if (result.row) {
            rows = [];
            load(result.row);
            message.textContent = "Supplier data loaded.";
          } else message.textContent = "Waiting for supplier.";
        },
        message,
      );
    },
    invite,
  );
  update();
}
if ($("#supplier"))
  $("#supplier").onsubmit = async (e) => {
    e.preventDefault();
    try {
      await api("/api/v1" + location.pathname, values(e.target), null);
      e.target.hidden = true;
      $("#message").textContent = "Submission locked. You can close this tab.";
    } catch (e) {
      $("#message").textContent = e.message;
    }
  };
if ($("#check")) {
  let timer,
    version = 0;
  async function check() {
    const v = ++version,
      input = $("#input").value.trim(),
      target = $("#result");
    target.replaceChildren();
    summaryCapture("check");
    $("#check-offer").hidden = true;
    placePack();
    if (!input) return;
    try {
      const obj = input.startsWith("{") ? JSON.parse(input) : null;
      if ($("#input").defaultValue && !obj)
        throw Error("Paste a JSON-LD battery passport object.");
      const sample = input === $("#input").defaultValue || input === $("#input").placeholder;
      const r = await api("/api/check-url", { uri: obj ? obj["@id"] : input }, undefined, sample);
      if (v !== version) return;
      const errors = [...r.errors];
      if (obj) {
        if (!obj["@context"] || obj["@type"] !== "BatteryPassport")
          errors.push("Provide @context and BatteryPassport type.");
        if (
          obj.gtin !== r.gtin ||
          obj.serial !== r.serial ||
          (obj.batch || "") !== r.batch
        )
          errors.push("Identifiers must match @id.");
        for (const k of [
          "batteryCategory",
          "chemistry",
          "ratedCapacityAh",
          "nominalVoltageV",
          "ratedEnergyKwh",
          "carbonFootprintKgCo2ePerKwh",
          "ceMarked",
        ])
          if (obj[k] == null) errors.push("Missing " + k);
      }
      add(
        target,
        "p",
        errors.length
          ? errors.join(" ")
          : "✓ Valid " +
              (obj ? "passport structure and " : "") +
              "GS1 link · " +
              r.gtin +
              " · " +
              r.serial,
        errors.length ? "fail" : "pass",
      );
      track(sample ? "sample_run" : "real_run");
      summaryCapture("check", errors.length ? 0 : 1, 1);
      if (!sample && !errors.length) track("own_data_success");
      if (r.warnings.length) add(target, "p", r.warnings.join(" "), "warning");
    } catch (e) {
      if (v !== version) return;
      target.textContent = e.message;
    }
    $("#check-offer").hidden = false;
    placePack();
  }
  $("#input").oninput = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      check();
    }, 350);
  };
  $("#example").onclick = () => {
    clearTimeout(timer);
    $("#input").value = $("#input").defaultValue || $("#input").placeholder;
    check();
  };
  $("#check").onclick = () => {
    clearTimeout(timer);
    check();
  };
}
if ($("#activate"))
  action(
    $("#activate"),
    async () => {
      const key = $("#key").value.trim();
      const license = await api("/api/license", {}, key);
      if (license.pro || license.tier) {
        sessionStorage.setItem("pro", key);
        if (checkoutBanner) checkoutBanner.hidden = true;
        $("#message").textContent = "License active in this tab.";
      } else $("#message").textContent = "Key not recognised.";
    },
    $("#message"),
  );

for (const feedback of document.querySelectorAll?.(".price-feedback form") || []) {
  feedback.onsubmit = async (event) => {
    event.preventDefault();
    const button = feedback.querySelector("button");
    const status = feedback.nextElementSibling;
    if (button.disabled) return;
    button.disabled = true;
    status.textContent = "Sending…";
    try {
      const result = await api("/api/price-feedback", Object.fromEntries(new FormData(feedback)), null);
      if (!result.ok) throw Error();
      feedback.reset();
      feedback.hidden = true;
      status.textContent = "Thank you. We’ve received your feedback.";
    } catch (error) {
      status.textContent = error.message === "Enter a valid email address."
        ? error.message
        : "We couldn’t send your feedback. Please try again.";
    } finally {
      button.disabled = false;
    }
  };
}
