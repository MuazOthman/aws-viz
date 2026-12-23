import { extractInnerText } from '../diagram/reader/extractInnerText';

describe('extractInnerText', () => {
  it.each([
    ['a missing value', undefined, ''],
    ['an empty value', '', ''],
    ['plain text', 'My Func', 'My Func'],
    ['inline markup', '<span style="text-align: left"><b>Get</b> <i>Items</i></span>', 'Get Items'],
    ['a ">" inside an attribute', '<span title="a>b">q</span>', 'q'],
    ['line breaks', 'a<br>b<br/>c', 'a\nb\nc'],
    ['trailing line breaks', '<span>a</span><br>', 'a'],
    ['block elements', 'a<div>b</div><div>c</div>', 'a\nb\nc'],
    ['paragraphs', '<p>a</p><p>b</p>', 'a\n\nb'],
    ['collapsible whitespace', '  a \n  b  ', 'a b'],
    ['preformatted text', 'x <pre>a=1\n  b=2</pre> y  z', 'x\n\na=1\n  b=2\n\ny z'],
    ['non-breaking spaces', 'a&nbsp;&nbsp;b', 'a\u00a0\u00a0b'],
    ['entities', '&lt;x&gt; &amp; &quot;y&quot; &#39;z&#x27; &copy;', `<x> & "y" 'z' ©`],
    ['doubly escaped entities, decoding once', '&amp;lt;b&amp;gt;', '&lt;b&gt;'],
    ['a literal "<"', 'a < b', 'a < b'],
    ['comments, scripts and styles', 'a<!-- <b>x</b> --><script>1 < 2</script><style>p{}</style>b', 'ab'],
    ['an unterminated tag', 'a<span title="', 'a'],
    ['long text, without wrapping it', 'word '.repeat(40), 'word '.repeat(40).trim()],
  ])('handles %s', (_, html, expected) => {
    expect(extractInnerText(html)).toBe(expected);
  });

  it.each(['<', '<a "', '<!--', '<script', '&', ' '])('handles many repetitions of %j in linear time', (s) => {
    const start = Date.now();
    extractInnerText(s.repeat(100_000));
    expect(Date.now() - start).toBeLessThan(2000);
  });
});
