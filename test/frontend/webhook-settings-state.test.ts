import { describe, expect, it } from "vitest";
import {
  type WebhookView,
  webhookViewReducer,
} from "../../src/frontend/webhook-settings-state";

const status = (configured: boolean) => ({
  ok: true as const,
  result: { connection: "incoming-1", configured },
});

describe("webhook settings view reducer", () => {
  it("views the latest loaded status, or the failure code", () => {
    const loading: WebhookView = { phase: "loading" };
    expect(
      webhookViewReducer(loading, { type: "loaded", status: status(true) }),
    ).toEqual({ phase: "viewing", configured: true });
    expect(
      webhookViewReducer(loading, {
        type: "loaded",
        status: { ok: false, code: -32001 },
      }),
    ).toEqual({ phase: "failed", code: -32001 });
    expect(
      webhookViewReducer({ phase: "failed", code: -32603 }, { type: "reload" }),
    ).toEqual(loading);
  });

  it("ignores a late status read while editing or saving", () => {
    const configured: WebhookView = { phase: "viewing", configured: true };
    const editing = webhookViewReducer(configured, {
      type: "edit",
      mode: "replace",
    });
    const saving = webhookViewReducer(editing, { type: "save" });
    for (const view of [editing, saving]) {
      expect(
        webhookViewReducer(view, { type: "loaded", status: status(false) }),
      ).toBe(view);
    }
  });

  it("edits a configured webhook and cancelling returns to viewing", () => {
    const viewing: WebhookView = { phase: "viewing", configured: true };
    for (const mode of ["replace", "remove"] as const) {
      const editing = webhookViewReducer(viewing, { type: "edit", mode });
      expect(editing).toEqual({ phase: "editing", mode });
      expect(webhookViewReducer(editing, { type: "cancel" })).toEqual(viewing);
    }
    const unconfigured: WebhookView = { phase: "viewing", configured: false };
    expect(
      webhookViewReducer(unconfigured, { type: "edit", mode: "remove" }),
    ).toBe(unconfigured);
  });

  describe("saving", () => {
    const unconfigured: WebhookView = { phase: "viewing", configured: false };
    const replacing: WebhookView = { phase: "editing", mode: "replace" };
    const removing: WebhookView = { phase: "editing", mode: "remove" };
    const invalid = { ok: false as const, code: -32602 };

    it("saves from the form or the removal confirmation", () => {
      expect(webhookViewReducer(unconfigured, { type: "save" })).toEqual({
        phase: "saving",
        mode: "configure",
      });
      expect(webhookViewReducer(replacing, { type: "save" })).toEqual({
        phase: "saving",
        mode: "replace",
      });
      expect(webhookViewReducer(removing, { type: "save" })).toEqual({
        phase: "saving",
        mode: "remove",
      });
      const configured: WebhookView = { phase: "viewing", configured: true };
      expect(webhookViewReducer(configured, { type: "save" })).toBe(configured);
    });

    it("finishing a save views the latest status", () => {
      const saving = (from: WebhookView) =>
        webhookViewReducer(from, { type: "save" });
      expect(
        webhookViewReducer(saving(unconfigured), {
          type: "saved",
          status: status(true),
        }),
      ).toEqual({ phase: "viewing", configured: true });
      expect(
        webhookViewReducer(saving(removing), {
          type: "saved",
          status: status(false),
        }),
      ).toEqual({ phase: "viewing", configured: false });
      expect(
        webhookViewReducer(saving(replacing), {
          type: "saved",
          status: { ok: false, code: -32010 },
        }),
      ).toEqual({ phase: "failed", code: -32010 });
      expect(
        webhookViewReducer(saving(removing), {
          type: "saved",
          status: invalid,
        }),
      ).toEqual({ phase: "failed", code: -32602 });
    });

    it("returns rejected input to the form it came from", () => {
      for (const from of [unconfigured, replacing]) {
        const saving = webhookViewReducer(from, { type: "save" });
        expect(
          webhookViewReducer(saving, { type: "saved", status: invalid }),
        ).toEqual(from);
      }
    });

    it("ignores other actions until the save finishes", () => {
      const saving = webhookViewReducer(replacing, { type: "save" });
      for (const action of [
        { type: "save" },
        { type: "cancel" },
        { type: "edit", mode: "remove" },
      ] as const)
        expect(webhookViewReducer(saving, action)).toBe(saving);
      expect(
        webhookViewReducer(replacing, { type: "saved", status: status(true) }),
      ).toBe(replacing);
    });
  });
});
