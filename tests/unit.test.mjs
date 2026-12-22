import test from 'node:test';
import assert from 'node:assert/strict';
import PostalMime from 'postal-mime';
import { extractCode, splitSender, domainStatus } from '../src/store.js';

test('extractCode：3+3 验证码（带 code 关键词）', () => {
  assert.equal(extractCode('Your verification code is\n\n482 913\n\n此验证码 10 分钟内有效。'), '482 913');
  assert.equal(extractCode('验证码：735106，请勿告诉他人'), '735 106');
  assert.equal(extractCode('Your code: 123-456'), '123 456');
});

test('extractCode：4-8 位数字 OTP', () => {
  assert.equal(extractCode('OTP 8891 用于登录'), '8891');
});

test('extractCode：没有 code 关键词或空文本返回 null', () => {
  assert.equal(extractCode('订单号 123456789 已发货'), null);
  assert.equal(extractCode(''), null);
  assert.equal(extractCode(undefined), null);
});

test('splitSender：显示名与地址', () => {
  assert.deepEqual(splitSender('GitHub <noreply@github.com>'), ['GitHub', 'noreply@github.com']);
  assert.deepEqual(splitSender('"Figma" <notify@figma.com>'), ['Figma', 'notify@figma.com']);
  assert.deepEqual(splitSender('Foo@Bar.COM'), ['foo', 'foo@bar.com']);
  assert.deepEqual(splitSender(''), ['', '']);
});

test('domainStatus：正常 / 观察 / 停用', () => {
  const all = { enabled: true, mx: true, spf: true, dkim: true, dmarc: true };
  assert.equal(domainStatus(all), '正常');
  assert.equal(domainStatus({ ...all, dkim: false }), '观察');
  assert.equal(domainStatus({ ...all, enabled: false }), '停用');
});

test('postal-mime 解析验证码邮件并提取 code', async () => {
  const raw = [
    'From: GitHub <noreply@github.com>',
    'To: test@example.com',
    'Subject: Verify your email address',
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: 8bit',
    '',
    'Your verification code is',
    '',
    '482 913',
    '',
    '此验证码 10 分钟内有效。',
  ].join('\r\n');
  const parsed = await PostalMime.parse(raw);
  assert.equal(parsed.subject, 'Verify your email address');
  assert.equal(parsed.from.address, 'noreply@github.com');
  assert.match(parsed.text, /482 913/);
  assert.equal(extractCode(parsed.text), '482 913');
});

test('postal-mime 解析 multipart 邮件正文', async () => {
  const raw = [
    'From: Figma <notify@figma.com>',
    'To: test@example.com',
    'Subject: =?UTF-8?B?5L2g55qE6K6+6K6h6K+E5a6h6YKA6K+3?=',
    'MIME-Version: 1.0',
    'Content-Type: multipart/alternative; boundary="b1"',
    '',
    '--b1',
    'Content-Type: text/plain; charset=utf-8',
    '',
    '你好，设计评审邀请。',
    '--b1--',
  ].join('\r\n');
  const parsed = await PostalMime.parse(raw);
  assert.equal(parsed.subject, '你的设计评审邀请');
  assert.match(parsed.text, /设计评审邀请/);
});
