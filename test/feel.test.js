const assert = require('node:assert');
const feel = require('../src/feel.js');

// 目前通用 config.yaml 仍是共 18 项
// 4 用|c，15 l|仍，18 共|1，20 8|项。句号两边都不是拉丁字符，不加。
assert.deepStrictEqual(feel.gapPositions('目前通用config.yaml仍是共18项'), [4, 15, 18, 20]);
assert.deepStrictEqual(feel.gapPositions('中 A'), []);
assert.deepStrictEqual(feel.gapPositions('中  A'), []);
assert.deepStrictEqual(feel.gapPositions('A中B'), [1, 2]);

assert.deepStrictEqual(feel.parseTsvGrid('a\tb\nc\td'), [['a', 'b'], ['c', 'd']]);
assert.strictEqual(feel.parseTsvGrid('hello'), null);
assert.deepStrictEqual(feel.parseTsvGrid('a\tb\n'), [['a', 'b']]);
assert.strictEqual(feel.parseTsvGrid('line1\nline2'), null);

assert.deepStrictEqual(feel.clipMatches('abc abc', 4, 7, 'ab'), [[4, 6]]);

const web = feel.describeLink('https://example.com/a');
assert.strictEqual(web.kind, '网页');
assert.strictEqual(web.title, 'example.com');
assert.strictEqual(feel.describeLink('mailto:a@b.c').kind, '邮件');
assert.strictEqual(feel.describeLink('#标题').kind, '标题');
assert.strictEqual(feel.describeLink('notes/a.md').kind, 'Markdown');
assert.strictEqual(feel.describeLink('javascript:alert(1)'), null);

// ── JSON 报错说人话 ──
function jsonErr(raw) { try { JSON.parse(raw); return null; } catch (e) { return e.message; } }
{
  // 1) 多余的逗号（对象 / 数组 / 多行）
  let raw = '{"a":1,}';
  let r = feel.explainJsonError(raw, jsonErr(raw));
  assert.strictEqual(r.kind, 'trailing-comma');
  assert.strictEqual(r.line, 1);
  assert.ok(r.summary.startsWith('第 1 行附近格式不对：') && r.summary.includes('多了一个逗号'));
  raw = '{\n "name": "张三",\n "tags": ["a", "b",]\n}';
  r = feel.explainJsonError(raw, jsonErr(raw));
  assert.strictEqual(r.kind, 'trailing-comma');
  assert.strictEqual(r.line, 3);
  assert.strictEqual(raw[r.pos], ',');
  // 旧版 V8 写法 / 只有片段没有位置的写法
  r = feel.explainJsonError('[1,2,]', 'Unexpected token ] in JSON at position 5');
  assert.strictEqual(r.kind, 'trailing-comma');
  r = feel.explainJsonError(raw, 'Unexpected token \']\', ..." ["a", "b",]\n}" is not valid JSON');
  assert.strictEqual(r.kind, 'trailing-comma');
  assert.strictEqual(r.line, 3);

  // 2) 缺逗号：定位到上一项末尾所在行
  raw = '{\n "a": 1\n "b": 2\n}';
  r = feel.explainJsonError(raw, jsonErr(raw));
  assert.strictEqual(r.kind, 'missing-comma');
  assert.strictEqual(r.line, 2);
  assert.ok(r.reason.includes('少了英文逗号'));
  r = feel.explainJsonError('[1 2]', "Expected ',' or ']' after array element in JSON at position 3 (line 1 column 4)");
  assert.strictEqual(r.kind, 'missing-comma');

  // 3) 意外结尾 / 内容不完整
  raw = '{"a": [1, 2';
  r = feel.explainJsonError(raw, jsonErr(raw));
  assert.strictEqual(r.kind, 'incomplete');
  assert.ok(r.reason.includes('没写完'));
  r = feel.explainJsonError('{"a":1', 'Unexpected end of JSON input');
  assert.strictEqual(r.kind, 'incomplete');
  assert.strictEqual(r.line, 1);
  r = feel.explainJsonError('', 'Unexpected end of JSON input');
  assert.ok(r.reason.includes('还没有内容'));

  // 4) 未知报错：不崩，位置未知，仍给出人话兜底
  r = feel.explainJsonError('{"a":1}', 'Some brand new V8 message');
  assert.strictEqual(r.known, false);
  assert.strictEqual(r.line, -1);
  assert.ok(r.summary.startsWith('格式不对：'));
  assert.ok(!/[A-Za-z]{4,}/.test(r.summary.replace(/JSON/g, '')), '兜底文案不含英文长词');

  // 其它常见写法
  raw = "{'a': 1}";
  r = feel.explainJsonError(raw, jsonErr(raw));
  assert.strictEqual(r.kind, 'single-quote');
  raw = '{"a": 1}}';
  r = feel.explainJsonError(raw, jsonErr(raw));
  assert.strictEqual(r.kind, 'extra');
  raw = '{"a"： 1}';
  r = feel.explainJsonError(raw, jsonErr(raw));
  assert.ok(r.line === 1 && r.reason.length > 0);
}

console.log('feel.test.js ok');
