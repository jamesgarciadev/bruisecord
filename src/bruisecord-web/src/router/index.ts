import { createRouter, createWebHistory } from 'vue-router'
import HomeView from '@/views/HomeView.vue'

const router = createRouter({
  history: createWebHistory(import.meta.env.BASE_URL),
  routes: [
    {
      path: '/',
      name: 'home',
      component: HomeView,
      // Lobby is post-login only; anonymous visitors go straight to /login.
      meta: { requiresAuth: true },
    },
    {
      // The home page too, with one conversation instead of the friends.
      path: '/messages/:conversationId',
      name: 'conversation',
      component: HomeView,
      meta: { requiresAuth: true },
    },
    {
      path: '/login',
      name: 'login',
      component: () => import('@/views/LoginView.vue'),
      meta: { guestOnly: true },
    },
    {
      path: '/register',
      name: 'register',
      component: () => import('@/views/RegisterView.vue'),
      meta: { guestOnly: true },
    },
    {
      path: '/guild/:guildId',
      name: 'guild',
      component: () => import('@/views/GuildView.vue'),
      meta: { requiresAuth: true },
    },
    {
      path: '/invite/:code',
      name: 'invite',
      component: () => import('@/views/InviteView.vue'),
      // anonymous preview allowed (bible §6.4); joining requires a session
    },
    {
      path: '/connect',
      name: 'connect',
      component: () => import('@/views/ConnectView.vue'),
      // always reachable: also for a second account, and to set up a server that doesn't ask for codes yet
    },
  ],
})

// Global guard: enter a code first if this server wants one, then restore the session from the httpOnly refresh cookie once,
// then enforce per-route auth requirements.
router.beforeEach(async (to) => {
  const { useAuthStore } = await import('@/stores/auth')
  const { useDeviceStore } = await import('@/stores/device')
  const auth = useAuthStore()
  const device = useDeviceStore()
  if (!device.loaded) await device.load()
  if (device.locked) {
    if (to.name === 'connect') return true
    return { name: 'connect', query: to.meta.guestOnly ? to.query : { redirect: to.fullPath } }
  }
  if (!auth.initialized) await auth.bootstrap()

  // Signed-in users get the in-app invite dialog (pops over the lobby):
  // forward /invite/:code to /?invite=code, which App.vue turns into the modal.
  if (to.name === 'invite' && auth.isAuthenticated) {
    return { name: 'home', query: { invite: String(to.params.code) } }
  }
  if (to.meta.requiresAuth && !auth.isAuthenticated) {
    return { name: 'login', query: { redirect: to.fullPath } }
  }
  if (to.meta.guestOnly && auth.isAuthenticated) {
    return { name: 'home' }
  }
  return true
})

export default router
