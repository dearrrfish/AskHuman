<script setup lang="ts">
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { computed, onMounted, ref } from "vue";
import { useI18n } from "vue-i18n";
import { dshSettingsSetAuthorized, dshSettingsStatus, type DshSettingsProfile } from "../../lib/ipc";
import BrandBadge from "../setup/BrandBadge.vue";

defineProps<{ highlighted: boolean }>();

const { t } = useI18n();
const prefix = "settings.integration.dsh";
const draft = ref("");
const profiles = ref<string[]>([]);
const selected = ref<DshSettingsProfile | null>(null);
const busy = ref(false);
const error = ref("");
const checkLabel = computed(() => selected.value || draft.value.trim() ? "inspect" : "refreshProfiles");

async function readStatus(path: string | null) {
  const snapshot = await dshSettingsStatus(path);
  profiles.value = snapshot.profiles;
  selected.value = snapshot.selected;
  if (snapshot.selected) {
    draft.value = snapshot.selected.profileDir;
  }
}

async function run(action: () => Promise<void>, errorKey: string) {
  if (busy.value) {
    return;
  }
  busy.value = true;
  error.value = "";
  try {
    await action();
  } catch (cause) {
    error.value = t(`${prefix}.${errorKey}`, { error: String(cause) });
  } finally {
    busy.value = false;
  }
}

function inspectPath(path: string) {
  return run(async () => {
    draft.value = path;
    selected.value = null;
    await readStatus(path.trim() ? path : null);
  }, "readError");
}

function pickDirectory() {
  return run(async () => {
    const path = await openDialog({ directory: true, multiple: false });
    if (typeof path === "string") {
      draft.value = path;
      selected.value = null;
    }
  }, "pickerError");
}

function setAuthorized() {
  const profile = selected.value;
  if (!profile || (!profile.authorized && !profile.directoryAvailable)) {
    return;
  }
  return run(async () => {
    selected.value = await dshSettingsSetAuthorized(profile.profileDir, !profile.authorized);
  }, "writeError");
}

onMounted(() => inspectPath(""));
</script>

<template>
  <section id="integration-dsh" class="card agent-card"
    :class="{ 'settings-target-highlight': highlighted }" aria-labelledby="dsh-settings-title">
    <div class="agent-head">
      <BrandBadge id="dsh" :label="t(`${prefix}.title`)" />
      <div class="agent-id">
        <div class="agent-name-row">
          <h2 id="dsh-settings-title" class="card-title">{{ t(`${prefix}.title`) }}</h2>
        </div>
        <p class="card-desc dsh-description">{{ t(`${prefix}.description`) }}</p>
      </div>
    </div>

    <hr class="divider" />

    <form class="dsh-profile-form" @submit.prevent="inspectPath(draft)">
      <label v-if="profiles.length" class="field">
        <span class="label">{{ t(`${prefix}.knownProfiles`) }}</span>
        <select class="input" :value="profiles.includes(draft) ? draft : ''" :disabled="busy"
          :title="selected?.profileDir" @change="inspectPath(($event.target as HTMLSelectElement).value)">
          <option value="">{{ t(`${prefix}.chooseProfile`) }}</option>
          <option v-for="path in profiles" :key="path" :value="path" :title="path">{{ path }}</option>
        </select>
      </label>
      <label for="dsh-profile-path" class="label">{{ t(`${prefix}.profileDirectory`) }}</label>
      <div class="row dsh-profile-input">
        <input id="dsh-profile-path" v-model="draft" type="text" class="input" :disabled="busy"
          :placeholder="t('settings.integration.profiles.pathPlaceholder')" aria-describedby="dsh-path-hint"
          :title="draft" autocomplete="off" spellcheck="false" @input="selected = null; error = ''" />
        <button class="btn" type="button" :disabled="busy" @click="pickDirectory">
          {{ t('settings.integration.profiles.browseAction') }}
        </button>
        <button class="btn" type="submit" :disabled="busy">
          {{ t(`${prefix}.${checkLabel}`) }}
        </button>
      </div>
      <p id="dsh-path-hint" class="card-desc dsh-description">{{ t(`${prefix}.pathHint`) }}</p>
    </form>

    <div aria-live="polite" :aria-busy="busy">
      <template v-if="selected">
        <hr class="divider" />
        <dl class="dsh-status">
          <div class="row agent-row">
            <dt class="label">{{ t(`${prefix}.authorization`) }}</dt>
            <dd class="badge">
              <span class="dot" :class="selected.authorized ? 'on' : 'off'" aria-hidden="true"></span>
              {{ t(`${prefix}.${selected.authorized ? 'authorized' : 'unauthorized'}`) }}
            </dd>
          </div>
          <div class="row agent-row">
            <dt class="label">{{ t(`${prefix}.connection`) }}</dt>
            <dd class="badge">
              <span class="dot" :class="selected.connection === 'connected' ? 'on' : 'off'" aria-hidden="true"></span>
              {{ t(`${prefix}.${selected.connection}`) }}
            </dd>
          </div>
          <div class="row agent-row">
            <dt class="label">{{ t(`${prefix}.takeover`) }}</dt>
            <dd class="badge">
              <span class="dot" :class="selected.takeover === 'available' ? 'on' : 'off'" aria-hidden="true"></span>
              {{ t(`${prefix}.${selected.takeover}`) }}
            </dd>
          </div>
        </dl>
        <p v-if="selected.takeover === 'available'" class="card-desc dsh-description">
          {{ t(`${prefix}.takeoverHint`) }}
        </p>
        <p v-if="!selected.directoryAvailable" class="card-desc dsh-description">
          {{ t(`${prefix}.directoryUnavailable`) }}
        </p>
      </template>
      <p v-if="busy" class="card-desc settings-inline-loading dsh-description">
        <span class="permission-state-spinner" aria-hidden="true"></span>{{ t('common.loading') }}
      </p>
    </div>
    <p v-if="error" class="result err" role="alert">{{ error }}</p>
    <div v-if="selected && (selected.authorized || selected.directoryAvailable)" class="row dsh-actions">
      <button class="btn" type="button" :disabled="busy" @click="setAuthorized">
        {{ t(`${prefix}.${selected.authorized ? 'revoke' : 'grant'}`) }}
      </button>
    </div>
  </section>
</template>

<style scoped>
#integration-dsh {
  margin-bottom: var(--space-4);
}
.dsh-description {
  margin: 0;
}
.dsh-profile-form,
.dsh-profile-form .field {
  display: grid;
  gap: var(--space-2);
  min-width: 0;
}
.dsh-profile-input,
.dsh-actions {
  flex-wrap: wrap;
}
.dsh-profile-input .input {
  flex: 1 1 12rem;
  min-width: 0;
}
.dsh-status {
  margin: 0;
}
.dsh-status .row {
  flex-wrap: wrap;
  justify-content: space-between;
}
.dsh-status dd {
  margin: 0;
}
.dsh-actions {
  justify-content: flex-end;
  margin-top: var(--space-2);
}
@media (max-width: 460px) {
  .dsh-profile-input .input {
    flex-basis: 100%;
  }
}
</style>
