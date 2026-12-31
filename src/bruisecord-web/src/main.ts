import './assets/main.css'

import { createApp } from 'vue'
import { createPinia } from 'pinia'

import App from './App.vue'
import { watchAccess } from './lib/access'
import { watchSession } from './lib/session'
import router from './router'

const app = createApp(App)

app.use(createPinia())
watchAccess(router)
watchSession(router)
app.use(router)

app.mount('#app')
