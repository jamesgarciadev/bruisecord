// The product is called Burn'c wherever users read it. Code, files and storage keys keep their old names (bible §0.3).
import { expect, it } from 'vitest'

const files = import.meta.glob<string>(['/index.html', '/src/**/*.{vue,ts}', '!/src/**/__tests__/**', '!/src/**/*.{test,spec}.ts'], {
  query: '?raw',
  import: 'default',
  eager: true,
})

it("calls the app Burn'c everywhere", () => {
  expect(files['/index.html']).toContain("<title>Burn'c</title>")
  expect(Object.keys(files).length).toBeGreaterThan(30)
  expect(Object.keys(files).filter((f) => /Bruisecord|Brucecord/.test(files[f]!))).toEqual([])
})
