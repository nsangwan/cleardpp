// The shared beacon sends JSON with credentials by default. The collector
// supports anonymous CORS only. Keep all other beacon traffic untouched.
if (navigator.sendBeacon) {
  const send = navigator.sendBeacon.bind(navigator);
  navigator.sendBeacon = (url, body) => {
    // The shared script can still target the old collector during rollout.
    const endpoint = "https://ops.pistacks.com/v1/beacon";
    if (url !== endpoint && url !== "https://ops.preps.in/v1/beacon")
      return send(url, body);
    if (!["cleardpp.pistacks.com", "dpp.pistacks.com"].includes(location.hostname)) return true;
    // app.js runs before the shared beacon and checks tab and header markers.
    if (globalThis.isInternalTraffic?.()) return true;
    if (body instanceof Blob && body.type === "application/json")
      body.text().then(post).catch(() => {});
    else post(body);
    return true;
    function post(body) {
      let event;
      try { event = JSON.parse(body); } catch { return; }
      if (!event || event.stage === "upgrade_click") return;
      const funnel = event.kind === "funnel";
      fetch(funnel ? "/api/funnel" : endpoint, {
        method: "POST",
        body: funnel ? JSON.stringify({
          stage: event.stage, route: event.route, context: event.context,
          referrer: event.referrer ? new URL(event.referrer).origin : undefined,
        }) : body,
        credentials: "omit",
        keepalive: true,
        mode: funnel ? "cors" : "no-cors",
      }).catch(() => {});
    }
  };
}
