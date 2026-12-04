<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, useId, watch } from "vue";
import { useI18n } from "vue-i18n";
import { dshSettingsTakeover, type DshTakeoverCatalogRequest, type DshTakeoverSession } from "../../lib/ipc";

const props = defineProps<{
  open: boolean;
  profileDir: string;
  sessionIds: string[];
  legacySessions: DshTakeoverSession[];
}>();
const emit = defineEmits<{ close: []; confirm: [sessionIds: string[]] }>();

const { t } = useI18n();
const prefix = "settings.integration.dsh";
const id = useId();
// Safari 13 is supported by the desktop frontend and does not implement showModal().
const nativeDialog = typeof HTMLDialogElement !== "undefined" && typeof HTMLDialogElement.prototype.showModal === "function";
const dialog = ref<HTMLDialogElement>();
const search = ref<HTMLInputElement>();
const filter = ref<HTMLInputElement>();
const list = ref<HTMLElement>();
const searchText = ref("");
const query = computed(() => searchText.value.trim());
const onlySelected = ref(false);
const draft = ref(new Set<string>());
const rows = ref<DshTakeoverSession[]>([]);
const nextCursor = ref<string>();
const loaded = ref(false);
const loading = ref(false);
const problem = ref<"notAuthorized" | "hostUnavailable" | "loadError">();
const legacy = ref(false);
const seenSessions = ref(new Map<string, DshTakeoverSession>());
const browseExpansion = ref(new Map<string, boolean>());
const filterExpansion = ref(new Map<string, boolean>());
const filtered = computed(() => Boolean(query.value || onlySelected.value));
const expansion = computed(() => filtered.value ? filterExpansion.value : browseExpansion.value);

let catalog: DshTakeoverCatalogRequest = { query: "" };
let revision = 0;
let debounce: ReturnType<typeof setTimeout> | undefined;
let inFlight = false;
let pending: { catalog: DshTakeoverCatalogRequest; profileDir: string; revision: number } | undefined;
let restoreFallback: (() => void) | undefined;

function workspaceOf(session: DshTakeoverSession) {
  const path = session.workspacePath || (/[\\/]/.test(session.workspace ?? "") ? session.workspace : undefined);
  const name = (session.workspace !== path ? session.workspace : undefined)
    || path?.replace(/[/\\]+$/, "").split(/[/\\]/).pop()
    || path || t(`${prefix}.picker.unknownWorkspace`);
  const key = session.workspaceId ? `id:${session.workspaceId}` : `path:${path ?? session.workspace ?? ""}`;
  return { key, name, detail: path ?? session.workspaceId };
}

const groups = computed(() => {
  const byWorkspace = new Map<string, {
    key: string;
    name: string;
    detail?: string;
    sessions: DshTakeoverSession[];
    selectedCount: number;
  }>();
  const keywords = query.value.toLowerCase().split(/\s+/).filter(Boolean);
  const matches = (fields: Array<string | undefined>) => keywords.every((word) =>
    fields.some((field) => field?.toLowerCase().includes(word)));
  const known = legacy.value
    ? new Map(props.legacySessions.map((session) => [session.sessionId, session]))
    : seenSessions.value;
  const selectedCounts = new Map<string, number>();
  for (const sessionId of draft.value) {
    const session = known.get(sessionId);
    if (!session) { continue; }
    const { key } = workspaceOf(session);
    selectedCounts.set(key, (selectedCounts.get(key) ?? 0) + 1);
  }

  function add(grouping: { key: string; name: string; detail?: string }, session: DshTakeoverSession) {
    const group = byWorkspace.get(grouping.key) ?? { ...grouping, sessions: [], selectedCount: selectedCounts.get(grouping.key) ?? 0 };
    group.sessions.push(session);
    byWorkspace.set(group.key, group);
  }

  const complete = loaded.value && !nextCursor.value;
  const source = legacy.value ? known : new Map(rows.value.map((session) => [session.sessionId, session]));
  for (const session of source.values()) {
    if (onlySelected.value && !draft.value.has(session.sessionId)) { continue; }
    if (legacy.value && !matches([session.title, session.workspace, session.workspacePath, session.sessionId])) { continue; }
    add(workspaceOf(session), session);
  }
  // A general page says nothing about whether an ID is missing. Keep known selections visible
  // during restricted paging, then let its final results determine which IDs are unlisted.
  if (legacy.value || onlySelected.value) {
    for (const sessionId of draft.value) {
      if (source.has(sessionId)) { continue; }
      const cached = known.get(sessionId);
      if (!legacy.value && !complete && cached && matches([cached.title, cached.workspace, cached.workspacePath, sessionId])) {
        add(workspaceOf(cached), cached);
      } else if ((legacy.value || complete) && matches([sessionId])) {
        const key = "unlisted";
        add({ key, name: t(`${prefix}.picker.unlisted`) }, { sessionId });
        byWorkspace.get(key)!.selectedCount += 1;
      }
    }
  }
  return [...byWorkspace.values()].map((group) => ({
    ...group, expanded: expansion.value.get(group.key) ?? (filtered.value || group.selectedCount > 0),
  }));
});

function invalidateLoad() {
  revision += 1;
  clearTimeout(debounce);
  pending = undefined;
}

function resetCatalog(delay = 0) {
  invalidateLoad();
  rows.value = [];
  nextCursor.value = undefined;
  loaded.value = false;
  problem.value = undefined;
  if (list.value) { list.value.scrollTop = 0; }
  if (legacy.value) { return; }

  catalog = { query: query.value, ...(onlySelected.value ? { sessionIds: [...draft.value] } : {}) };
  loading.value = true;
  if (delay) {
    debounce = setTimeout(() => loadPage(), delay);
  } else {
    loadPage();
  }
}

function loadPage(cursor?: string) {
  problem.value = undefined;
  loading.value = true;
  pending = {
    revision,
    profileDir: props.profileDir,
    catalog: cursor ? { ...catalog, cursor } : catalog,
  };
  void runCatalog();
}

async function runCatalog() {
  if (inFlight || !pending) { return; }
  const request = pending;
  pending = undefined;
  const isCurrent = () => props.open && props.profileDir === request.profileDir && revision === request.revision;
  inFlight = true;
  try {
    const snapshot = await dshSettingsTakeover(request.profileDir, null, request.catalog);
    if (!isCurrent()) { return; }
    const merged = new Map(rows.value.map((session) => [session.sessionId, session]));
    for (const session of snapshot.sessions) {
      merged.set(session.sessionId, session);
      seenSessions.value.set(session.sessionId, session);
    }
    if (!snapshot.nextCursor && !request.catalog.query) {
      for (const sessionId of request.catalog.sessionIds ?? []) {
        if (!merged.has(sessionId)) { seenSessions.value.delete(sessionId); }
      }
    }
    rows.value = [...merged.values()];
    nextCursor.value = snapshot.nextCursor;
    loaded.value = true;
  } catch (cause) {
    if (!isCurrent()) { return; }
    if (cause === "unsupported") {
      legacy.value = true;
      nextCursor.value = undefined;
    } else {
      problem.value = cause === "notAuthorized" || cause === "hostUnavailable" ? cause : "loadError";
    }
  } finally {
    if (isCurrent()) { loading.value = false; }
    inFlight = false;
    void runCatalog();
  }
}

function more() {
  if (!loading.value) { loadPage(nextCursor.value); }
}

async function toggleSession(sessionId: string, event: Event) {
  const input = event.currentTarget as HTMLInputElement;
  if (input.checked) {
    draft.value.add(sessionId);
  } else {
    draft.value.delete(sessionId);
    if (onlySelected.value && document.activeElement === input) {
      const inputs = Array.from(list.value?.querySelectorAll<HTMLInputElement>(".dsh-session input") ?? []);
      const index = inputs.indexOf(input);
      const adjacent = inputs[index + 1] ?? inputs[index - 1];
      await nextTick();
      (adjacent?.isConnected ? adjacent : filter.value)?.focus();
    }
  }
}

function toggleGroup(key: string, expanded: boolean) {
  expansion.value.set(key, !expanded);
}

function openFallback() {
  const previousFocus = document.activeElement;
  const app = document.getElementById("app");
  const previousHidden = app?.getAttribute("aria-hidden");
  const keepFocusInDialog = (event: FocusEvent) => {
    if (!dialog.value?.contains(event.target as Node)) { search.value?.focus(); }
  };
  search.value?.focus();
  app?.setAttribute("aria-hidden", "true");
  document.addEventListener("focusin", keepFocusInDialog);
  restoreFallback = () => {
    document.removeEventListener("focusin", keepFocusInDialog);
    if (previousHidden == null) { app?.removeAttribute("aria-hidden"); }
    else { app?.setAttribute("aria-hidden", previousHidden); }
    if (previousFocus instanceof HTMLElement) { previousFocus.focus(); }
    restoreFallback = undefined;
  };
}

function handleFallbackKey(event: KeyboardEvent) {
  if (nativeDialog) { return; }
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    emit("close");
  } else if (event.key === "Tab") {
    const controls = Array.from(dialog.value?.querySelectorAll<HTMLElement>("input, button, [tabindex='0']") ?? [])
      .filter((element) => element.getClientRects().length);
    const edge = event.shiftKey ? controls[0] : controls[controls.length - 1];
    if (document.activeElement === edge) {
      event.preventDefault();
      (event.shiftKey ? controls[controls.length - 1] : controls[0])?.focus();
    }
  }
}

function closeDialog() {
  invalidateLoad();
  if (nativeDialog && dialog.value?.open) { dialog.value.close(); }
  restoreFallback?.();
}

let active = false;
watch(groups, (items) => {
  if (!active || filtered.value) { return; }
  for (const { key, expanded } of items) {
    if (!browseExpansion.value.has(key)) { browseExpansion.value.set(key, expanded); }
  }
});
watch(query, () => {
  if (!active) { return; }
  filterExpansion.value.clear();
  resetCatalog(200);
}, { flush: "sync" });
watch(onlySelected, () => {
  if (!active) { return; }
  filterExpansion.value.clear();
  resetCatalog();
}, { flush: "sync" });
watch(() => props.open, (open) => {
  if (!open) {
    active = false;
    closeDialog();
    return;
  }
  searchText.value = "";
  onlySelected.value = false;
  draft.value = new Set(props.sessionIds);
  browseExpansion.value.clear();
  filterExpansion.value.clear();
  seenSessions.value.clear();
  legacy.value = false;
  if (nativeDialog) {
    dialog.value?.showModal();
    search.value?.focus();
  } else {
    openFallback();
  }
  active = true;
  resetCatalog();
}, { flush: "post" });
onBeforeUnmount(closeDialog);
</script>

<template>
  <Teleport to="body" :disabled="nativeDialog">
    <div v-show="nativeDialog || open" :class="{ 'dsh-picker-fallback': !nativeDialog }">
      <dialog ref="dialog" class="dsh-picker" role="dialog" aria-modal="true" :aria-labelledby="`${id}-title`"
        :open="!nativeDialog && open ? true : undefined" @cancel.prevent="emit('close')" @keydown="handleFallbackKey">
        <header class="dsh-picker-header">
          <h2 :id="`${id}-title`">{{ t(`${prefix}.chooseSessions`) }}</h2>
          <div class="dsh-picker-filters">
            <div class="dsh-picker-search">
              <label :for="`${id}-search`" class="label">{{ t(`${prefix}.picker.search`) }}</label>
              <input :id="`${id}-search`" v-model="searchText" ref="search" type="search" class="input"
                :placeholder="t(`${prefix}.picker.searchPlaceholder`)" autocomplete="off" spellcheck="false" autofocus />
            </div>
            <label class="dsh-picker-filter">
              <input ref="filter" v-model="onlySelected" type="checkbox" />
              <span>{{ t(`${prefix}.picker.onlySelected`) }}</span>
            </label>
          </div>
        </header>

        <div ref="list" class="dsh-picker-list" role="region" :aria-label="t(`${prefix}.sessions`)" tabindex="0">
          <p v-if="legacy" class="card-desc dsh-picker-message" role="status">{{ t(`${prefix}.picker.legacy`) }}</p>
          <section v-for="(group, index) in groups" :key="group.key" class="dsh-workspace">
            <h3>
              <button type="button" class="dsh-workspace-button" :aria-expanded="group.expanded"
                :aria-controls="`${id}-group-${index}`" @click="toggleGroup(group.key, group.expanded)">
                <svg viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M6 4l4 4-4 4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
                </svg>
                <span class="dsh-workspace-title">
                  <span>{{ group.name }}</span>
                  <span v-if="group.detail" class="dsh-workspace-path">{{ group.detail }}</span>
                </span>
                <span class="status-tag">{{ t(`${prefix}.selectedCount`, { count: group.selectedCount }) }}</span>
              </button>
            </h3>
            <div v-show="group.expanded" :id="`${id}-group-${index}`">
              <label v-for="session in group.sessions" :key="session.sessionId" class="dsh-session">
                <input type="checkbox" :checked="draft.has(session.sessionId)" @change="toggleSession(session.sessionId, $event)" />
                <span class="dsh-session-info">
                  <span v-if="session.title || group.key !== 'unlisted'">{{ session.title || t(`${prefix}.picker.untitledSession`) }}</span>
                  <code class="agent-path">{{ session.sessionId }}</code>
                </span>
              </label>
            </div>
          </section>
          <p v-if="loading" class="card-desc dsh-picker-message" role="status">{{ t('common.loading') }}</p>
          <p v-else-if="problem" class="result err dsh-picker-message" role="alert">
            {{ t(problem === 'loadError' ? `${prefix}.picker.loadError` : `${prefix}.failure.${problem}`) }}
          </p>
          <p v-else-if="!groups.length" class="card-desc dsh-picker-message" role="status">
            {{ t(`${prefix}.picker.${onlySelected && !draft.size ? 'noSelection' : query || onlySelected ? 'noMatches' : 'noSessions'}`) }}
          </p>
          <button v-if="problem || nextCursor" type="button" class="btn dsh-picker-more" :aria-disabled="loading" @click="more">
            {{ t(`${prefix}.picker.${problem ? 'retry' : 'loadMore'}`) }}
          </button>
        </div>

        <footer class="dsh-picker-footer">
          <span class="card-desc dsh-picker-count" role="status">{{ t(`${prefix}.selectedCount`, { count: draft.size }) }}</span>
          <div class="dsh-picker-actions">
            <button type="button" class="btn" @click="emit('close')">{{ t('common.cancel') }}</button>
            <button type="button" class="btn btn-primary" @click="emit('confirm', [...draft])">{{ t(`${prefix}.picker.confirm`) }}</button>
          </div>
        </footer>
      </dialog>
    </div>
  </Teleport>
</template>

<style scoped>
.dsh-picker-fallback {
  position: fixed;
  z-index: 100;
  top: 0;
  right: 0;
  bottom: 0;
  left: 0;
  display: grid;
  place-items: center;
  background: rgb(0 0 0 / 36%);
}
.dsh-picker-fallback > .dsh-picker {
  position: relative;
  margin: 0;
}
.dsh-picker {
  box-sizing: border-box;
  width: min(36rem, calc(100% - 2 * var(--space-3)));
  height: min(36rem, calc(100% - 2 * var(--space-3)));
  max-width: none;
  max-height: none;
  overflow: hidden;
  padding: 0;
  border: var(--hairline) solid var(--control-border);
  border-radius: var(--radius-lg);
  background: var(--surface-overlay);
  color: var(--text-primary);
  color-scheme: light;
  box-shadow: 0 16px 48px rgb(0 0 0 / 25%);
}
.theme-dark .dsh-picker {
  color-scheme: dark;
}
@media (prefers-color-scheme: dark) {
  html:not(.theme-light) .dsh-picker {
    color-scheme: dark;
  }
}
.dsh-picker:not([open]) {
  display: none;
}
.dsh-picker[open] {
  display: grid;
  grid-template-rows: auto minmax(0, 1fr) auto;
}
.dsh-picker::backdrop {
  background: rgb(0 0 0 / 36%);
}
.dsh-picker-header,
.dsh-picker-footer {
  padding: var(--space-3) var(--space-4);
}
.dsh-picker-header {
  border-bottom: var(--hairline) solid var(--border);
}
.dsh-picker-header h2 {
  margin: 0 0 var(--space-3);
  font-size: 16px;
}
.dsh-picker-filters,
.dsh-picker-filter,
.dsh-picker-footer,
.dsh-picker-actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2) var(--space-3);
}
.dsh-picker-filters {
  align-items: end;
}
.dsh-picker-search {
  flex: 1 1 12rem;
  min-width: 0;
}
.dsh-picker-search .label {
  display: block;
  margin: 0 0 var(--space-1);
}
.dsh-picker-search .input {
  width: 100%;
}
.dsh-picker-filter {
  align-items: center;
  min-height: 32px;
  font-size: 13px;
}
.dsh-picker-filter input,
.dsh-session input {
  flex: none;
  accent-color: var(--accent);
}
.dsh-picker-list {
  min-width: 0;
  overflow: auto;
  overscroll-behavior: contain;
  padding: var(--space-3) var(--space-4);
}
.dsh-picker-list:focus-visible {
  outline-offset: -3px;
}
.dsh-picker-message {
  margin: 0;
  padding: var(--space-2) 0;
}
.dsh-workspace + .dsh-workspace {
  margin-top: var(--space-3);
}
.dsh-workspace h3 {
  margin: 0;
}
.dsh-workspace-button {
  display: grid;
  width: 100%;
  grid-template-columns: 14px minmax(0, 1fr) auto;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-2);
  border: 0;
  border-radius: var(--radius-sm);
  background: var(--bg-elevated);
  color: inherit;
  font: inherit;
  font-size: 13px;
  line-height: 1.4;
  text-align: start;
}
.dsh-workspace-button:hover {
  background: var(--control-hover-bg);
}
.dsh-workspace-button svg {
  width: 14px;
  height: 14px;
}
.dsh-workspace-button[aria-expanded="true"] svg {
  transform: rotate(90deg);
}
.dsh-workspace-title,
.dsh-session-info {
  display: grid;
  gap: 2px;
  min-width: 0;
  overflow-wrap: anywhere;
}
.dsh-workspace-path {
  color: var(--text-secondary);
  font-size: 11px;
  font-weight: normal;
}
.dsh-session {
  display: flex;
  align-items: flex-start;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-3);
  border-bottom: var(--hairline) solid var(--border);
  font-size: 13px;
}
.dsh-session:hover {
  background: var(--bg-elevated);
}
.dsh-session .agent-path {
  margin: 0;
}
.dsh-picker-more {
  margin-top: var(--space-3);
}
.dsh-picker-more[aria-disabled="true"] {
  opacity: .55;
}
.dsh-picker-footer {
  align-items: center;
  justify-content: space-between;
  border-top: var(--hairline) solid var(--border);
}
.dsh-picker-count {
  margin: 0;
}
.dsh-picker-actions {
  margin-inline-start: auto;
  justify-content: flex-end;
}
</style>
