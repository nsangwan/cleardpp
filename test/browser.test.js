import { expect, it, vi } from "vitest";

it("stops the delegated click and sends one anonymous upgrade beacon", async () => {
  const cta = { dataset: { upgradeCta: "post-verify-result" } };
  const sendBeacon = vi.fn();
  const stopPropagation = vi.fn();
  try {
    vi.stubGlobal("document", {
      querySelector: () => null,
      querySelectorAll: (selector) => (selector === ".upgrade" ? [cta] : []),
    });
    vi.stubGlobal("location", { hostname: "dpp.pistacks.com", pathname: "/" });
    vi.stubGlobal("navigator", { sendBeacon });
    await import("../public/app.js");
    cta.onclick({ stopPropagation });
    expect(stopPropagation).toHaveBeenCalledOnce();
    expect(sendBeacon).toHaveBeenCalledOnce();
    const [url, body] = sendBeacon.mock.calls[0];
    expect(url).toBe("https://ops.pistacks.com/v1/beacon");
    expect(JSON.parse(body)).toEqual({
      app: "cleardpp",
      kind: "funnel",
      route: "/",
      stage: "upgrade_click",
      cta: "post-verify-result",
    });
  } finally {
    vi.unstubAllGlobals();
  }
});

it("routes the shared script's legacy beacon to the new collector only in production", async () => {
  const sendBeacon = vi.fn();
  const fetch = vi.fn().mockResolvedValue(undefined);
  const legacy = "https://ops.preps.in/v1/beacon";
  try {
    vi.stubGlobal("navigator", { sendBeacon });
    vi.stubGlobal("fetch", fetch);
    vi.stubGlobal("location", { hostname: "localhost" });
    await import("../public/metrics.js");
    navigator.sendBeacon(legacy, "{}");
    expect(fetch).not.toHaveBeenCalled();
    location.hostname = "dpp.pistacks.com";
    navigator.sendBeacon(legacy, "{}");
    expect(sendBeacon).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      "https://ops.pistacks.com/v1/beacon",
      expect.objectContaining({ body: "{}", credentials: "omit" }),
    );
  } finally {
    vi.unstubAllGlobals();
  }
});
