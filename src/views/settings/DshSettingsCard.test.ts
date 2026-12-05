import { DOMWrapper, enableAutoUnmount, flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { i18n } from "../../i18n";
import type { DshSettingsProfile, DshTakeoverCatalogRequest, DshTakeoverChange, DshTakeoverSnapshot } from "../../lib/ipc";
import DshSettingsCard from "./DshSettingsCard.vue";
import { revealSettingsTarget } from "./reveal";

const { invoke, openDirectory } = vi.hoisted(() => ({
  invoke: vi.fn(),
  openDirectory: vi.fn<() => Promise<string | null>>(async () => "/tmp/picked-profile"),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: openDirectory }));

enableAutoUnmount(afterEach);

const path = "/tmp/dsh/profile";
const otherPath = "/tmp/dsh/other";
const sessions = [{ sessionId: "session-123", title: "Review layout", workspace: "/tmp/workspace" }];

function profile(overrides: Partial<DshSettingsProfile> = {}): DshSettingsProfile {
  return {
    profileDir: path,
    directoryAvailable: true,
    authorized: true,
    connection: "connected",
    takeover: "unavailable",
    ...overrides,
  };
}

function snapshot(overrides: Partial<DshTakeoverSnapshot["config"]> = {}): DshTakeoverSnapshot {
  return { revision: "revision-1", config: { enabled: false, sessionIds: null, confirmStop: false, ...overrides }, sessions };
}

const bundlePath = "/tmp/askhuman-dsh-0.2.2-test.tgz";
const api = {
  exportBundle: vi.fn(async () => bundlePath),
  status: vi.fn(async (profileDir: string | null) => ({
    profiles: [path, otherPath],
    selected: profileDir ? profile({ profileDir }) : null,
  })),
  setAuthorized: vi.fn(async (_profileDir: string, authorized: boolean) => profile({ authorized })),
  takeover: vi.fn(async (_profileDir: string, change: DshTakeoverChange | null, catalog?: DshTakeoverCatalogRequest) => {
    if (change) { return { ...change, revision: "revision-2", sessions }; }
    return catalog?.sessionIds === undefined ? snapshot() : {
      ...snapshot(), sessions: sessions.filter((session) => catalog.sessionIds?.includes(session.sessionId)),
    };
  }),
};

async function render(highlighted = false) {
  const wrapper = mount(DshSettingsCard, { attachTo: document.body, props: { highlighted }, global: { plugins: [i18n] } });
  await flushPromises();
  return wrapper;
}

const tag = (wrapper: VueWrapper) => wrapper.get(".agent-head .status-tag").text();
const buttons = (wrapper: VueWrapper) => wrapper.get(".dsh-segmented").findAll("button");
const save = (wrapper: VueWrapper) => wrapper.get<HTMLButtonElement>(".dsh-actions .btn-primary");
const pickerTrigger = (wrapper: VueWrapper) => wrapper.get<HTMLButtonElement>(".dsh-session-summary button");
const picker = () => {
  const dialog = document.querySelector<HTMLDialogElement>(".dsh-picker[open]");
  if (!dialog) { throw new Error("Expected an open session picker"); }
  return new DOMWrapper(dialog);
};

async function openPicker(wrapper: VueWrapper) {
  await pickerTrigger(wrapper).trigger("click");
  await flushPromises();
  return picker();
}

async function setSearch(query: string) {
  await picker().get("input[type='search']").setValue(query);
  await vi.advanceTimersByTimeAsync(200);
  await flushPromises();
}

async function chooseProfile(wrapper: VueWrapper, profileDir = path) {
  await wrapper.get("select").setValue(profileDir);
  await flushPromises();
}

async function dispatchFocus() {
  window.dispatchEvent(new Event("focus"));
  await flushPromises();
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("DshSettingsCard", () => {
  beforeEach(() => {
    i18n.global.locale.value = "en";
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.clearAllMocks();
    invoke.mockImplementation((command, args) => {
      switch (command) {
        case "dsh_settings_status": return api.status(args.profileDir).then((status) => ({
          ...status, bundleVersion: "0.2.2", bundleRuntime: "0.2.2-rc.5",
        }));
        case "dsh_settings_export_bundle": return api.exportBundle();
        case "dsh_settings_set_authorized": return api.setAuthorized(args.profileDir, args.authorized);
        case "dsh_settings_takeover": return "catalog" in args
          ? api.takeover(args.profileDir, args.change, args.catalog)
          : api.takeover(args.profileDir, args.change);
        default: throw new Error(`Unexpected IPC command ${command}`);
      }
    });
  });

  afterEach(() => { vi.useRealTimers(); });

  it("shows the profile picker in the folded header and reveals the details on a Settings jump", async () => {
    const wrapper = await render();
    expect(invoke).toHaveBeenCalledWith("dsh_settings_status", { profileDir: null });
    expect(wrapper.find('.agent-head [data-badge="dsh"]').exists()).toBe(true);
    expect(wrapper.get('label[for="dsh-profile-select"]').text()).toBe("DSH profile");
    expect(wrapper.get(".agent-head select").findAll("option").map((option) => option.text()))
      .toEqual(["Choose a profile…", "profile", "other", "Choose another directory…"]);
    expect(tag(wrapper)).toBe("No profile selected");
    expect(wrapper.get(".agent-disclosure").attributes("aria-expanded")).toBe("false");
    expect(wrapper.get(".agent-details").isVisible()).toBe(false);
    await revealSettingsTarget(wrapper.element);
    expect(wrapper.get(".agent-disclosure").attributes("aria-expanded")).toBe("true");
    expect(wrapper.get(".agent-details").isVisible()).toBe(true);
    await wrapper.get(".agent-disclosure").trigger("click");
    expect(wrapper.get(".agent-details").isVisible()).toBe(false);
  });

  it("exports the bundled plugin before any profile is connected", async () => {
    const wrapper = await render(true);
    expect(wrapper.get(".dsh-bundle").text()).toContain("Bundled AskHuman plugin 0.2.2");
    expect(api.exportBundle).not.toHaveBeenCalled();
    await wrapper.get(".dsh-bundle button").trigger("click");
    await flushPromises();
    expect(invoke).toHaveBeenCalledWith("dsh_settings_export_bundle");
    expect(wrapper.get<HTMLInputElement>(".dsh-bundle-path").element.value).toBe(bundlePath);
    expect(api.setAuthorized).not.toHaveBeenCalled();
    expect(api.takeover).not.toHaveBeenCalled();
  });

  it("shows a replacement path only when the selected profile has a different package version", async () => {
    api.status.mockResolvedValueOnce({ profiles: [path, otherPath], selected: null });
    api.status.mockResolvedValueOnce({ profiles: [path, otherPath], selected: profile({ installedBundleVersion: "0.2.1" }) });
    api.status.mockResolvedValueOnce({ profiles: [path, otherPath], selected: profile({ profileDir: otherPath, installedBundleVersion: "0.2.2" }) });
    const wrapper = await render(true);
    await chooseProfile(wrapper);
    expect(wrapper.get(".dsh-bundle").text()).toContain("Installed 0.2.1");
    expect(wrapper.get(".dsh-bundle button").text()).toBe("Copy package path");
    await chooseProfile(wrapper, otherPath);
    expect(wrapper.get(".dsh-bundle").text()).toContain("Installed 0.2.2");
    expect(wrapper.find(".dsh-bundle button").exists()).toBe(false);
  });

  it("shows full directories for duplicate basenames without a duplicate control in details", async () => {
    const duplicatePath = "/tmp/another-host/profile";
    api.status.mockResolvedValueOnce({ profiles: [path, duplicatePath, otherPath], selected: profile() });
    const wrapper = await render(true);
    expect(wrapper.get(".agent-head select").findAll("option").map((option) => option.text()))
      .toEqual(["Choose a profile…", path, duplicatePath, "other", "Choose another directory…"]);
    expect(wrapper.get("select").attributes("title")).toBe(path);
    expect(wrapper.find("#dsh-profile-path").exists()).toBe(false);
    expect(wrapper.find(".dsh-profile-feedback button").exists()).toBe(false);
  });

  it("keeps authorization, connection, and takeover distinct and loads only from a granted, connected profile", async () => {
    api.status.mockResolvedValueOnce({ profiles: [path], selected: null });
    api.status.mockResolvedValueOnce({ profiles: [path], selected: profile({ authorized: false, connection: "unknown" }) });
    api.setAuthorized.mockResolvedValueOnce(profile({ connection: "disconnected" }));
    api.status.mockResolvedValueOnce({ profiles: [path], selected: profile() });
    const wrapper = await render(true);
    expect(wrapper.classes()).toContain("settings-target-highlight");

    await chooseProfile(wrapper);
    expect(tag(wrapper)).toBe("Awaiting authorization");
    expect(api.takeover).not.toHaveBeenCalled();
    await wrapper.get(".dsh-authorize").trigger("click");
    await flushPromises();
    expect(invoke).toHaveBeenCalledWith("dsh_settings_set_authorized", { profileDir: path, authorized: true });
    expect(tag(wrapper)).toBe("Disconnected");
    expect(wrapper.text()).toContain("Granted");
    expect(api.takeover).not.toHaveBeenCalled();

    const retry = wrapper.get(".dsh-profile-feedback button");
    expect(retry.text()).toBe("Retry");
    await retry.trigger("click");
    await flushPromises();
    expect(invoke).toHaveBeenCalledWith("dsh_settings_takeover", { profileDir: path, change: null });
    expect(tag(wrapper)).toBe("Status only");
    expect(wrapper.find(".dsh-profile-feedback button").exists()).toBe(false);
    expect(wrapper.text()).toContain("Connected");
    expect(buttons(wrapper)[0].attributes("aria-pressed")).toBe("true");
    expect(buttons(wrapper)[1].find(".seg-rec").exists()).toBe(true);
    expect(save(wrapper).element.disabled).toBe(true);

    await wrapper.get(".dsh-authorize").trigger("click");
    await flushPromises();
    expect(invoke).toHaveBeenLastCalledWith("dsh_settings_set_authorized", { profileDir: path, authorized: false });
    expect(tag(wrapper)).toBe("Awaiting authorization");
    expect(api.takeover).toHaveBeenCalledOnce();
  });

  it("shows an older Host fallback even if it is already taking over eligible questions", async () => {
    api.status.mockResolvedValueOnce({ profiles: [path], selected: profile({ takeover: "available" }) });
    api.takeover.mockRejectedValueOnce("unsupported");
    const wrapper = await render(true);
    expect(tag(wrapper)).toBe("Takeover on · Managed in Harness");
    expect(wrapper.text()).toContain("Use its AskHuman plugin settings");
    expect(buttons(wrapper).every((button) => button.attributes("disabled") !== undefined)).toBe(true);
  });

  it("shows a missing restricted ID and confirms an empty scope before Save and apply writes it", async () => {
    api.takeover.mockResolvedValueOnce(snapshot({ enabled: true, sessionIds: ["old-offline"] }));
    const wrapper = await render(true);
    await chooseProfile(wrapper);
    expect(tag(wrapper)).toBe("Takeover · 1 session");
    expect(invoke).toHaveBeenLastCalledWith("dsh_settings_takeover", { profileDir: path, change: null });
    const dialog = await openPicker(wrapper);
    expect(invoke).toHaveBeenLastCalledWith("dsh_settings_takeover", { profileDir: path, change: null, catalog: { query: "" } });
    expect(dialog.text()).toContain("Review layout");
    expect(dialog.text()).toContain("/tmp/workspace");
    expect(dialog.text()).not.toContain("old-offline");

    await dialog.get(".dsh-picker-filter input").setValue(true);
    await flushPromises();
    expect(invoke).toHaveBeenLastCalledWith("dsh_settings_takeover", {
      profileDir: path, change: null, catalog: { query: "", sessionIds: ["old-offline"] },
    });
    expect(dialog.text()).toContain("Unlisted sessions");
    expect(dialog.text()).not.toContain("Review layout");
    const offline = dialog.get(".dsh-session");
    expect(offline.get("code").text()).toBe("old-offline");
    const checkbox = offline.get<HTMLInputElement>("input");
    checkbox.element.focus();
    expect(checkbox.element.checked).toBe(true);
    await checkbox.setValue(false);
    expect(document.activeElement).toBe(dialog.get(".dsh-picker-filter input").element);
    expect(save(wrapper).element.disabled).toBe(true);
    await dialog.get(".dsh-picker-actions .btn-primary").trigger("click");
    expect(document.querySelector("dialog[open]")).toBeNull();
    expect(document.activeElement).toBe(pickerTrigger(wrapper).element);
    expect(api.takeover.mock.calls.every(([, change]) => change === null)).toBe(true);

    await wrapper.get("#dsh-confirm-stop").setValue(true);
    expect(wrapper.get(".dsh-session-summary").text()).toContain("With no sessions selected, AskHuman takes over zero sessions.");
    expect(tag(wrapper)).toBe("Takeover · 1 session");
    await save(wrapper).trigger("click");
    await flushPromises();
    expect(invoke).toHaveBeenLastCalledWith("dsh_settings_takeover", { profileDir: path, change: {
      revision: "revision-1", config: { enabled: true, sessionIds: [], confirmStop: true },
    } });
    expect(tag(wrapper)).toBe("No sessions selected");
    expect(wrapper.text()).toContain("Takeover settings applied.");
  });

  it("retains a saved selection when turning off and uses null only for an explicitly chosen all scope", async () => {
    api.takeover.mockResolvedValueOnce(snapshot({ enabled: true, sessionIds: ["old-offline", "session-123"], confirmStop: true }));
    const wrapper = await render(true);
    await chooseProfile(wrapper);
    expect(tag(wrapper)).toBe("Takeover · 2 sessions");
    await buttons(wrapper)[0].trigger("click");
    await save(wrapper).trigger("click");
    await flushPromises();
    expect(api.takeover).toHaveBeenLastCalledWith(path, {
      revision: "revision-1", config: { enabled: false, sessionIds: ["old-offline", "session-123"], confirmStop: true },
    });
    expect(tag(wrapper)).toBe("Status only");
    await buttons(wrapper)[1].trigger("click");
    expect(wrapper.get(".dsh-session-summary").text()).toContain("2 selected");
    await buttons(wrapper)[2].trigger("click");
    await save(wrapper).trigger("click");
    await flushPromises();
    expect(api.takeover).toHaveBeenLastCalledWith(path, {
      revision: "revision-2", config: { enabled: true, sessionIds: null, confirmStop: true },
    });
    expect(tag(wrapper)).toBe("Takeover · All sessions");
  });

  it("opens specific sessions with zero selected for an untouched profile", async () => {
    const wrapper = await render(true);
    await chooseProfile(wrapper);
    await buttons(wrapper)[1].trigger("click");
    expect(wrapper.get(".dsh-session-summary").text()).toContain("takes over zero sessions");
    const dialog = await openPicker(wrapper);
    expect(dialog.get<HTMLInputElement>(".dsh-session input").element.checked).toBe(false);
    await dialog.get(".dsh-picker-filter input").setValue(true);
    await flushPromises();
    expect(invoke).toHaveBeenLastCalledWith("dsh_settings_takeover", {
      profileDir: path, change: null, catalog: { query: "", sessionIds: [] },
    });
    expect(dialog.text()).toContain("No sessions selected.");
    await dialog.get(".dsh-picker-actions .btn-primary").trigger("click");
    await save(wrapper).trigger("click");
    await flushPromises();
    expect(api.takeover).toHaveBeenLastCalledWith(path, {
      revision: "revision-1", config: { enabled: true, sessionIds: [], confirmStop: false },
    });
  });

  it("groups same-named workspaces by path and preserves counts, expansion, and draft across pages and searches", async () => {
    const alpha = { sessionId: "alpha", title: "Alpha task", workspace: "Release", workspaceId: "a", workspacePath: "/work/release" };
    const beta = { sessionId: "beta", title: "Beta task", workspace: "Release", workspaceId: "b", workspacePath: "/other/release" };
    const gamma = { ...alpha, sessionId: "gamma", title: "Gamma task" };
    const firstPage = { ...snapshot(), sessions: [alpha, beta], nextCursor: "page-2" };
    api.takeover.mockResolvedValueOnce(snapshot({ enabled: true, sessionIds: ["alpha"] }));
    const wrapper = await render(true);
    await chooseProfile(wrapper);
    api.takeover.mockResolvedValueOnce(firstPage);
    const dialog = await openPicker(wrapper);
    const headings = () => dialog.findAll(".dsh-workspace-button");
    expect(headings().map((button) => button.text())).toEqual(["Release/work/release1 selected", "Release/other/release0 selected"]);
    expect(headings().map((button) => button.attributes("aria-expanded"))).toEqual(["true", "false"]);
    await headings()[0].trigger("click");
    await headings()[1].trigger("click");
    await dialog.findAll(".dsh-session input")[1].setValue(true);

    api.takeover.mockResolvedValueOnce({ ...snapshot(), sessions: [gamma] });
    await dialog.get(".dsh-picker-more").trigger("click");
    await flushPromises();
    expect(api.takeover).toHaveBeenLastCalledWith(path, null, { query: "", cursor: "page-2" });
    expect(dialog.findAll(".dsh-session")).toHaveLength(3);

    api.takeover.mockResolvedValueOnce({ ...snapshot(), sessions: [gamma] });
    await setSearch("/work/release gamma");
    expect(api.takeover).toHaveBeenLastCalledWith(path, null, { query: "/work/release gamma" });
    expect(headings()).toHaveLength(1);
    expect(headings()[0].attributes("aria-expanded")).toBe("true");
    expect(headings()[0].text()).toContain("1 selected");
    await dialog.get(".dsh-session input").setValue(true);

    api.takeover.mockResolvedValueOnce(firstPage);
    await setSearch("");
    expect(headings().map((button) => button.attributes("aria-expanded"))).toEqual(["false", "true"]);
    expect(headings()[0].text()).toContain("2 selected");

    api.takeover.mockResolvedValueOnce({ ...snapshot(), sessions: [alpha], nextCursor: "selected-page-2" });
    await dialog.get(".dsh-picker-filter input").setValue(true);
    await flushPromises();
    expect(api.takeover).toHaveBeenLastCalledWith(path, null, { query: "", sessionIds: ["alpha", "beta", "gamma"] });
    expect(headings().every((button) => button.attributes("aria-expanded") === "true")).toBe(true);
    expect(dialog.findAll(".dsh-session code").map((element) => element.text())).toEqual(["alpha", "gamma", "beta"]);
    expect(dialog.get(".dsh-picker-count").text()).toBe("3 selected");
    await dialog.get(".dsh-picker-actions .btn-primary").trigger("click");
    expect(wrapper.get(".dsh-session-summary").text()).toContain("3 selected");
    expect(tag(wrapper)).toBe("Takeover · 1 session");
  });

  it("keeps catalog reads serial and discards superseded searches and drafts on profile change", async () => {
    api.takeover.mockResolvedValueOnce(snapshot({ enabled: true, sessionIds: [] }));
    const wrapper = await render(true);
    await chooseProfile(wrapper);
    const dialog = await openPicker(wrapper);
    const older = deferred<DshTakeoverSnapshot>();
    api.takeover.mockReturnValueOnce(older.promise);
    await setSearch("earlier input");
    expect(api.takeover).toHaveBeenLastCalledWith(path, null, { query: "earlier input" });
    const newer = deferred<DshTakeoverSnapshot>();
    api.takeover.mockReturnValueOnce(newer.promise);
    await setSearch("intermediate");
    await setSearch("latest input");
    expect(api.takeover).toHaveBeenLastCalledWith(path, null, { query: "earlier input" });

    older.resolve({ ...snapshot(), sessions: [{ sessionId: "stale", title: "Stale result" }] });
    await flushPromises();
    expect(dialog.text()).not.toContain("Stale result");
    expect(api.takeover).toHaveBeenLastCalledWith(path, null, { query: "latest input" });
    newer.resolve({ ...snapshot(), sessions: [{ sessionId: "latest", title: "Latest result" }] });
    await flushPromises();
    expect(dialog.text()).toContain("Latest result");
    await dialog.get(".dsh-session input").setValue(true);

    const previousProfile = deferred<DshTakeoverSnapshot>();
    api.takeover.mockReturnValueOnce(previousProfile.promise);
    await setSearch("still loading");
    api.takeover.mockResolvedValueOnce(snapshot({ enabled: true, sessionIds: ["session-123"] }));
    await chooseProfile(wrapper, otherPath);
    expect(document.querySelector("dialog[open]")).toBeNull();
    expect(wrapper.get(".dsh-session-summary").text()).toContain("1 selected");
    const reopened = await openPicker(wrapper);
    expect(reopened.get<HTMLInputElement>("input[type='search']").element.value).toBe("");
    expect(api.takeover).toHaveBeenLastCalledWith(otherPath, null);
    previousProfile.resolve({ ...snapshot(), sessions: [{ sessionId: "wrong-profile", title: "Previous profile" }] });
    await flushPromises();
    expect(api.takeover).toHaveBeenLastCalledWith(otherPath, null, { query: "" });
    expect(reopened.text()).not.toContain("Previous profile");
    expect(reopened.get<HTMLInputElement>(".dsh-session input").element.checked).toBe(true);
  });

  it("falls back to searchable legacy rows, explains the limit, and discards on Escape or Cancel", async () => {
    api.takeover.mockResolvedValueOnce(snapshot({ enabled: true, sessionIds: ["unlisted-id"] }));
    const wrapper = await render(true);
    await chooseProfile(wrapper);
    api.takeover.mockRejectedValueOnce("unsupported");
    const dialog = await openPicker(wrapper);
    const search = dialog.get<HTMLInputElement>("input[type='search']");
    expect(search.element).toBe(document.activeElement);
    expect(dialog.text()).toContain("This Host provides a limited session list.");
    await setSearch("review /tmp/workspace session-123");
    expect(dialog.findAll(".dsh-session code").map((element) => element.text())).toEqual(["session-123"]);
    expect(api.takeover).toHaveBeenCalledTimes(2);
    await dialog.get(".dsh-session input").setValue(true);
    await dispatchFocus();
    expect(api.takeover).toHaveBeenCalledTimes(2);
    await search.trigger("keydown", { key: "Escape" });
    expect(document.querySelector("dialog[open]")).toBeNull();
    expect(document.activeElement).toBe(pickerTrigger(wrapper).element);
    expect(save(wrapper).element.disabled).toBe(true);

    api.takeover.mockRejectedValueOnce("unsupported");
    const reopened = await openPicker(wrapper);
    expect(reopened.get(".dsh-picker-count").text()).toBe("1 selected");
    expect(reopened.get<HTMLInputElement>(".dsh-session input").element.checked).toBe(false);
    await reopened.get(".dsh-picker-actions .btn:not(.btn-primary)").trigger("click");
    expect(document.querySelector("dialog[open]")).toBeNull();
    expect(save(wrapper).element.disabled).toBe(true);
  });

  it("refreshes from the Host on focus only while the selected profile has no draft", async () => {
    const wrapper = await render(true);
    await chooseProfile(wrapper);
    api.takeover.mockResolvedValueOnce({ ...snapshot({ enabled: true }), revision: "changed-at-host" });
    await dispatchFocus();
    expect(tag(wrapper)).toBe("Takeover · All sessions");
    expect(api.takeover).toHaveBeenCalledTimes(2);

    await wrapper.get("#dsh-confirm-stop").setValue(true);
    await dispatchFocus();
    expect(api.takeover).toHaveBeenCalledTimes(2);
    await save(wrapper).trigger("click");
    await flushPromises();
    expect(api.takeover).toHaveBeenLastCalledWith(path, {
      revision: "changed-at-host", config: { enabled: true, sessionIds: null, confirmStop: true },
    });
  });

  it.each([
    ["conflict", "Settings changed on the Host."],
    ["uncertain", "The Host did not confirm the save."],
  ])("preserves the draft after %s until the user explicitly reloads", async (error, message) => {
    const wrapper = await render(true);
    await chooseProfile(wrapper);
    await buttons(wrapper)[2].trigger("click");
    api.takeover.mockRejectedValueOnce(error);
    await save(wrapper).trigger("click");
    await flushPromises();

    expect(wrapper.get('[role="alert"]').text()).toContain(message);
    expect(wrapper.text()).toContain("Unsaved changes");
    expect(buttons(wrapper)[2].attributes("aria-pressed")).toBe("true");
    expect(save(wrapper).element.disabled).toBe(true);
    await dispatchFocus();
    expect(api.takeover).toHaveBeenCalledTimes(2);

    api.takeover.mockResolvedValueOnce({ ...snapshot({ confirmStop: true }), revision: "reloaded" });
    await wrapper.get(".dsh-actions .btn:not(.btn-primary)").trigger("click");
    await flushPromises();
    expect(api.takeover).toHaveBeenLastCalledWith(path, null);
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    expect(buttons(wrapper)[0].attributes("aria-pressed")).toBe("true");
    expect(wrapper.get<HTMLInputElement>("#dsh-confirm-stop").element.checked).toBe(true);
  });

  it.each([
    ["saveFailed", "The Host could not save these settings."],
    ["invalidConfig", "The Host rejected these settings."],
  ])("reports a retryable %s without claiming application", async (error, message) => {
    const wrapper = await render(true);
    await chooseProfile(wrapper);
    await buttons(wrapper)[2].trigger("click");
    api.takeover.mockRejectedValueOnce(error);
    await save(wrapper).trigger("click");
    await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toContain(message);
    expect(tag(wrapper)).toBe("Status only");
    expect(save(wrapper).element.disabled).toBe(false);
  });

  it.each([
    ["notAuthorized", "Host access denied"],
    ["hostUnavailable", "Disconnected"],
  ])("shows the Host refusal %s separately from local authorization", async (error, label) => {
    api.takeover.mockRejectedValueOnce(error);
    const wrapper = await render(true);
    await chooseProfile(wrapper);
    expect(tag(wrapper)).toBe(label);
    expect(wrapper.text()).toContain("Granted");
    expect(save(wrapper).element.disabled).toBe(true);
  });

  it("ignores a late read and late write, including after switching back to the same profile", async () => {
    const wrapper = await render(true);
    const pendingRead = deferred<DshTakeoverSnapshot>();
    api.takeover.mockReturnValueOnce(pendingRead.promise);
    await chooseProfile(wrapper);
    await chooseProfile(wrapper, otherPath);
    pendingRead.resolve(snapshot({ enabled: true }));
    await flushPromises();
    expect(tag(wrapper)).toBe("Status only");

    const pendingWrite = deferred<DshTakeoverSnapshot>();
    api.takeover.mockReturnValueOnce(pendingWrite.promise);
    await buttons(wrapper)[2].trigger("click");
    await save(wrapper).trigger("click");
    expect(api.takeover).toHaveBeenLastCalledWith(otherPath, expect.any(Object));
    await chooseProfile(wrapper);
    await chooseProfile(wrapper, otherPath);
    pendingWrite.resolve(snapshot({ enabled: true }));
    await flushPromises();
    expect(tag(wrapper)).toBe("Status only");
    expect(wrapper.text()).not.toContain("Takeover settings applied.");
  });

  it.each([true, false])("keeps missing directories revocable only when authorized (%s)", async (authorized) => {
    api.status.mockResolvedValueOnce({ profiles: [path], selected: profile({ directoryAvailable: false, authorized }) });
    const wrapper = await render(true);
    expect(wrapper.text()).toContain("The registered directory is missing or has moved.");
    expect(wrapper.find(".dsh-authorize").exists()).toBe(authorized);
    expect(api.takeover).not.toHaveBeenCalled();
  });

  it("opens directory entry even with no discovered profiles and selects typed or browsed paths", async () => {
    api.status.mockResolvedValueOnce({ profiles: [], selected: null });
    const wrapper = await render();
    const select = wrapper.get<HTMLSelectElement>("select");
    const other = select.get<HTMLOptionElement>("option:last-child").element.value;
    await chooseProfile(wrapper, other);
    const input = wrapper.get<HTMLInputElement>("#dsh-profile-path");
    expect(document.activeElement).toBe(input.element);
    expect(wrapper.get('form button[type="submit"]').text()).toBe("Use this directory");
    await input.setValue("/tmp/typed-profile");
    await dispatchFocus();
    expect(api.status).toHaveBeenCalledOnce();
    await wrapper.get("form").trigger("submit");
    await flushPromises();
    expect(api.status).toHaveBeenLastCalledWith("/tmp/typed-profile");
    expect(select.element.value).toBe("/tmp/typed-profile");
    expect(document.activeElement).toBe(select.element);
    expect(wrapper.find("form").exists()).toBe(false);

    await chooseProfile(wrapper, other);
    await wrapper.get('.dsh-profile-input button').trigger("click");
    await flushPromises();
    expect(api.status).toHaveBeenLastCalledWith("/tmp/picked-profile");
    expect(select.element.value).toBe("/tmp/picked-profile");
    expect(wrapper.find("form").exists()).toBe(false);
    expect(api.setAuthorized).not.toHaveBeenCalled();
  });

  it("preserves the selected profile and takeover draft when directory entry is cancelled after a failed read", async () => {
    const wrapper = await render(true);
    await chooseProfile(wrapper);
    await wrapper.get("#dsh-confirm-stop").setValue(true);
    const select = wrapper.get<HTMLSelectElement>("select");
    await chooseProfile(wrapper, select.get<HTMLOptionElement>("option:last-child").element.value);
    openDirectory.mockResolvedValueOnce(null);
    await wrapper.get('.dsh-profile-input button').trigger("click");
    await flushPromises();
    expect(api.status).toHaveBeenCalledTimes(2);
    const input = wrapper.get<HTMLInputElement>("#dsh-profile-path");
    await input.setValue("/missing");
    api.status.mockRejectedValueOnce("Directory unavailable");
    await wrapper.get("form").trigger("submit");
    await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toContain("Directory unavailable");
    expect(input.element.value).toBe("/missing");
    await input.trigger("keydown", { key: "Escape" });
    await flushPromises();
    expect(wrapper.find("form").exists()).toBe(false);
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    expect(select.element.value).toBe(path);
    expect(document.activeElement).toBe(select.element);
    expect(wrapper.get<HTMLInputElement>("#dsh-confirm-stop").element.checked).toBe(true);
    expect(save(wrapper).element.disabled).toBe(false);
  });

  it("reports profile read failures without leaving the old profile's details on screen", async () => {
    const wrapper = await render(true);
    await chooseProfile(wrapper);
    api.status.mockRejectedValueOnce("permission denied");
    await chooseProfile(wrapper, otherPath);
    expect(wrapper.get('[role="alert"]').text()).toContain("permission denied");
    expect(wrapper.find(".dsh-authorize").exists()).toBe(false);
    expect(save(wrapper).element.disabled).toBe(true);
    await wrapper.get(".dsh-profile-feedback button").trigger("click");
    await flushPromises();
    expect(api.status).toHaveBeenLastCalledWith(otherPath);
    expect(wrapper.get<HTMLSelectElement>("select").element.value).toBe(otherPath);
    expect(wrapper.find(".dsh-profile-feedback").exists()).toBe(false);
  });

  it("uses Chinese labels and a localized count", async () => {
    i18n.global.locale.value = "zh";
    api.takeover.mockResolvedValueOnce(snapshot({ enabled: true, sessionIds: ["session-123"] }));
    const wrapper = await render(true);
    await chooseProfile(wrapper);
    expect(tag(wrapper)).toBe("接管 · 1 个会话");
    expect(wrapper.get('label[for="dsh-profile-select"]').text()).toBe("DSH 配置档");
    expect(buttons(wrapper).map((button) => button.text())).toEqual(["关闭", "指定会话", "全部"]);
    expect(wrapper.text()).toContain("回合结束确认");
    expect(save(wrapper).text()).toBe("保存并应用");
  });
});
