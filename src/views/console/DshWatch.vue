<script setup lang="ts">
import { useI18n } from "vue-i18n";
import StatusInd from "./StatusInd.vue";

export interface DshProfileStatus {
  bindingId: string;
  profileName: string;
  connected: boolean;
  routingEnabled: boolean;
  sessions: { sessionId: string; state: "running" | "waiting" | "idle" }[];
}

defineProps<{ profiles: DshProfileStatus[] }>();

const { t } = useI18n();
</script>

<template>
  <section class="dsh-watch" aria-labelledby="dsh-watch-title">
    <header>
      <h2 id="dsh-watch-title">DeepSeek Harness</h2>
      <p>{{ t("console.dshWatch.description") }}</p>
    </header>
    <section v-for="profile in profiles" :key="profile.bindingId" class="dsh-profile">
      <h3>{{ profile.profileName }}</h3>
      <p>{{ t(profile.connected ? "console.dshWatch.connected" : "console.dshWatch.disconnected") }}</p>
      <ul v-if="profile.sessions.length">
        <li v-for="session in profile.sessions" :key="session.sessionId">
          <StatusInd :state="!profile.connected ? 'ended' : session.state === 'running' ? 'working' : session.state" />
          <span class="session-id">{{ session.sessionId }}</span>
          <span class="session-state">{{ t(`console.dshWatch.${profile.connected ? session.state : 'disconnected'}`) }}</span>
        </li>
      </ul>
      <p v-else-if="profile.connected" class="no-sessions">{{ t("console.dshWatch.noSessions") }}</p>
    </section>
  </section>
</template>

<style scoped>
.dsh-watch {
  overflow-y: auto;
  padding: 20px;
}
h2, h3, p {
  margin: 0;
}
h2 {
  font-size: 16px;
}
h3 {
  font-size: 13px;
  overflow-wrap: anywhere;
}
p, .session-state {
  margin-top: 4px;
  color: var(--text-secondary);
  font-size: 12px;
}
.dsh-profile {
  border-top: var(--hairline) solid var(--border);
  margin-top: 16px;
  padding-top: 12px;
}
ul {
  margin: 6px 0 0;
  padding: 0;
  list-style: none;
}
li {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  gap: 8px;
  align-items: center;
  padding: 6px 0;
}
.session-id {
  overflow-wrap: anywhere;
  font-size: 12px;
}
.session-state {
  margin: 0;
  text-align: right;
}
.no-sessions {
  margin-top: 8px;
}
</style>
