import { createRouter, createWebHistory } from 'vue-router'
import HomeView from '../views/HomeView.vue'
import MicTestView from '../views/MicTestView.vue'
import SettingsView from '../views/SettingsView.vue'

const router = createRouter({
  history: createWebHistory(import.meta.env.BASE_URL),
  routes: [
    {
      path: '/',
      name: 'home',
      component: HomeView,
    },
    {
      // Standalone input-device tester — no room needed. Diagnoses web mics that publish
      // digital silence (track exists + unmuted server-side but carries zero samples).
      path: '/mic-test',
      name: 'mic-test',
      component: MicTestView,
    },
    {
      // Audio settings: device mapping + input gain + master/per-participant volumes.
      path: '/settings',
      name: 'settings',
      component: SettingsView,
    },
  ],
})

export default router
