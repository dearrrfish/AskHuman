import { flushPromises, mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { i18n } from "../../i18n";
import type { DshSettingsProfile } from "../../lib/ipc";
import DshSettingsCard from "./DshSettingsCard.vue";

const api = vi.hoisted(() => ({
  status: vi.fn(),
  setAuthorized: vi.fn(),
}));

vi.mock("../../lib/ipc", () => ({
  dshSettingsStatus: api.status,
  dshSettingsSetAuthorized: api.setAuthorized,
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: vi.fn(async () => "/tmp/picked-profile"),
}));

function profile(over: Partial<DshSettingsProfile> = {}): DshSettingsProfile {
  return {
    profileDir: "/tmp/dsh/profile",
    directoryAvailable: true,
    authorized: false,
    connection: "unknown",
    takeover: "unavailable",
    ...over,
  };
}

describe("DshSettingsCard", () => {
  beforeEach(() => {
    i18n.global.locale.value = "en";
    api.status.mockReset();
    api.setAuthorized.mockReset();
  });

  it("loads known profiles and keeps authorization, connection and takeover distinct", async () => {
    api.status.mockResolvedValueOnce({ profiles: ["/tmp/dsh/profile"], selected: null });
    api.status.mockResolvedValueOnce({
      profiles: ["/tmp/dsh/profile"],
      selected: profile({
        authorized: true,
        connection: "connected",
        takeover: "available",
      }),
    });
    const wrapper = mount(DshSettingsCard, {
      props: { highlighted: false },
      global: { plugins: [i18n] },
    });
    await flushPromises();

    expect(api.status).toHaveBeenCalledWith(null);
    const select = wrapper.get("select");
    expect(select.findAll("option").map((option) => option.text()))
      .toEqual(["Choose a profile…", "/tmp/dsh/profile"]);
    expect(wrapper.find("dl").exists()).toBe(false);
    await select.setValue("/tmp/dsh/profile");
    await flushPromises();
    expect(api.status).toHaveBeenLastCalledWith("/tmp/dsh/profile");
    expect(wrapper.text()).toContain("Granted");
    expect(wrapper.text()).toContain("Connected");
    expect(wrapper.text()).toContain("Available for eligible sessions");
    expect(wrapper.text()).toContain("Delivery depends on which AskHuman channels");
    expect(wrapper.findAll(".dot").every((dot) => dot.classes().includes("on"))).toBe(true);
  });

  it("grants and revokes through the permission command when the daemon cannot report presence", async () => {
    api.status.mockResolvedValue({ profiles: [], selected: profile() });
    api.setAuthorized.mockResolvedValueOnce(profile({ authorized: true, takeover: "unknown" }));
    api.setAuthorized.mockResolvedValueOnce(profile());
    const wrapper = mount(DshSettingsCard, {
      props: { highlighted: true },
      global: { plugins: [i18n] },
    });
    await flushPromises();

    expect(wrapper.get("#integration-dsh").classes()).toContain("settings-target-highlight");
    expect(wrapper.text()).toContain("Not granted");
    expect(wrapper.text()).toContain("Unknown");
    expect(wrapper.text()).toContain("Unavailable");
    expect(wrapper.text()).not.toContain("Delivery depends");

    await wrapper.findAll("button").find((button) => button.text() === "Grant access")!.trigger("click");
    await flushPromises();
    expect(api.setAuthorized).toHaveBeenCalledWith("/tmp/dsh/profile", true);
    expect(wrapper.text()).toContain("Granted");
    expect(wrapper.text()).toContain("Revoke access");
    expect(wrapper.findAll("dd").map((badge) => badge.text())).toEqual(["Granted", "Unknown", "Unknown"]);

    await wrapper.get(".dsh-actions button").trigger("click");
    await flushPromises();
    expect(api.setAuthorized).toHaveBeenLastCalledWith("/tmp/dsh/profile", false);
    expect(wrapper.findAll("dd").map((badge) => badge.text())).toEqual(["Not granted", "Unknown", "Unavailable"]);
  });

  it("allows a missing registered directory to be revoked but not newly granted", async () => {
    api.status.mockResolvedValue({
      profiles: ["/tmp/missing"],
      selected: profile({ profileDir: "/tmp/missing", directoryAvailable: false, authorized: true }),
    });
    const wrapper = mount(DshSettingsCard, {
      props: { highlighted: false },
      global: { plugins: [i18n] },
    });
    await flushPromises();

    expect(wrapper.text()).toContain("The registered directory is missing or has moved.");
    expect(wrapper.findAll("button").some((button) => button.text() === "Revoke access")).toBe(true);
  });

  it("inspects a typed path or a native picker result without changing authorization", async () => {
    api.status.mockImplementation(async (path: string | null) => ({
      profiles: [],
      selected: path ? profile({ profileDir: path, connection: "disconnected" }) : null,
    }));
    const wrapper = mount(DshSettingsCard, {
      props: { highlighted: false },
      global: { plugins: [i18n] },
    });
    await flushPromises();

    const pathInput = wrapper.get("input");
    await pathInput.setValue("/tmp/typed-profile");
    await wrapper.get("form").trigger("submit");
    await flushPromises();
    expect(api.status).toHaveBeenLastCalledWith("/tmp/typed-profile");
    expect(wrapper.text()).toContain("Disconnected");

    await wrapper.get('form button[type="button"]').trigger("click");
    await flushPromises();
    expect(pathInput.element.value).toBe("/tmp/picked-profile");
    expect(wrapper.text()).not.toContain("Grant access");
    await wrapper.get("form").trigger("submit");
    await flushPromises();
    expect(api.status).toHaveBeenLastCalledWith("/tmp/picked-profile");
    expect(api.setAuthorized).not.toHaveBeenCalled();
  });

  it("reports read failures without leaving a stale profile on screen", async () => {
    api.status.mockRejectedValue("permission denied");
    const wrapper = mount(DshSettingsCard, {
      props: { highlighted: false },
      global: { plugins: [i18n] },
    });
    await flushPromises();

    expect(wrapper.get('[role="alert"]').text()).toContain("permission denied");
    expect(wrapper.text()).not.toContain("Grant access");
  });
});
