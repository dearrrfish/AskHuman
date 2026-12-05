<script setup lang="ts">
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { computed, nextTick, onMounted, onUnmounted, ref } from "vue";
import { useI18n } from "vue-i18n";
import {
  dshSettingsExportBundle,
  dshSettingsSetAuthorized,
  dshSettingsStatus,
  dshSettingsTakeover,
  type DshSettingsProfile,
  type DshTakeoverChange,
  type DshTakeoverConfig,
  type DshTakeoverSnapshot,
} from "../../lib/ipc";
import BrandBadge from "../setup/BrandBadge.vue";
import DshSessionPicker from "./DshSessionPicker.vue";

const props = defineProps<{ highlighted: boolean }>();

const { t } = useI18n();
const prefix = "settings.integration.dsh";
const expanded = ref(props.highlighted);
const otherDirectory = ":other-directory";
const addingDirectory = ref(false);
const pathDraft = ref("");
const profileSelect = ref<HTMLSelectElement | null>(null);
const pathInput = ref<HTMLInputElement | null>(null);
const requestedPath = ref("");
const profiles = ref<string[]>([]);
const selected = ref<DshSettingsProfile | null>(null);
const profileBusy = ref(false);
const profileError = ref<{ key: string; detail: string } | null>(null);
const bundle = ref<{ version: string; runtime: string } | null>(null);
const bundleBusy = ref(false);
const bundlePath = ref("");
const bundleCopied = ref(false);
const bundleError = ref("");
const offerBundle = computed(() => bundle.value?.version !== selected.value?.installedBundleVersion);

const modes = ["off", "specific", "all"] as const;
type Mode = (typeof modes)[number];
type TakeoverProblem = "notAuthorized" | "hostUnavailable" | "unsupported" | "conflict"
  | "invalidConfig" | "saveFailed" | "uncertain" | "readFailed";
const saved = ref<DshTakeoverSnapshot | null>(null);
const config = ref<DshTakeoverConfig | null>(null);
const specificIds = ref<string[]>([]);
const pickerOpen = ref(false);
const operation = ref<"read" | "save" | null>(null);
const problem = ref<TakeoverProblem | null>(null);
const applied = ref(false);
let profileVersion = 0;

const canReachHost = computed(() => selected.value?.authorized && selected.value.directoryAvailable
  && selected.value.connection === "connected");
const requiresReload = computed(() => problem.value !== null
  && problem.value !== "saveFailed" && problem.value !== "invalidConfig");
const canEdit = computed(() => Boolean(config.value && canReachHost.value && !profileBusy.value && !addingDirectory.value
  && profileError.value?.key !== "readError" && !operation.value && !requiresReload.value));
const mode = computed<Mode | null>(() => {
  if (!config.value) { return null; }
  if (!config.value.enabled) { return "off"; }
  return config.value.sessionIds === null ? "all" : "specific";
});
const dirty = computed(() => {
  const base = saved.value?.config;
  const draft = config.value;
  if (!base || !draft) { return false; }
  const before = base.sessionIds;
  const after = draft.sessionIds;
  const sameScope = before === null || after === null
    ? before === after
    : before.length === after.length && before.every((id) => after.includes(id));
  return !sameScope || base.enabled !== draft.enabled || base.confirmStop !== draft.confirmStop;
});
const profileOptions = computed(() => {
  const paths = new Set(profiles.value);
  if (selected.value) { paths.add(selected.value.profileDir); }
  const names = [...paths].map((path) => ({ path, name: path.replace(/[/\\]+$/, "").split(/[/\\]/).pop() || path }));
  const counts = new Map<string, number>();
  for (const { name } of names) { counts.set(name, (counts.get(name) ?? 0) + 1); }
  return names.map(({ path, name }) => ({ path, label: counts.get(name) === 1 ? name : path }));
});
const canRetryProfile = computed(() => !addingDirectory.value && (
  profileError.value?.key === "readError" || (problem.value === "hostUnavailable" && !dirty.value)
  || (selected.value?.authorized && !canReachHost.value)
));
const status = computed(() => {
  const profile = selected.value;
  if (!addingDirectory.value && profileError.value?.key === "readError") {
    return { label: "tagReadFailed", tone: "err" };
  }
  if (!profile) {
    return { label: profileBusy.value ? "tagChecking" : "tagNoProfile", tone: "" };
  }
  if (!profile.authorized) { return { label: "tagAwaitingGrant", tone: "warn" }; }
  if (problem.value === "notAuthorized") { return { label: "tagHostDenied", tone: "warn" }; }
  if (!profile.directoryAvailable) { return { label: "tagDirectoryMissing", tone: "warn" }; }
  if (profile.connection === "disconnected" || problem.value === "hostUnavailable") {
    return { label: "disconnected", tone: "warn" };
  }
  if (profile.connection === "unknown") { return { label: "tagConnectionUnknown", tone: "warn" }; }
  if (operation.value === "read" && !saved.value) { return { label: "tagChecking", tone: "" }; }
  if (problem.value === "unsupported") {
    return profile.takeover === "available"
      ? { label: "tagManagedInHost", tone: "ok" }
      : { label: "tagStatusOnly", tone: "" };
  }
  const stored = saved.value?.config;
  if (!stored) { return { label: "tagUnknownTakeover", tone: "warn" }; }
  if (!stored.enabled) { return { label: "tagStatusOnly", tone: "" }; }
  if (stored.sessionIds === null) { return { label: "tagAll", tone: "ok" }; }
  const count = stored.sessionIds.length;
  return count ? { label: "tagSpecific", tone: "ok", count } : { label: "tagNoSessions", tone: "warn" };
});
const accessHint = computed(() => {
  if (!selected.value) { return "selectHint"; }
  if (!selected.value.authorized) { return "grantHint"; }
  if (!selected.value.directoryAvailable) { return "directoryUnavailable"; }
  if (!canReachHost.value) { return "connectHint"; }
  return null;
});

function clearTakeover() {
  pickerOpen.value = false;
  saved.value = null;
  config.value = null;
  specificIds.value = [];
  operation.value = null;
  problem.value = null;
  applied.value = false;
}

async function profileAction(action: () => Promise<void>, errorKey: string) {
  profileBusy.value = true;
  profileError.value = null;
  try {
    await action();
  } catch (cause) {
    profileError.value = { key: errorKey, detail: String(cause) };
  } finally {
    profileBusy.value = false;
  }
}

async function inspectPath(path: string) {
  if (profileBusy.value) { return; }
  requestedPath.value = path.trim();
  if (!addingDirectory.value && requestedPath.value !== (selected.value?.profileDir ?? "")) {
    profileVersion += 1;
    selected.value = null;
    clearTakeover();
  }
  await profileAction(async () => {
    const snapshot = await dshSettingsStatus(requestedPath.value || null);
    profiles.value = snapshot.profiles;
    bundle.value = { version: snapshot.bundleVersion, runtime: snapshot.bundleRuntime };
    if (snapshot.selected?.profileDir !== selected.value?.profileDir) {
      profileVersion += 1;
      clearTakeover();
    }
    selected.value = snapshot.selected;
    requestedPath.value = snapshot.selected?.profileDir ?? "";
    if (canReachHost.value && !dirty.value) { void requestTakeover(null); }
  }, "readError");
  if (addingDirectory.value && !profileError.value) { closeDirectoryForm(); }
}

async function selectProfile(event: Event) {
  const select = event.target as HTMLSelectElement;
  const path = select.value;
  if (path === otherDirectory) {
    addingDirectory.value = true;
    profileError.value = null;
    await nextTick();
    pathInput.value?.focus();
    return;
  }
  addingDirectory.value = false;
  pathDraft.value = "";
  await inspectPath(path);
  select.value = selected.value?.profileDir ?? "";
}

function closeDirectoryForm() {
  addingDirectory.value = false;
  pathDraft.value = "";
  requestedPath.value = selected.value?.profileDir ?? "";
  profileError.value = null;
  void nextTick(() => { profileSelect.value?.focus(); });
}

async function pickDirectory() {
  if (profileBusy.value) { return; }
  let path: string | string[] | null = null;
  await profileAction(async () => {
    path = await openDialog({ directory: true, multiple: false });
  }, "pickerError");
  if (typeof path === "string") {
    pathDraft.value = path;
    await inspectPath(path);
  }
}

function setAuthorized() {
  const profile = selected.value;
  if (profileBusy.value || !profile || (!profile.authorized && !profile.directoryAvailable)) { return; }
  return profileAction(async () => {
    const next = await dshSettingsSetAuthorized(profile.profileDir, !profile.authorized);
    profileVersion += 1;
    clearTakeover();
    selected.value = next;
    if (canReachHost.value) { void requestTakeover(null); }
  }, "writeError");
}

async function requestTakeover(change: DshTakeoverChange | null) {
  const profile = selected.value;
  if (!profile || !canReachHost.value || operation.value) { return; }
  const version = profileVersion;
  operation.value = change ? "save" : "read";
  applied.value = false;
  try {
    const snapshot = await dshSettingsTakeover(profile.profileDir, change);
    if (version !== profileVersion) { return; }
    saved.value = snapshot;
    config.value = { ...snapshot.config };
    specificIds.value = snapshot.config.sessionIds ?? [];
    problem.value = null;
    applied.value = change !== null;
  } catch (cause) {
    if (version !== profileVersion) { return; }
    switch (cause) {
      case "notAuthorized":
      case "hostUnavailable":
      case "unsupported":
      case "conflict":
      case "invalidConfig":
      case "saveFailed":
      case "uncertain":
        problem.value = cause;
        break;
      default:
        problem.value = change ? "uncertain" : "readFailed";
    }
  } finally {
    if (version === profileVersion) { operation.value = null; }
  }
}

function updateConfig(patch: Partial<DshTakeoverConfig>) {
  if (!canEdit.value || !config.value) { return; }
  config.value = { ...config.value, ...patch };
  applied.value = false;
  problem.value = null;
}

function setMode(next: Mode) {
  if (!saved.value || !canEdit.value) { return; }
  if (next === "off") {
    const { sessionIds } = saved.value.config;
    specificIds.value = sessionIds ?? [];
    updateConfig({ enabled: false, sessionIds });
    return;
  }
  updateConfig({ enabled: true, sessionIds: next === "all" ? null : specificIds.value });
}

function openPicker(event: MouseEvent) {
  if (!canEdit.value || mode.value !== "specific") { return; }
  (event.currentTarget as HTMLButtonElement).focus();
  pickerOpen.value = true;
}

function confirmSelection(ids: string[]) {
  if (!pickerOpen.value) { return; }
  pickerOpen.value = false;
  if (!canEdit.value || mode.value !== "specific") { return; }
  specificIds.value = ids;
  updateConfig({ sessionIds: ids });
}

function save() {
  if (pickerOpen.value || !canEdit.value || !dirty.value || !saved.value || !config.value) { return; }
  const { enabled, sessionIds, confirmStop } = config.value;
  return requestTakeover({
    revision: saved.value.revision,
    config: { enabled, sessionIds: sessionIds === null ? null : [...sessionIds], confirmStop },
  });
}

async function copyBundlePath() {
  bundleBusy.value = true;
  bundleError.value = "";
  bundleCopied.value = false;
  try {
    bundlePath.value = await dshSettingsExportBundle();
    try {
      await navigator.clipboard.writeText(bundlePath.value);
      bundleCopied.value = true;
    } catch {
      // The selectable path is also usable in WebViews without clipboard access.
    }
  } catch (error) {
    bundleError.value = String(error);
  } finally {
    bundleBusy.value = false;
  }
}

function refreshOnFocus() {
  if (!addingDirectory.value && !pickerOpen.value && !operation.value && !dirty.value
    && requestedPath.value === (selected.value?.profileDir ?? "")) {
    void inspectPath(requestedPath.value);
  }
}

onMounted(() => {
  window.addEventListener("focus", refreshOnFocus);
  void inspectPath("");
});
onUnmounted(() => {
  profileVersion += 1;
  window.removeEventListener("focus", refreshOnFocus);
});
</script>

<template>
  <section id="integration-dsh" class="card agent-card" :class="{ 'settings-target-highlight': highlighted }"
    aria-labelledby="dsh-settings-title" @settings-reveal="expanded = true">
    <div class="agent-head">
      <BrandBadge id="dsh" :label="t(`${prefix}.title`)" />
      <div class="agent-id">
        <div class="agent-name-row">
          <h2 id="dsh-settings-title" class="card-title">{{ t(`${prefix}.title`) }}</h2>
          <span class="status-tag" :class="status.tone" role="status">
            {{ status.count === undefined ? t(`${prefix}.${status.label}`) : t(`${prefix}.${status.label}`, status.count) }}
          </span>
        </div>
      </div>
      <div class="dsh-profile-control">
        <label for="dsh-profile-select" class="label">{{ t(`${prefix}.knownProfiles`) }}</label>
        <select id="dsh-profile-select" ref="profileSelect" class="select dsh-profile-select"
          :value="addingDirectory ? otherDirectory : selected?.profileDir ?? ''"
          :title="addingDirectory ? undefined : selected?.profileDir" :disabled="profileBusy"
          @change="selectProfile">
          <option value="">{{ t(`${prefix}.chooseProfile`) }}</option>
          <option v-for="option in profileOptions" :key="option.path" :value="option.path" :title="option.path">
            {{ option.label }}
          </option>
          <option :value="otherDirectory">{{ t(`${prefix}.otherDirectory`) }}</option>
        </select>
      </div>
    </div>

    <form v-if="addingDirectory" class="dsh-profile-form" @submit.prevent="inspectPath(pathDraft)"
      @keydown.esc.stop.prevent="!profileBusy && closeDirectoryForm()">
      <label for="dsh-profile-path" class="label">{{ t(`${prefix}.profileDirectory`) }}</label>
      <div class="row dsh-profile-input">
        <input id="dsh-profile-path" ref="pathInput" v-model="pathDraft" type="text" class="input" required
          :disabled="profileBusy" :placeholder="t('settings.integration.profiles.pathPlaceholder')"
          aria-describedby="dsh-path-hint" autocomplete="off" spellcheck="false" />
        <button class="btn" type="button" :disabled="profileBusy" @click="pickDirectory">
          {{ t('settings.integration.profiles.browseAction') }}
        </button>
      </div>
      <p id="dsh-path-hint" class="card-desc">{{ t(`${prefix}.pathHint`) }}</p>
      <div class="row dsh-actions">
        <button class="btn" type="button" :disabled="profileBusy" @click="closeDirectoryForm">{{ t('common.cancel') }}</button>
        <button class="btn btn-primary" type="submit" :disabled="profileBusy || !pathDraft.trim()">
          {{ t(`${prefix}.useDirectory`) }}
        </button>
      </div>
    </form>
    <div v-if="profileError || canRetryProfile" class="row dsh-profile-feedback">
      <p v-if="profileError" class="result err" role="alert">{{ t(`${prefix}.${profileError.key}`, { error: profileError.detail }) }}</p>
      <button v-if="canRetryProfile" class="btn" type="button" :disabled="profileBusy || !!operation"
        @click="inspectPath(requestedPath)">{{ t(`${prefix}.retryConnection`) }}</button>
    </div>

    <button type="button" class="agent-disclosure" :aria-expanded="expanded" aria-controls="dsh-settings-details"
      @click="expanded = !expanded">
      <span class="agent-disclosure-label">{{ t('settings.integration.details') }}</span>
      <span class="agent-disclosure-hint">{{ t(`${prefix}.detailsHint`) }}</span>
      <svg class="agent-disclosure-chevron" :class="{ open: expanded }" viewBox="0 0 16 16" aria-hidden="true">
        <path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
    </button>

    <div v-show="expanded" id="dsh-settings-details" class="agent-details">
      <div v-if="bundle?.version" class="dsh-bundle">
        <div class="row agent-row dsh-row">
          <div>
            <p class="label">{{ t(`${prefix}.bundleVersion`, bundle) }}</p>
            <p class="card-desc">{{ t(`${prefix}.bundleRuntime`, bundle) }}<template v-if="selected?.installedBundleVersion"> · {{ t(`${prefix}.installedBundleVersion`, { version: selected.installedBundleVersion }) }}</template></p>
          </div>
          <button v-if="offerBundle" type="button" class="btn" :disabled="bundleBusy" @click="copyBundlePath">
            {{ t(`${prefix}.${bundleBusy ? 'exportingBundle' : 'copyBundlePath'}`) }}
          </button>
        </div>
        <template v-if="offerBundle">
          <p class="card-desc agent-hint">{{ t(`${prefix}.${selected?.installedBundleVersion ? 'bundleReplace' : 'bundleSetup'}`) }}</p>
          <input v-if="bundlePath" class="input dsh-bundle-path" type="text" readonly :value="bundlePath"
            :aria-label="t(`${prefix}.bundlePath`)" @focus="($event.target as HTMLInputElement).select()" />
          <p v-if="bundleCopied" class="card-desc" role="status">{{ t(`${prefix}.bundleCopied`) }}</p>
          <p v-if="bundleError" class="result err" role="alert">{{ t(`${prefix}.bundleExportError`, { error: bundleError }) }}</p>
        </template>
      </div>
      <div class="row agent-row dsh-row">
        <p id="dsh-takeover-label" class="label">{{ t(`${prefix}.takeover`) }}</p>
        <div class="segmented dsh-segmented" role="group" aria-labelledby="dsh-takeover-label">
          <button v-for="option in modes" :key="option" type="button" class="seg" :class="{ active: mode === option }"
            :aria-pressed="mode === option" :disabled="!canEdit" @click="setMode(option)">
            {{ t(`${prefix}.mode.${option}`) }}<span v-if="option === 'specific' && mode === 'off' && !specificIds.length && canEdit"
              class="seg-rec">{{ t('settings.integration.recommendedTag') }}</span>
          </button>
        </div>
      </div>
      <p v-if="accessHint && accessHint !== 'directoryUnavailable'" class="card-desc agent-hint">{{ t(`${prefix}.${accessHint}`) }}</p>
      <p v-else-if="config && !problem && !operation" class="card-desc agent-hint">{{ t(`${prefix}.takeoverHint`) }}</p>

      <div v-if="mode === 'specific'" class="row dsh-session-summary" role="group" aria-labelledby="dsh-sessions-label">
        <div>
          <p id="dsh-sessions-label" class="label">{{ t(`${prefix}.sessions`) }}</p>
          <p class="card-desc" role="status">
            {{ specificIds.length ? t(`${prefix}.selectedCount`, { count: specificIds.length }) : t(`${prefix}.noSessionsSelected`) }}
          </p>
        </div>
        <button type="button" class="btn" aria-haspopup="dialog" :disabled="!canEdit" @click="openPicker">
          {{ t(`${prefix}.chooseSessions`) }}
        </button>
      </div>

      <div class="row agent-row dsh-row">
        <label for="dsh-confirm-stop" class="label">{{ t(`${prefix}.confirmStop`) }}</label>
        <label class="switch">
          <input id="dsh-confirm-stop" type="checkbox" :checked="config?.confirmStop ?? false" :disabled="!canEdit"
            aria-describedby="dsh-confirm-stop-hint"
            @change="updateConfig({ confirmStop: ($event.target as HTMLInputElement).checked })" />
          <span class="track"></span>
        </label>
      </div>
      <p id="dsh-confirm-stop-hint" class="card-desc agent-hint">{{ t(`${prefix}.confirmStopHint`) }}</p>

      <hr class="divider" />
      <div class="row agent-row dsh-row">
        <span class="label">{{ t(`${prefix}.authorization`) }}</span>
        <template v-if="selected">
          <span class="status-tag" :class="selected.authorized ? 'ok' : 'warn'">
            {{ t(`${prefix}.${selected.authorized ? 'authorized' : 'unauthorized'}`) }}
          </span>
          <button v-if="selected.authorized || selected.directoryAvailable"
            class="btn dsh-authorize" type="button"
            :disabled="addingDirectory || profileBusy || operation === 'save'" @click="setAuthorized">
            {{ t(`${prefix}.${selected.authorized ? 'revoke' : 'grant'}`) }}
          </button>
        </template>
      </div>
      <div v-if="selected" class="row agent-row dsh-row">
        <span class="label">{{ t(`${prefix}.connection`) }}</span>
        <span class="status-tag" :class="selected.connection === 'connected' ? 'ok' : 'warn'">
          {{ t(`${prefix}.${selected.connection}`) }}
        </span>
      </div>
      <p v-if="selected && !selected.directoryAvailable" class="card-desc agent-hint">{{ t(`${prefix}.directoryUnavailable`) }}</p>

      <p v-if="problem" class="result" :class="{ err: problem !== 'unsupported' }" :role="problem === 'unsupported' ? 'status' : 'alert'">
        {{ t(`${prefix}.failure.${problem}`) }}
      </p>
      <div class="row dsh-actions">
        <p v-if="profileBusy || operation" class="card-desc settings-inline-loading" role="status">
          <span class="permission-state-spinner" aria-hidden="true"></span>
          {{ t(operation === 'save' ? `${prefix}.saving` : 'common.loading') }}
        </p>
        <p v-else-if="applied" class="card-desc" role="status">{{ t(`${prefix}.saved`) }}</p>
        <p v-else-if="dirty" class="card-desc" role="status">{{ t(`${prefix}.unsaved`) }}</p>
        <button v-if="requiresReload && problem !== 'unsupported' && !canRetryProfile && canReachHost" type="button" class="btn"
          :disabled="addingDirectory || profileBusy || !!operation" @click="requestTakeover(null)">{{ t(`${prefix}.reload`) }}</button>
        <button type="button" class="btn btn-primary" :disabled="!canEdit || !dirty" @click="save">
          {{ t(`${prefix}.save`) }}
        </button>
      </div>
    </div>
    <DshSessionPicker :open="pickerOpen" :profile-dir="selected?.profileDir ?? ''" :session-ids="specificIds"
      :legacy-sessions="saved?.sessions ?? []" @close="pickerOpen = false" @confirm="confirmSelection" />
  </section>
</template>

<style scoped>
#integration-dsh {
  margin-bottom: var(--space-4);
}
.dsh-bundle-path {
  width: 100%;
}
.dsh-profile-control {
  display: grid;
  gap: var(--space-1);
  flex: 0 1 14rem;
  min-width: 0;
  max-width: 100%;
}
.dsh-profile-control > .label {
  margin: 0;
}
.dsh-profile-select {
  width: 100%;
  min-width: 0;
  text-overflow: ellipsis;
  color-scheme: light;
}
.dsh-profile-select option {
  background-color: var(--surface-overlay);
  color: var(--text-primary);
}
.theme-dark .dsh-profile-select {
  color-scheme: dark;
}
@media (prefers-color-scheme: dark) {
  html:not(.theme-light) .dsh-profile-select {
    color-scheme: dark;
  }
}
.dsh-row,
.dsh-profile-input,
.dsh-profile-feedback,
.dsh-actions,
.dsh-segmented,
.dsh-session-summary {
  flex-wrap: wrap;
}
.dsh-row > .label {
  flex: 1 1 auto;
  margin: 0;
}
.dsh-session-summary {
  margin: var(--space-2) 0;
  justify-content: space-between;
}
.dsh-session-summary > div {
  flex: 1 1 12rem;
  min-width: 0;
}
.dsh-session-summary .label,
.dsh-session-summary .card-desc,
.dsh-profile-form > .card-desc,
.dsh-profile-feedback > p {
  margin: 0;
}
.dsh-profile-feedback {
  justify-content: flex-end;
  margin-top: var(--space-2);
}
.dsh-profile-feedback > p {
  margin-right: auto;
  overflow-wrap: anywhere;
}
.dsh-profile-form {
  display: grid;
  gap: var(--space-2);
  margin-top: var(--space-2);
}
.dsh-profile-input .input {
  flex: 1 1 12rem;
  min-width: 0;
}
.dsh-actions {
  justify-content: flex-end;
  margin-top: var(--space-2);
}
.dsh-actions > p {
  margin: 0 auto 0 0;
}
@media (max-width: 460px) {
  .dsh-profile-control,
  .dsh-profile-input .input {
    flex-basis: 100%;
  }
}
</style>
