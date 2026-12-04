<script setup lang="ts">
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { computed, onMounted, onUnmounted, ref } from "vue";
import { useI18n } from "vue-i18n";
import {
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
const pathDraft = ref("");
const profiles = ref<string[]>([]);
const selected = ref<DshSettingsProfile | null>(null);
const profileBusy = ref(false);
const profileError = ref<{ key: string; detail: string } | null>(null);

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
const canEdit = computed(() => Boolean(config.value && canReachHost.value && !profileBusy.value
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
const status = computed(() => {
  const profile = selected.value;
  if (profileError.value?.key === "readError") { return { label: "tagReadFailed", tone: "err" }; }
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

function editPath(path: string) {
  profileVersion += 1;
  pathDraft.value = path;
  selected.value = null;
  profileError.value = null;
  clearTakeover();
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

function inspectPath(path: string) {
  if (profileBusy.value) { return; }
  const requested = path.trim() || null;
  if (requested !== selected.value?.profileDir) { editPath(path); }
  return profileAction(async () => {
    const snapshot = await dshSettingsStatus(requested);
    profiles.value = snapshot.profiles;
    if (snapshot.selected?.profileDir !== selected.value?.profileDir) { clearTakeover(); }
    selected.value = snapshot.selected;
    if (snapshot.selected) { pathDraft.value = snapshot.selected.profileDir; }
    if (canReachHost.value && !dirty.value) { void requestTakeover(null); }
  }, "readError");
}

function pickDirectory() {
  if (profileBusy.value) { return; }
  return profileAction(async () => {
    const path = await openDialog({ directory: true, multiple: false });
    if (typeof path === "string" && path !== pathDraft.value) { editPath(path); }
  }, "pickerError");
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

function refreshOnFocus() {
  if (!pickerOpen.value && !operation.value && !dirty.value && pathDraft.value === (selected.value?.profileDir ?? "")) {
    void inspectPath(pathDraft.value);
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
        <select id="dsh-profile-select" class="select dsh-profile-select" :value="selected?.profileDir ?? ''"
          :title="selected?.profileDir" :disabled="profileBusy || !profileOptions.length"
          @change="inspectPath(($event.target as HTMLSelectElement).value)">
          <option value="">{{ t(`${prefix}.chooseProfile`) }}</option>
          <option v-for="option in profileOptions" :key="option.path" :value="option.path" :title="option.path">
            {{ option.label }}
          </option>
        </select>
      </div>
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
          <button v-if="selected.authorized || selected.directoryAvailable" class="btn dsh-authorize" type="button"
            :disabled="profileBusy || operation === 'save'" @click="setAuthorized">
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

      <form class="dsh-profile-form" @submit.prevent="inspectPath(pathDraft)">
        <label for="dsh-profile-path" class="label">{{ t(`${prefix}.profileDirectory`) }}</label>
        <div class="row dsh-profile-input">
          <input id="dsh-profile-path" :value="pathDraft" type="text" class="input" :disabled="profileBusy"
            :placeholder="t('settings.integration.profiles.pathPlaceholder')" aria-describedby="dsh-path-hint"
            :title="pathDraft" autocomplete="off" spellcheck="false" @input="editPath(($event.target as HTMLInputElement).value)" />
          <button class="btn" type="button" :disabled="profileBusy" @click="pickDirectory">
            {{ t('settings.integration.profiles.browseAction') }}
          </button>
          <button class="btn" type="submit" :disabled="profileBusy || operation === 'save'">
            {{ t(`${prefix}.${pathDraft.trim() ? 'inspect' : 'refreshProfiles'}`) }}
          </button>
        </div>
        <p id="dsh-path-hint" class="card-desc">{{ t(`${prefix}.pathHint`) }}</p>
      </form>

      <p v-if="profileError" class="result err" role="alert">{{ t(`${prefix}.${profileError.key}`, { error: profileError.detail }) }}</p>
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
        <button v-if="requiresReload && problem !== 'unsupported' && canReachHost" type="button" class="btn"
          :disabled="profileBusy || !!operation" @click="requestTakeover(null)">{{ t(`${prefix}.reload`) }}</button>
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
.dsh-profile-form > .card-desc {
  margin: 0;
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
