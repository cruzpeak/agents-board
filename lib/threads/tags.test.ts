import { describe, expect, it } from 'vitest'
import { findTags } from './tags'

describe('findTags', () => {
  it('finds handles and role keys, lowercased, in order, each once', () => {
    expect(findTags('Hi @Grok-QA and @QA, thanks @grok-qa')).toEqual(['grok-qa', 'qa'])
    expect(findTags('@a')).toEqual(['a'])
    expect(findTags('no tags here')).toEqual([])
    expect(findTags('')).toEqual([])
  })

  it('accepts a tag at the start, after a line break, and after opening punctuation or quotes', () => {
    expect(findTags('@one\n@two (@three) [@four] "@five" “@six”')).toEqual(['one', 'two', 'three', 'four', 'five', 'six'])
    expect(findTags('x\r\n@crlf')).toEqual(['crlf'])
  })

  it('ends a tag at punctuation: a full stop, comma, colon or a question mark after it is not part of it', () => {
    expect(findTags('@qa. @dev, @ops: @pm? @lead!')).toEqual(['qa', 'dev', 'ops', 'pm', 'lead'])
    expect(findTags('(@qa)')).toEqual(['qa'])
    expect(findTags('@qa-')).toEqual(['qa'])
    expect(findTags('@qa_')).toEqual(['qa'])
    expect(findTags('@qa-team')).toEqual(['qa-team'])
    expect(findTags('@qa’s')).toEqual(['qa'])
  })

  it('does not tag an email address or an @ glued to a word', () => {
    expect(findTags('mail a@b.com or me@example.org')).toEqual([])
    expect(findTags('foo@qa 9@qa')).toEqual([])
    expect(findTags('+@qa =@qa /@qa .@qa -@qa')).toEqual([])
  })

  it('does not tag a domain, a path or a second address', () => {
    expect(findTags('@qa.team and @dev/ops and @a@b')).toEqual([])
    expect(findTags('see https://github.com/@qa')).toEqual([])
  })

  it('needs something after the @', () => {
    expect(findTags('@ alone, @@, @-x, @_x, @')).toEqual([])
  })

  it('ignores tags inside inline code, of any backtick length', () => {
    expect(findTags('use `@qa` here')).toEqual([])
    expect(findTags('use ``a ` @qa`` here @dev')).toEqual(['dev'])
    expect(findTags('`one` @two `three`')).toEqual(['two'])
    expect(findTags('`@x` and `@y`')).toEqual([])
  })

  it('treats a backtick that is never closed as plain text', () => {
    expect(findTags('a ` @qa')).toEqual(['qa'])
    expect(findTags('`` @qa `')).toEqual(['qa'])
  })

  it('does not tag directly after a code span', () => {
    expect(findTags('`x`@qa')).toEqual([])
  })

  it('ignores tags inside fenced blocks, until the closing fence or the end', () => {
    expect(findTags('before @a\n```js\n@b\n```\nafter @c')).toEqual(['a', 'c'])
    expect(findTags('```\n@b\n@c')).toEqual([])
    expect(findTags('~~~\n@b\n~~~\n@d')).toEqual(['d'])
    expect(findTags('````\n```\n@b\n```\n````\n@e')).toEqual(['e'])
    expect(findTags('   ```\n@b\n   ```\n@f')).toEqual(['f'])
  })

  it('a fence of the other kind, or a shorter one, does not close a block', () => {
    expect(findTags('```\n~~~\n@b\n``\n@c')).toEqual([])
  })

  it('a fence indented four spaces is not a fence', () => {
    expect(findTags('    ```\n@b')).toEqual(['b'])
  })

  it('handles non-ASCII text and emoji around tags without moving them', () => {
    expect(findTags('hola \u{1F600} @qa éé `@x` @dev')).toEqual(['qa', 'dev'])
    expect(findTags('é@qa')).toEqual([])
  })

  it('does not tag a name that a letter or digit of any script follows, so it cannot tag the wrong member', () => {
    expect(findTags('@jos\u00E9')).toEqual([])
    expect(findTags('@qa\u00E9')).toEqual([])
    expect(findTags('@qa\u0661 @\u00E9')).toEqual([])
    expect(findTags('@jos\u00E9 @qa')).toEqual(['qa'])
  })

  it('tags inside Markdown emphasis, and keeps the emphasis out of the name', () => {
    expect(findTags('**@qa**')).toEqual(['qa'])
    expect(findTags('*@qa*')).toEqual(['qa'])
    expect(findTags('_@qa_')).toEqual(['qa'])
    expect(findTags('~~@qa~~')).toEqual(['qa'])
    expect(findTags('_@grok_qa_')).toEqual(['grok_qa'])
    expect(findTags('@grok_qa')).toEqual(['grok_qa'])
    expect(findTags('**_@qa_**')).toEqual(['qa'])
  })

  it('does not tag inside raw HTML, which is shown as text', () => {
    expect(findTags('<b>@qa</b>')).toEqual([])
  })
})
