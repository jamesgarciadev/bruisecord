<script setup lang="ts">
import AudioSettingsPanel from '@/components/AudioSettingsPanel.vue'
</script>

<template>
  <main class="settings-page">
    <h1>Audio settings</h1>
    <p class="sub">Map your input/output devices and set volumes. Changes apply live in the room.</p>
    <AudioSettingsPanel />
    <p class="back"><a href="/">&larr; back to rooms</a></p>
  </main>
</template>

<style scoped>
.settings-page {
  max-width: 760px;
  margin: 2rem auto;
  padding: 0 16px 48px;
}
h1 { font-size: 1.5rem; margin: 0 0 4px; }
.sub { color: #8b93a7; margin: 0 0 20px; font-size: 0.9rem; }
.back { margin-top: 8px; }
.back a { color: #7aa2f7; text-decoration: none; font-size: 0.9rem; }
</style>
