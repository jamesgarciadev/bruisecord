import { describe, expect, it } from 'vitest'

import { mount } from '@vue/test-utils'

import AppShell from '@/components/layout/AppShell.vue'

describe('AppShell', () => {
  it('renders the four layout columns', () => {
    const wrapper = mount(AppShell)
    expect(wrapper.find('nav[aria-label=\"Servers\"]').exists()).toBe(true)
    expect(wrapper.find('main').exists()).toBe(true)
    expect(wrapper.find('aside[aria-label=\"Members\"]').exists()).toBe(true)
  })
})
