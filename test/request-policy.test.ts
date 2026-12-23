/**
 * 非沙盒请求策略的实例语义：每个扩展入口一份（pi 给每个入口单独建 jiti 实例，
 * 模块级状态不跨入口共享），传入 pi.events 的实例之间靠广播保持同步。
 */
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";

import { createRequestPolicy, REQUEST_POLICY_CHANNEL } from "../src/lib/request-policy.js";

describe("createRequestPolicy", () => {
  it("asks for approval by default", () => {
    const policy = createRequestPolicy();

    expect(policy.mode()).toBe("ask");
    expect(policy.deniesRequests()).toBe(false);
    expect(policy.yoloRequests()).toBe(false);
  });

  it("keeps instances independent when no event bus is given", () => {
    const owner = createRequestPolicy();
    const other = createRequestPolicy();

    owner.setMode("deny");

    expect(owner.deniesRequests()).toBe(true);
    expect(other.deniesRequests()).toBe(false);
  });

  it("mirrors changes to every instance sharing the event bus", () => {
    const bus = createEventBus();
    const bwrap = createRequestPolicy(bus);
    const webFetch = createRequestPolicy(bus);

    bwrap.setMode("deny");
    expect(webFetch.deniesRequests()).toBe(true);

    bwrap.setMode("yolo");
    expect(webFetch.yoloRequests()).toBe(true);
    expect(webFetch.deniesRequests()).toBe(false);

    bwrap.setMode("ask");
    expect(webFetch.mode()).toBe("ask");
  });

  it("accepts a valid broadcast from another entry", () => {
    const bus = createEventBus();
    const policy = createRequestPolicy(bus);

    bus.emit(REQUEST_POLICY_CHANNEL, { requestPolicy: "yolo" });

    expect(policy.yoloRequests()).toBe(true);
  });

  it("ignores malformed broadcasts", () => {
    const bus = createEventBus();
    const policy = createRequestPolicy(bus);
    policy.setMode("deny");

    for (const payload of [
      null,
      42,
      "deny",
      {},
      { requestPolicy: "auto" },
      { denyRequests: true },
    ]) {
      bus.emit(REQUEST_POLICY_CHANNEL, payload);
    }

    expect(policy.mode()).toBe("deny");
  });
});
