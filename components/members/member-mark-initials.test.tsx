import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { MemberMark } from '@/components/member-mark'

describe('MemberMark', () => {
  it('draws the small glyph without letters, hidden from assistive technology', () => {
    expect(renderToStaticMarkup(createElement(MemberMark, { kind: 'agent' }))).toBe(
      '<span class="ao-actor" data-kind="agent" aria-hidden="true"></span>',
    )
  })
  it('draws the large glyph with initials, hidden from assistive technology', () => {
    expect(renderToStaticMarkup(createElement(MemberMark, { kind: 'human', size: 'initials', initials: 'AG' }))).toBe(
      '<span class="ao-actor ao-actor-lg" data-kind="human" aria-hidden="true">AG</span>',
    )
  })
})
