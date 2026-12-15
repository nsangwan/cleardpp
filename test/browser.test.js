import { expect, it, vi } from "vitest";

it.each([
  [
    { upgradeCta: "post_run_pro" },
    "https://buy.polar.sh/test",
    "post_run_pro",
    true,
    "",
  ],
  [{ opsUpgrade: "oem" }, "/pricing", "oem", false, "?internal=1"],
  [{}, "/pricing", "/pricing", false, ""],
  [{}, "https://buy.polar.sh/test", "https://buy.polar.sh/test", false, ""],
])(
  "delegates an upgrade click for %j %s",
  async (dataset, href, context, webdriver, search) => {
    vi.resetModules();
    const sendBeacon = vi.fn().mockReturnValue(true);
    const document = Object.assign(new EventTarget(), {
      querySelector: () => null,
    });
    try {
      vi.stubGlobal("document", document);
      vi.stubGlobal("location", {
        hostname: "dpp.pistacks.com",
        pathname: "/",
        search,
      });
      vi.stubGlobal("navigator", { sendBeacon, webdriver });
      await import("../public/app.js");
      const sharedClick = vi.fn();
      document.addEventListener("click", sharedClick);
      document.dispatchEvent(new Event("click"));
      expect(sendBeacon).not.toHaveBeenCalled();
      expect(sharedClick).toHaveBeenCalledOnce();
      const closest = vi.fn(() => ({ dataset, getAttribute: () => href }));
      Object.assign(document, { closest });
      const click = new Event("click", { cancelable: true });
      document.dispatchEvent(click);
      expect(closest).toHaveBeenCalledWith(
        '[data-upgrade-cta], [data-ops-upgrade], .upgrade, a[href*="buy.polar.sh"], a[href*="/pricing"]',
      );
      expect(click.defaultPrevented).toBe(false);
      expect(sharedClick).toHaveBeenCalledOnce();
      expect(sendBeacon).toHaveBeenCalledOnce();
      const [url, body] = sendBeacon.mock.calls[0];
      expect(url).toBe("https://ops.pistacks.com/v1/beacon");
      expect(JSON.parse(body)).toEqual({
        app: "cleardpp",
        kind: "funnel",
        route: "/",
        stage: "upgrade_click",
        context,
        isInternal: webdriver || !!search,
      });
    } finally {
      vi.unstubAllGlobals();
    }
  },
);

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
    const body = JSON.stringify({ stage: "upgrade_click", context: "shared" });
    navigator.sendBeacon(
      legacy,
      new Blob([body], { type: "application/json" }),
    );
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    expect(fetch.mock.calls[1][1].body).toBe(body);
  } finally {
    vi.unstubAllGlobals();
  }
});
