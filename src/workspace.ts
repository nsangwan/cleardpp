import type { Tier } from "./pro";
type Access = boolean | "pack49" | "starter29";
import { DurableObject } from "cloudflare:workers";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { hash, pick } from "./compiler";
import { supplierFields, type Row } from "./samples";
import { sendPaid } from "./opsTelemetry";
import { verify } from "./verifier";
const secret = () => randomBytes(32).toString("hex");
type Entry = { v: string };
export class DppWorkspaceDO extends DurableObject<Env> {
  private sql = this.ctx.storage.sql;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS state(k TEXT PRIMARY KEY,v TEXT NOT NULL)",
    );
    if (!this.get("secret")) this.put("secret", secret());
  }
  private get(k: string): Row | undefined {
    const v = this.sql
      .exec<Entry>("SELECT v FROM state WHERE k=?", k)
      .toArray()[0]?.v;
    return v && JSON.parse(v);
  }
  private put(k: string, v: unknown) {
    this.sql.exec(
      "INSERT OR REPLACE INTO state VALUES(?,?)",
      k,
      JSON.stringify(v),
    );
  }
  recordLicense(
    id: string,
    timestamp: number,
    revoked: boolean,
    subMsNanos = 0,
    orderId?: string,
    subscriptionId?: string,
  ) {
    const key = "license:" + id;
    const last = this.get(key);
    // Older records only stored epoch milliseconds.
    const order = last
      ? timestamp - last.timestamp || subMsNanos - (last.subMsNanos ?? 0)
      : 1;
    // A retry cannot undo a newer event. Revocation wins a timestamp tie.
    if (order > 0 || (order === 0 && revoked && !last?.revoked))
      this.put(key, {
        timestamp,
        subMsNanos,
        revoked,
        orderId: orderId ?? last?.orderId,
        subscriptionId: subscriptionId ?? last?.subscriptionId,
      });
    else if (
      last &&
      !last.orderId &&
      !last.subscriptionId &&
      (orderId || subscriptionId)
    )
      // Backfill legacy rows without rolling back their authorization decision.
      this.put(key, { ...last, orderId, subscriptionId });
  }
  async recordOrder(
    id: string,
    subscriptionId: string | undefined,
    created: number,
    refunded: boolean,
    totalAmountCents?: number,
    tier: Tier = "pro",
  ) {
    const countPurchase =
      !refunded &&
      Number.isSafeInteger(totalAmountCents) &&
      totalAmountCents !== undefined &&
      totalAmountCents > 0;
    // Arm recovery before committing the order and its pending event together.
    if (
      countPurchase &&
      !this.get("order:" + id) &&
      (await this.ctx.storage.getAlarm()) === null
    )
      await this.ctx.storage.setAlarm(Date.now() + 60000);
    return this.ctx.storage.transactionSync(() => {
      const key = "order:" + id;
      const last = this.get(key);
      if (
        last &&
        ((last.tier ?? "pro") !== tier ||
          (last.subscriptionId && last.subscriptionId !== subscriptionId))
      ) {
        this.put(key, { ...last, conflict: true });
        if (last.subscriptionId) {
          const sub = "subscription:" + last.subscriptionId;
          this.put(sub, { ...this.get(sub), conflict: true });
        }
        return false;
      }
      if (last?.refunded || (last && !refunded)) return false;
      this.put(key, { refunded, tier, subscriptionId });
      // Renewals supersede older invoices, regardless of webhook delivery order.
      if (subscriptionId) {
        const sub = "subscription:" + subscriptionId;
        const latest = this.get(sub);
        if (
          latest &&
          latest.created === created &&
          (latest.tier ?? "pro") !== tier
        ) {
          this.put(sub, { ...latest, conflict: true });
          return false;
        }
        if (
          !latest ||
          created > latest.created ||
          (created === latest.created && refunded)
        )
          this.put(sub, { created, refunded, tier });
      }
      if (!countPurchase) return false;
      this.put("paid:" + id, {
        totalAmountCents,
        retryAfter: Date.now() + 60000,
      });
      return true;
    });
  }
  // Both alarms and webhook retries enter the same per-order claim.
  // Only the pending row survives eviction, so a crash leaves it retryable.
  private sending = new Map<string, Promise<boolean>>();
  async deliverPaid(id: string): Promise<boolean> {
    const key = "paid:" + id;
    const pending = this.get(key);
    if (!pending) return true;
    const order = this.get("order:" + id);
    const { totalAmountCents } = pending;
    // Legacy pending rows lack verified totals. Never infer one from the tier.
    if (
      !id.trim() ||
      !order?.tier ||
      order.conflict ||
      order.refunded ||
      !Number.isSafeInteger(totalAmountCents) ||
      totalAmountCents <= 0
    ) {
      this.sql.exec("DELETE FROM state WHERE k=?", key);
      return true;
    }
    const active = this.sending.get(id);
    if (active) return active;
    const attempt = sendPaid(hash(id), totalAmountCents, order.tier).then(
      (ok) => {
        if (ok) this.sql.exec("DELETE FROM state WHERE k=?", key);
        return ok;
      },
    );
    this.sending.set(id, attempt);
    try {
      return await attempt;
    } finally {
      this.sending.delete(id);
    }
  }
  async alarm() {
    // Recover interrupted webhooks and collector outages without asking Polar
    // to replay entitlement changes. Only one pending item per order.
    const pending = this.sql
      .exec<{ k: string }>("SELECT k FROM state WHERE k GLOB 'paid:*' LIMIT 10")
      .toArray();
    if (!pending.length) return;
    await this.ctx.storage.setAlarm(Date.now() + 300000);
    for (const { k } of pending) {
      const entry = this.get(k);
      if (!entry || entry.retryAfter > Date.now()) continue;
      await this.deliverPaid(k.slice(5));
    }
  }
  entitlement(
    id: string,
    requireOrder: boolean,
  ): { tier: Tier; scope?: string } | false {
    const grant = this.get("license:" + id);
    if (grant?.revoked) return false;
    const scope = grant?.subscriptionId
      ? "subscription:" + grant.subscriptionId
      : grant?.orderId && "order:" + grant.orderId;
    const source = scope && this.get(scope);
    if (!source) return requireOrder ? false : { tier: "pro" };
    if (source.refunded || source.conflict) return false;
    if (grant?.subscriptionId && grant.orderId) {
      const order = this.get("order:" + grant.orderId);
      if (
        order?.conflict ||
        (order?.subscriptionId &&
          order.subscriptionId !== grant.subscriptionId) ||
        (order?.tier && !order.subscriptionId)
      )
        return false;
    }
    return { tier: source.tier ?? "pro", scope };
  }
  revoked(id: string) {
    return !this.entitlement(id, false);
  }
  reserve(id: string, ai: boolean, pro: Access, n = 1) {
    const k = [
      ai ? "ai" : "compile",
      !ai && pro === "pack49" ? "pack49" : new Date().toISOString().slice(0, 7),
      id,
    ].join(":");
    const used = this.get(k)?.used ?? 0;
    const allowance =
      pro === true ? (ai ? 100 : Infinity) : pro && !ai ? 25 : 2;
    if (used + n > allowance) return false;
    this.put(k, { used: used + n });
    return true;
  }
  publish(
    id: string,
    pro: Access,
    rows: Row[],
  ): { error: string; status: number } | { tokens: Row[] } {
    const keys = rows.map(
      (r) => "passport:" + r.gtin.padStart(14, "0") + "/" + r.serial,
    );
    if (new Set(keys).size !== keys.length || keys.some((k) => this.get(k)))
      return {
        error: "GTIN and serial already published. Use a unique serial.",
        status: 409,
      };
    return this.ctx.storage.transactionSync(() => {
      if (!this.reserve(id, false, pro, rows.length))
        return {
          error:
            pro === "pack49"
              ? "25-SKU pack allowance reached."
              : "Monthly passport allowance reached.",
          status: 429,
        };
      const tokens = rows.map((row, i) => {
        const authority = secret(),
          legitimate_interest = secret();
        this.put(keys[i], {
          row,
          authority: hash(authority),
          legitimate_interest: hash(legitimate_interest),
        });
        return { authority, legitimate_interest };
      });
      return { tokens };
    });
  }
  read(key: string, token: string) {
    const rec = this.get("passport:" + key);
    if (!rec) return null;
    return {
      row: rec.row as Row,
      access:
        hash(token) === rec.authority
          ? 2
          : hash(token) === rec.legitimate_interest
            ? 1
            : 0,
    };
  }
  private sign(id: string) {
    return createHmac("sha256", String(this.get("secret")))
      .update(id)
      .digest("hex");
  }
  invite(row: Row) {
    const id = crypto.randomUUID(),
      receipt = secret();
    this.put("invite:" + id, {
      row,
      expires: Date.now() + 604800000,
      receipt: hash(receipt),
    });
    return { token: id + "." + this.sign(id), receipt };
  }
  supplier(
    token: string,
    data?: Row,
    receipt?: string,
  ): { status: number; body: Row } {
    const [id, sig, ...rest] = token.split(".");
    const record = this.get("invite:" + id);
    if (
      !record ||
      rest.length ||
      !/^[a-f0-9]{64}$/.test(sig) ||
      !timingSafeEqual(Buffer.from(sig), Buffer.from(this.sign(id))) ||
      record.expires <= Date.now()
    )
      return { status: 404, body: { error: "Invalid or expired link." } };
    if (receipt && hash(receipt) === record.receipt)
      return {
        status: 200,
        body: record.locked ? { row: record.row } : { pending: true },
      };
    if (record.locked)
      return { status: 410, body: { error: "Already submitted." } };
    if (!data)
      return {
        status: 200,
        body: { fields: supplierFields, model: record.row.model },
      };
    const row = { ...record.row, ...pick(data, supplierFields) };
    const report = verify(row);
    if (!report.valid || supplierFields.some((k) => !Object.hasOwn(data, k)))
      return {
        status: 422,
        body: {
          error: "Complete all supplier fields and resolve failed checks.",
          checks: report.checks.filter((c) => c.status === "fail"),
        },
      };
    this.put("invite:" + id, { ...record, row, locked: true });
    return { status: 200, body: { locked: true } };
  }
}
