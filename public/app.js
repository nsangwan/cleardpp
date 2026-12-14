const $ = (s) => document.querySelector(s);
function track(stage) {
  if (location.hostname === "dpp.preps.in" && !$("#supplier"))
    navigator.sendBeacon?.(
      "https://ops.preps.in/v1/beacon",
      JSON.stringify({
        app: "cleardpp",
        kind: "funnel",
        stage,
        route: location.pathname,
      }),
    );
}
document
  .querySelectorAll(".upgrade")
  .forEach((a) => (a.onclick = () => track("upgrade_click")));
async function api(path, body, key = sessionStorage.getItem("pro")) {
  const response = await fetch(path, {
    method: body ? "POST" : "GET",
    headers: {
      "Content-Type": "application/json",
      ...(key ? { Authorization: "Bearer " + key } : {}),
    },
    body: JSON.stringify(body),
  });
  const result = await response.json();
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
if ($("#data")) {
  const form = $("#data"),
    samples = JSON.parse($("#samples").textContent),
    out = $("#output"),
    err = $("#errors"),
    btn = $("#compile");
  let rows = [],
    revision = 0,
    timer;
  form.onsubmit = (e) => e.preventDefault();
  function load(row) {
    for (const input of form.querySelectorAll("input")) {
      if (input.type === "checkbox") input.checked = row[input.name] === true;
      else input.value = row[input.name] ?? "";
    }
    update();
  }
  function update() {
    const rev = ++revision;
    clearTimeout(timer);
    btn.disabled = true;
    out.replaceChildren();
    err.replaceChildren();
    $("#demo").hidden = true;
    $("#qr").replaceChildren();
    timer = setTimeout(async () => {
      try {
        const row = values(form),
          r = await api("/api/verify", { row });
        if (rev !== revision) return;
        const count = r.checks.filter((x) => x.status === "pass").length;
        $("#score").textContent = count + " / 26 passed";
        $("#score").className = r.valid ? "" : "fail";
        $("#uri").textContent = r.gs1DigitalLink;
        $("#scope").textContent = r.scope.mandatory
          ? "Article 77 · Mandatory from 18 Feb 2027"
          : "Outside mandatory scope or incomplete";
        $("#checks").replaceChildren();
        for (const c of r.checks) {
          const el = add(
            $("#checks"),
            "div",
            c.id +
              " · " +
              c.field +
              " · " +
              (c.status === "pass" ? "✓" : c.message),
            "check " + c.status,
          );
          if (c.status !== "pass") err.append(el.cloneNode(true));
        }
        if (r.qrSvg) $("#qr").innerHTML = r.qrSvg;
        const demo = samples
          .slice(0, 2)
          .some((s) => JSON.stringify(s) === JSON.stringify(row));
        $("#demo").hidden = !demo;
        $("#demo").href = new URL(r.gs1DigitalLink, location.href).pathname;
        btn.disabled = !r.valid;
        btn.textContent =
          rows.length > 1
            ? "Publish " + rows.length + " passports →"
            : demo
              ? "Compile sample →"
              : "Compile & publish →";
      } catch (e) {
        if (rev === revision) err.textContent = e.message;
      }
    }, 180);
  }
  form.oninput = update;
  $("#sample").onchange = (e) => {
    rows = [];
    load(samples[e.target.value] || {});
    $("#importMsg").textContent = "";
  };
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
      track(demo ? "sample_run" : "real_run");
      out.replaceChildren();
      if (result.results) {
        add(out, "button", "Download all records and private keys").onclick =
          () => download("private-batch.json", result);
        return;
      }
      for (const [name, data, type] of [
        ["Public JSON-LD", result.tiers.public, "application/ld+json"],
        ["Registry JSON", result.registry],
        ["QR SVG", result.qrSvg, "image/svg+xml"],
        ["Repair JSON-LD", result.tiers.legitimate_interest],
        ["Authority JSON-LD", result.tiers.authority],
        ["Private access tokens", result.accessTokens],
      ]) {
        if (data)
          add(out, "button", "↓ " + name, "secondary").onclick = () =>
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
    if (!input) return;
    try {
      const obj = input.startsWith("{") ? JSON.parse(input) : null;
      const r = await api("/api/check-url", { uri: obj ? obj["@id"] : input });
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
      if (r.warnings.length) add(target, "p", r.warnings.join(" "), "warning");
    } catch (e) {
      target.textContent = e.message;
    }
  }
  $("#input").oninput = () => {
    clearTimeout(timer);
    timer = setTimeout(check, 350);
  };
  $("#example").onclick = () => {
    $("#input").value = $("#input").placeholder;
    track("sample_run");
    check();
  };
  $("#check").onclick = () => {
    track("real_run");
    check();
  };
}
if ($("#activate"))
  action(
    $("#activate"),
    async () => {
      const key = $("#key").value.trim();
      if ((await api("/api/license", {}, key)).pro) {
        sessionStorage.setItem("pro", key);
        $("#message").textContent = "Pro active in this tab.";
      } else $("#message").textContent = "Key not recognised.";
    },
    $("#message"),
  );
