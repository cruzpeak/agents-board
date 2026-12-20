import { describe, expect, it } from 'vitest'
import { markdownLink } from './href'

describe('markdownLink: accepted', () => {
  it('a web address, with its host', () => {
    expect(markdownLink('https://a.example/x?y=1#z')).toEqual({ href: 'https://a.example/x?y=1#z', kind: 'web', shown: 'a.example' })
    expect(markdownLink('http://a.example:8080/')).toMatchObject({ kind: 'web', shown: 'a.example:8080' })
  })
  it('upper case is allowed and the written address is normalised', () => {
    expect(markdownLink('HTTPS://A.EXAMPLE')).toEqual({ href: 'https://a.example/', kind: 'web', shown: 'a.example' })
  })
  it('a mail link keeps the address and drops the headers', () => {
    expect(markdownLink('mailto:a@b.example?cc=c@d.example&subject=x')?.href).toBe('mailto:a@b.example')
  })
  it('the real query is dropped before the check', () => {
    expect(markdownLink('mailto:a@b.example?subject=x')?.href).toBe('mailto:a@b.example')
  })
  it('a mail address', () => {
    expect(markdownLink('mailto:a@b.example')).toEqual({ href: 'mailto:a@b.example', kind: 'mail', shown: 'a@b.example' })
  })
})

describe('markdownLink: refused', () => {
  const refused: Record<string, string> = {
    'javascript:': 'javascript:alert(1)',
    'JaVaScRiPt:': 'JaVaScRiPt:alert(1)',
    'leading space': ' javascript:alert(1)',
    'tab inside the scheme': 'java\tscript:alert(1)',
    'newline inside the scheme': 'java\nscript:alert(1)',
    'entity-decoded scheme with a tab': 'java&#x09;script:alert(1)',
    'decimal entity scheme (not decoded here)': '&#106;avascript:alert(1)',
    'named entity colon (not decoded here)': 'javascript&colon;alert(1)',
    'data:': 'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==',
    'vbscript:': 'vbscript:msgbox(1)',
    'file:': 'file:///etc/passwd',
    'ftp:': 'ftp://a.example/x',
    'tel:': 'tel:+15551234',
    'sms:': 'sms:+15551234',
    'intent:': 'intent://x#Intent;scheme=a;end',
    'chrome:': 'chrome://settings',
    'protocol-relative': '//evil.example',
    'relative path': '/relative',
    'query only': '?q',
    'fragment only': '#frag',
    'user in the address': 'https://github.com@evil.example',
    'user and password': 'https://user:pass@host.example',
    empty: '',
    'no host': 'https://',
    'a mail address list': 'mailto:a@b.example,c@d.example',
    'a mail link with no address': 'mailto:',
    'a mail address with a bidi override': 'mailto:%E2%80%AEmoc.buhtig@evil.example',
    'an encoded question mark in the address': 'mailto:a@b.example%3Fsubject=x',
    'an encoded control character': 'mailto:a@b.example%00',
    'a mail address with a zero-width space': 'mailto:a%E2%80%8B@b.example',
  }
  for (const [name, url] of Object.entries(refused)) {
    it(name, () => expect(markdownLink(url)).toBeNull())
  }
})
