import { describe, expect, it } from 'vitest'

import { mount } from '@vue/test-utils'

import AppShell from '@/components/layout/AppShell.vue'

describe('AppShell', () => {
  it('renders the four layout columns', () => {
    const wrapper = mount(AppShell)
    expect(wrapper.find('nav[aria-label="Servers"]').exists()).toBe(true)
    expect(wrapper.find('main').exists()).toBe(true)
    expect(wrapper.find('aside[aria-label="Members"]').exists()).toBe(true)
  })

  it('renders the voice-panel slot above the user panel', () => {
    const wrapper = mount(AppShell, {
      slots: { 'voice-panel': '<div data-test="voice-panel">Voice Connected</div>' },
    })
    const sidebar = wrapper.findAll('aside')[0]
    const html = sidebar?.html() ?? ''
    expect(html).toContain('data-test="voice-panel"')
    // The panel must sit above the user panel (whose default content is "Not signed in").
    expect(html.indexOf('voice-panel')).toBeLessThan(html.indexOf('Not signed in'))
  })
})
