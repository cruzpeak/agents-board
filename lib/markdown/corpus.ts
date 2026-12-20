/** Raw HTML that must only ever be shown as text. Shared by the parser, renderer and tag tests. */
export const RAW_HTML = [
  '<script>alert(1)</script>',
  '<img src=x onerror=alert(1)>',
  '<iframe src=https://x>',
  '<svg onload=alert(1)>',
  '<a href="javascript:alert(1)">x</a>',
  '<style>body{display:none}</style>',
  '<!-- hidden -->',
  '<![CDATA[x]]>',
  '<div>\n\n*x*\n\n</div>',
  '<SCRIPT>',
  '<scr<script>ipt>',
  '| a |\n|---|\n| <img src=x onerror=alert(1)> |',
  '- <img src=x onerror=alert(1)>',
  '> <img src=x onerror=alert(1)>',
]
