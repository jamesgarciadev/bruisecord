import { afterEach, beforeEach, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createMemoryHistory, createRouter } from 'vue-router'

import LoginView from '@/views/LoginView.vue'
import RegisterView from '@/views/RegisterView.vue'
import { useDeviceStore } from '@/stores/device'

beforeEach(() => setActivePinia(createPinia()))
afterEach(() => (document.body.innerHTML = ''))

const router = createRouter({
  history: createMemoryHistory(),
  routes: ['home', 'login', 'register', 'connect'].map((name) => ({ path: `/${name}`, name, component: { template: '<i/>' } })),
})

it.each([
  ['log in', LoginView, 'current-password'],
  ['register', RegisterView, 'new-password'],
])('the eye shows what was typed and hides it again: %s', async (_, view, autocomplete) => {
  useDeviceStore().status.canRegister = true
  const w = mount(view, { global: { plugins: [router] }, attachTo: document.body })
  const input = w.get<HTMLInputElement>(`input[autocomplete=${autocomplete}]`)
  await input.setValue('Secret-123')
  expect(input.attributes('type')).toBe('password')

  const eye = w.get('button[aria-label="Show password"]')
  expect(eye.attributes('type')).toBe('button') // or it would send the form
  await eye.trigger('click')
  expect(input.attributes('type')).toBe('text')
  expect(input.element.value).toBe('Secret-123')
  expect(input.attributes('autocomplete')).toBe(autocomplete)

  await w.get('button[aria-label="Hide password"]').trigger('click')
  expect(input.attributes('type')).toBe('password')
  expect(input.element.value).toBe('Secret-123')
})
