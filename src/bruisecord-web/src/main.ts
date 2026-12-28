import './assets/main.css'

import { createApp } from 'vue'
import { createPinia } from 'pinia'

import App from './App.vue'
import { watchAccess } from './lib/access'
import router from './router'

const app = createApp(App)

app.use(createPinia())
watchAccess(router)
app.use(router)

app.mount('#app')
